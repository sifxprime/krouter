import crypto from "crypto";
import { getModelUpstreamId, getModelThinkingLevel } from "../config/providerModels.js";
import { BaseExecutor } from "./base.js";
import { PROVIDERS } from "../config/providers.js";
import { OAUTH_ENDPOINTS, ANTIGRAVITY_HEADERS, INTERNAL_REQUEST_HEADER, AG_DEFAULT_TOOLS, AG_TOOL_SUFFIX, ANTIGRAVITY_PROMPT_REWRITES } from "../config/appConstants.js";
import { HTTP_STATUS } from "../config/runtimeConfig.js";
import { deriveSessionId } from "../utils/sessionManager.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { cleanJSONSchemaForAntigravity, normalizeGeminiContents } from "../translator/helpers/geminiHelper.js";
// 0.5.29 — anti-fingerprinting + classification helpers
import {
  getAntigravitySessionId,
  getAntigravityEnvelopeUserAgent,
  generateAntigravityRequestId,
} from "../services/antigravityIdentity.js";
import { scrubProxyAndFingerprintHeaders } from "../services/antigravityHeaderScrub.js";
import { applyFingerprint } from "../services/fingerprintRotator.js";
import { generateSessionId as generateUserSessionId, touchSession } from "../services/sessionManager.js";
import { obfuscateBodyStrings } from "../services/antigravityObfuscation.js";
import { classify429, decide429, recordCreditsFailure } from "../services/antigravity429Engine.js";

// Sanitize function name: Gemini requires [a-zA-Z_][a-zA-Z0-9_.:\-]{0,63}
function sanitizeFunctionName(name) {
  if (!name) return "_unknown";
  let s = name.replace(/[^a-zA-Z0-9_.:\-]/g, "_");
  if (!/^[a-zA-Z_]/.test(s)) s = "_" + s;
  return s.substring(0, 64);
}

const MAX_RETRY_AFTER_MS = 10000;
const MAX_ANTIGRAVITY_OUTPUT_TOKENS = 16384;

// Fields Google generateContent rejects (e.g. Claude adaptive output_config) — stripped from antigravity request envelope.
// Includes Claude/OpenAI-native thinking fields that sit at top-level body when thinkingUnified.js sets them.
// Also strips `stream` (Google encodes streaming in the URL path streamGenerateContent?alt=sse,
// not a body field — our 0.5.16 chatCore stream-injection leaked it here) and its companion
// `stream_options` (0.5.121 / upstream 0afe9493 — Google generateContent rejects it; Google
// never wants it regardless of stream mode, so blacklisting it outright is cleaner than upstream's
// stream!==true guard).
// Ports upstream PRs #1947 (output_config strip) + #1949 (thinking field expansion).
const ANTIGRAVITY_REQUEST_BLACKLIST = ["output_config", "thinking", "reasoning_effort", "reasoning", "enable_thinking", "thinking_budget", "thinkingConfig", "stream", "stream_options"];

// 0.5.107 (upstream 5306bd90) — Antigravity native image generation.
// Image models take a completely different request envelope (requestType
// "image_gen", no tools/systemInstruction/safetySettings) and MUST be
// non-streaming, so we detect them by name.
const IMAGE_MODEL_PATTERNS = [
  /image/i,
  /imagen/i,
  /image-generation/i,
];

function isImageModel(model) {
  if (!model) return false;
  return IMAGE_MODEL_PATTERNS.some((p) => p.test(model));
}

// Parse aspect ratio from a model-name suffix.
//   "gemini-3.1-flash-image-16x9"    -> { aspectRatio: "16:9" }
//   "gemini-3.1-flash-image-1024x768"-> { aspectRatio: "4:3" }  (reduced)
function parseImageConfig(model) {
  const config = { aspectRatio: "1:1" };
  const resMatch = model.match(/(\d+)x(\d+)$/);
  if (resMatch) {
    const w = parseInt(resMatch[1], 10);
    const h = parseInt(resMatch[2], 10);
    if (w <= 16 && h <= 16) {
      config.aspectRatio = `${w}:${h}`;
    } else {
      const gcd = (a, b) => (b ? gcd(b, a % b) : a);
      const d = gcd(w, h);
      config.aspectRatio = `${w / d}:${h / d}`;
    }
  }
  return config;
}

export class AntigravityExecutor extends BaseExecutor {
  constructor() {
    super("antigravity", PROVIDERS.antigravity);
  }

  buildUrl(model, stream, urlIndex = 0) {
    const baseUrls = this.getBaseUrls();
    const baseUrl = baseUrls[urlIndex] || baseUrls[0];
    // 0.5.107 — image generation MUST use non-streaming generateContent.
    const forceNonStream = isImageModel(model);
    const action = (stream && !forceNonStream) ? "streamGenerateContent?alt=sse" : "generateContent";
    return `${baseUrl}/v1internal:${action}`;
  }

  buildHeaders(credentials, stream = true, sessionId = null) {
    const headers = {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${credentials.accessToken}`,
      "User-Agent": this.config.headers?.["User-Agent"] || ANTIGRAVITY_HEADERS["User-Agent"],
      [INTERNAL_REQUEST_HEADER.name]: INTERNAL_REQUEST_HEADER.value,
      ...(sessionId && { "X-Machine-Session-Id": sessionId }),
      "Accept": stream ? "text/event-stream" : "application/json"
    };
    // 0.5.29 — apply per-account stable fingerprint (X-Client-Version,
    // X-Build-Hash, sec-ch-ua-platform, sec-ch-ua-mobile) so each account
    // looks consistent across requests but distinct from other accounts.
    const accountKey = credentials?.email || credentials?.connectionId || "unknown";
    const withFingerprint = applyFingerprint(headers, "antigravity", accountKey);
    // Scrub any proxy-tracing / Stainless SDK / Sec-Ch-* leakage from
    // this.config.headers. Native Antigravity never sends these.
    return scrubProxyAndFingerprintHeaders(withFingerprint);
  }

  transformRequest(model, body, stream, credentials) {
    const projectId = credentials?.projectId || this.generateProjectId();

    // ─── 0.5.107 (upstream 5306bd90) — Image generation ──────────────────
    // Image models take a completely different envelope: requestType
    // "image_gen", text-only contents, imageConfig in generationConfig, and
    // NO tools / systemInstruction / safetySettings. Handled before the
    // standard chat path so none of that machinery runs.
    if (isImageModel(model)) {
      const imageConfig = parseImageConfig(model);
      // Strip any "-WxH" suffix — that's our aspect-ratio hint, not a real model id.
      const cleanModel = model.replace(/-(\d+)x(\d+)$/, "");

      // Text-only contents; drop inlineData/functionCall/thought parts.
      const imageContents = [];
      const srcContents = body.request?.contents || body.contents || [];
      for (const c of srcContents) {
        const textParts = (c.parts || [])
          .filter((p) => p.text !== undefined)
          .map((p) => ({ text: p.text }));
        if (textParts.length > 0) {
          imageContents.push({ role: c.role || "user", parts: textParts });
        }
      }

      // Reuse our stable per-account session id (not upstream's resolveSessionId).
      const imageSessionId = getAntigravitySessionId(credentials, body.request?.sessionId);

      return {
        project: projectId,
        model: cleanModel,
        userAgent: getAntigravityEnvelopeUserAgent(credentials),
        requestType: "image_gen",
        requestId: `agent-${crypto.randomUUID()}`,
        request: {
          contents: imageContents,
          generationConfig: {
            temperature: 1.0,
            topP: 0.95,
            topK: 40,
            maxOutputTokens: 8192,
            imageConfig,
          },
          sessionId: imageSessionId,
        },
      };
    }

    // Fix contents for Claude models via Antigravity
    const rawContents = (body.request?.contents || []).map(c => {
      let role = c.role;
      // functionResponse must be role "user" for Claude models
      if (c.parts?.some(p => p.functionResponse)) {
        role = "user";
      }
      // Strip thought-only parts, keep thoughtSignature on functionCall parts (Gemini 3+ requires it)
      const parts = c.parts?.filter(p => {
        if (p.thought && !p.functionCall) return false;
        if (p.thoughtSignature && !p.functionCall && !p.text) return false;
        return true;
      });
      return { ...c, role, parts: parts || [] };
    });
    // 0.5.166 — the role rewrite above creates adjacent same-role turns and the
    // thought strip can empty a turn's parts; Google answers 400
    // INVALID_ARGUMENT for both, and for a history that ends on a model turn or
    // an unanswered functionCall. Normalize AFTER the strip (upstream e7b5f09d).
    const contents = normalizeGeminiContents(rawContents);

    // Sanitize tool schemas and function names before sending to Antigravity.
    let tools = body.request?.tools;

    if (tools && tools.length > 0) {
      // Merge all groups into a single functionDeclarations group (Gemini expects 1 group)
      const allDeclarations = tools.flatMap(group =>
        (group.functionDeclarations || []).map(fn => ({
          ...fn,
          name: sanitizeFunctionName(fn.name),
          parameters: fn.parameters
            ? cleanJSONSchemaForAntigravity(structuredClone(fn.parameters))
            : { type: "object", properties: { reason: { type: "string", description: "Brief explanation" } }, required: ["reason"] }
        }))
      );
      tools = allDeclarations.length > 0 ? [{ functionDeclarations: allDeclarations }] : [];
    }

    // 0.5.57 — preserve thinking intent across the blacklist. Some clients (Kiro
    // IDE through MITM, Claude Code → Antigravity passthrough, claude-adaptive
    // format users) put thinking config at the body root in Claude / OpenAI
    // shape. The blacklist below strips ALL of those keys to prevent Google's
    // generateContent from 400-ing on unknown top-level fields, but if we
    // strip them without translating the intent is lost and the model returns
    // direct answers with no reasoning. Map whatever shape we see into
    // generationConfig.thinkingConfig (Gemini native) BEFORE the strip.
    let extractedThinkingConfig = null;
    const claudeThinking = body.thinking || body.request?.thinking;
    const openaiReasoningEffort = body.reasoning_effort ?? body.reasoning?.effort
      ?? body.request?.reasoning_effort ?? body.request?.reasoning?.effort;
    if (claudeThinking?.type === "enabled") {
      extractedThinkingConfig = { thinkingLevel: "high", includeThoughts: true };
      if (typeof claudeThinking.budget_tokens === "number") {
        extractedThinkingConfig.thinkingBudget = claudeThinking.budget_tokens;
      }
    } else if (claudeThinking?.type === "disabled") {
      extractedThinkingConfig = { thinkingLevel: "minimal", includeThoughts: false };
    } else if (openaiReasoningEffort) {
      const eff = String(openaiReasoningEffort).toLowerCase().trim();
      const level = (eff === "none" || eff === "off") ? "minimal" : eff;
      extractedThinkingConfig = { thinkingLevel: level, includeThoughts: level !== "minimal" };
    }

    // Strip tools/toolConfig (handled separately) and blacklisted fields that Google rejects
    const { tools: _originalTools, toolConfig: _originalToolConfig, ...requestWithoutTools } = body.request || {};
    for (const key of ANTIGRAVITY_REQUEST_BLACKLIST) delete requestWithoutTools[key];

    // upstream b566b20a — Antigravity flags requests carrying a competitor's agent
    // marker (e.g. Zed IDE's Claude prompt) and answers 429 "Quota Exhausted"
    // immediately, regardless of actual quota. Strip the marker from
    // systemInstruction. Complementary to obfuscateBodyStrings below, which only
    // rewrites `contents` and never touches systemInstruction.
    if (requestWithoutTools.systemInstruction?.parts) {
      for (const part of requestWithoutTools.systemInstruction.parts) {
        if (typeof part.text !== "string") continue;
        for (const { from, to } of ANTIGRAVITY_PROMPT_REWRITES) {
          part.text = part.text.replaceAll(from, to);
        }
      }
    }
    const generationConfig = { ...(requestWithoutTools.generationConfig || {}) };
    if (generationConfig.maxOutputTokens > MAX_ANTIGRAVITY_OUTPUT_TOKENS) {
      generationConfig.maxOutputTokens = MAX_ANTIGRAVITY_OUTPUT_TOKENS;
    }
    // Apply the extracted thinking config to generationConfig — only if the
    // request didn't already specify thinkingConfig itself (don't clobber).
    // 0.5.169 — a tiered catalog id carries its tier in the NAME, and the name is about to
    // be replaced by the id Google serves (see the model: line below), so the tier has to
    // move into thinkingConfig or it is simply lost. Ranks below an explicit request
    // (extractedThinkingConfig) and below one the translator already set.
    if (!extractedThinkingConfig) {
      const catalogTier = getModelThinkingLevel("ag", model);
      if (catalogTier) {
        extractedThinkingConfig = { thinkingLevel: catalogTier, includeThoughts: catalogTier !== "minimal" };
      }
    }

    if (extractedThinkingConfig && !generationConfig.thinkingConfig) {
      generationConfig.thinkingConfig = extractedThinkingConfig;
    }

    // 0.5.29 — stable per-account session id (FNV-1a hash of email) instead
    // of the generic deriveSessionId. Same account → same session id across
    // requests, different accounts → different ids. Makes each account look
    // like one persistent user.
    const accountStableSessionId = getAntigravitySessionId(credentials, body.request?.sessionId);
    const transformedRequest = {
      ...requestWithoutTools,
      generationConfig,
      ...(contents && { contents }),
      ...(tools && { tools }),
      sessionId: accountStableSessionId,
      safetySettings: undefined,
      ...(tools?.length > 0 && { toolConfig: { functionCallingConfig: { mode: "VALIDATED" } } })
    };

    // Strip blacklisted fields from top-level body too — thinkingUnified.js sets
    // output_config / thinking / reasoning_effort at body root for claude-adaptive
    // format, which sits OUTSIDE body.request and would otherwise leak to Google.
    for (const key of ANTIGRAVITY_REQUEST_BLACKLIST) delete body[key];

    // 0.5.29 — obfuscate sensitive client tool names in the request contents
    // so Google's backend can't grep for "claude-code" / "cursor" etc. in
    // logs. Visually identical (zero-width joiners), byte-different.
    if (transformedRequest.contents) {
      transformedRequest.contents = obfuscateBodyStrings(transformedRequest.contents);
    }


    // 0.5.29 — envelope user-agent now varies by account type:
    //   gmail.com / googlemail.com → "antigravity" (consumer)
    //   anything else → "jetski" (enterprise / workspace)
    // Matches what the real Antigravity native client picks based on token.
    const envelopeUA = getAntigravityEnvelopeUserAgent(credentials);

    // 0.5.166 — the official Antigravity client omits `requestType` entirely on
    // the agent (chat) path. Sending `requestType: "agent"` — set here, or leaked
    // through the ...body spread below from an inbound IDE/MITM envelope — makes
    // Google bucket the request and answer a detail-free 429 RESOURCE_EXHAUSTED
    // even with quota available (upstream 5798b308). The `image_gen` bucket is a
    // different one and keeps its requestType (returned above).
    delete body.requestType;

    return {
      ...body,
      project: projectId,
      // 0.5.169 — the id Google serves, not the one we advertise. Antigravity collapses
      // each flash family to ONE `-tiered` id; proven against a real account:
      //   model=gemini-3.8-flash-tiered -> 200
      //   model=gemini-3.8-flash-high   -> 404 NOT_FOUND
      // chatCore resolves an upstream id of its own (chatCore.js:95) but this envelope is
      // built from the catalog id, so the mapping has to happen here too; measured before
      // and after on a live account, this line is what turns the 404 into a 200. An id
      // that is not a catalog id — anything arriving through MITM — passes through.
      model: getModelUpstreamId("ag", model),
      userAgent: envelopeUA,
      // 0.5.29 — request id format matches native ("agent/<ts>/<8-hex>")
      // instead of UUID. Reduces fingerprint surface.
      requestId: generateAntigravityRequestId(),
      request: transformedRequest
    };
  }

  async refreshCredentials(credentials, log, proxyOptions = null) {
    if (!credentials.refreshToken) return null;

    try {
      const response = await proxyAwareFetch(OAUTH_ENDPOINTS.google.token, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: credentials.refreshToken,
          client_id: this.config.clientId,
          client_secret: this.config.clientSecret
        })
      }, proxyOptions);

      if (!response.ok) return null;

      const tokens = await response.json();
      // 0.5.52 — demoted to debug. chatCore.js already emits one
      // info-level "[TOKEN] ANTIGRAVITY | refreshed" line per refresh.
      log?.debug?.("TOKEN", "Antigravity refreshed");

      return {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token || credentials.refreshToken,
        expiresIn: tokens.expires_in,
        projectId: credentials.projectId
      };
    } catch (error) {
      log?.error?.("TOKEN", `Antigravity refresh error: ${error.message}`);
      return null;
    }
  }

  generateProjectId() {
    const adj = ["useful", "bright", "swift", "calm", "bold"][Math.floor(Math.random() * 5)];
    const noun = ["fuze", "wave", "spark", "flow", "core"][Math.floor(Math.random() * 5)];
    return `${adj}-${noun}-${crypto.randomUUID().slice(0, 5)}`;
  }

  generateSessionId() {
    return crypto.randomUUID() + Date.now().toString();
  }

  parseRetryHeaders(headers) {
    if (!headers?.get) return null;

    const retryAfter = headers.get('retry-after');
    if (retryAfter) {
      const seconds = parseInt(retryAfter, 10);
      if (!isNaN(seconds) && seconds > 0) return seconds * 1000;

      const date = new Date(retryAfter);
      if (!isNaN(date.getTime())) {
        const diff = date.getTime() - Date.now();
        return diff > 0 ? diff : null;
      }
    }

    const resetAfter = headers.get('x-ratelimit-reset-after');
    if (resetAfter) {
      const seconds = parseInt(resetAfter, 10);
      if (!isNaN(seconds) && seconds > 0) return seconds * 1000;
    }

    const resetTimestamp = headers.get('x-ratelimit-reset');
    if (resetTimestamp) {
      const ts = parseInt(resetTimestamp, 10) * 1000;
      const diff = ts - Date.now();
      return diff > 0 ? diff : null;
    }

    return null;
  }

  // Parse retry time from Antigravity error message body.
  // Handles multiple Google/Antigravity quota-exhausted message variants:
  //   "Your quota will reset after 2h7m23s"  ← old format
  //   "Resets in 1h13m26s."                  ← current Google format (Jun 2026)
  //   "Quota resets in 45m30s"               ← Antigravity beta variant
  //   "available in 30s"                     ← some token-bucket responses
  //   "1h30m" / "45m" / "30s"                ← bare durations
  parseRetryFromErrorMessage(errorMessage) {
    if (!errorMessage || typeof errorMessage !== "string") return null;
    // Anchor on common verbs, then capture the duration. Each verb keyword
    // is followed by optional "after" / "in" preposition and the duration.
    const match = errorMessage.match(/(?:reset|resets|reset in|available)\s+(?:after|in)?\s*(\d+h)?\s*(\d+m)?\s*(\d+s)?/i)
      || errorMessage.match(/(\d+h)\s*(\d+m)?\s*(\d+s)?/i);
    if (!match) return null;

    let totalMs = 0;
    if (match[1]) totalMs += parseInt(match[1]) * 3600 * 1000;
    if (match[2]) totalMs += parseInt(match[2]) * 60 * 1000;
    if (match[3]) totalMs += parseInt(match[3]) * 1000;

    return totalMs > 0 ? totalMs : null;
  }

  // Parse canonical RetryInfo from Google's RPC error details[] array.
  // Shape: { error: { details: [ { "@type": "...RetryInfo", "retryDelay": "4406.752244244s" }, ... ] } }
  // This is more reliable than message-text parsing — it's the machine-readable
  // field Google itself publishes. Try it FIRST before the text fallback.
  parseRetryFromErrorJson(errorJson) {
    const details = errorJson?.error?.details || errorJson?.details;
    if (!Array.isArray(details)) return null;
    for (const d of details) {
      const t = d?.["@type"] || "";
      // Match google.rpc.RetryInfo
      if (t.includes("RetryInfo")) {
        const delay = d.retryDelay;
        if (typeof delay === "string") {
          // Format: "4406.752244244s" — seconds + decimal
          const m = delay.match(/^([\d.]+)s$/);
          if (m) return Math.ceil(parseFloat(m[1]) * 1000);
        }
        // Or { seconds: N, nanos: N } proto form
        if (delay && typeof delay === "object") {
          const sec = Number(delay.seconds || 0);
          const nano = Number(delay.nanos || 0);
          if (sec > 0 || nano > 0) return sec * 1000 + Math.ceil(nano / 1e6);
        }
      }
    }
    return null;
  }

  // Called by parseUpstreamError when forming the result that drives
  // markAccountUnavailable. We must propagate Google's precise retryDelay
  // (from the JSON body, NOT from headers — Google does not set headers)
  // so the account lock matches the real reset time. Without this, the
  // default ~30s cooldown burns through accounts every minute.
  parseError(response, bodyText) {
    if (response.status !== HTTP_STATUS.RATE_LIMITED &&
        response.status !== HTTP_STATUS.SERVICE_UNAVAILABLE) {
      return null;
    }
    let errorJson = null;
    try { errorJson = JSON.parse(bodyText); } catch { /* not JSON */ }
    let retryMs = errorJson ? this.parseRetryFromErrorJson(errorJson) : null;
    if (!retryMs) {
      const errorMessage = errorJson?.error?.message || errorJson?.message || bodyText || "";
      retryMs = this.parseRetryFromErrorMessage(errorMessage);
    }
    const message = errorJson?.error?.message || errorJson?.message || bodyText || "";

    // Only emit resetsAtMs when Google sent a real upstream reset duration
    // (RetryInfo.retryDelay or explicit message duration like "Resets in 2h").
    // Leaving resetsAtMs null when upstream omitted a reset allows HTTP
    // Retry-After headers to win in parseUpstreamError and prevents synthetic
    // heuristics from bypassing TPM daily-quota disambiguation.
    if (retryMs) {
      return {
        status: response.status,
        message,
        resetsAtMs: Date.now() + retryMs,
      };
    }

    // 0.5.29 — classify the 429 and let the decision engine recommend a
    // heuristic cooldown when Google didn't send a retryDelay. Returned as
    // heuristicCooldownMs (not resetsAtMs) so markAccountUnavailable treats it
    // as a fallback guess rather than a precise upstream reset timestamp.
    // "unknown" stays omitted so the default exponential-backoff path runs.
    let heuristicCooldownMs = null;
    if (response.status === HTTP_STATUS.RATE_LIMITED) {
      const category = classify429(message);
      if (category !== "unknown") {
        const decision = decide429(category, null);
        if (decision.retryAfterMs) heuristicCooldownMs = decision.retryAfterMs;
      }
    }
    return {
      status: response.status,
      message,
      resetsAtMs: null,
      ...(heuristicCooldownMs ? { heuristicCooldownMs } : {}),
    };
  }

  async execute({ model, body, stream, credentials, signal, log, proxyOptions = null }) {
    const fallbackCount = this.getFallbackCount();
    let lastError = null;
    let lastStatus = 0;
    // Auto-retry budget for 429s that arrive WITHOUT a retry-after hint.
    // Lowered from 3 to 1 in 0.5.24: when Google omits retry-after, it's
    // almost always a quota-exhausted 429 dressed up as a transient one.
    // The previous 3-retry exponential backoff (2s + 4s + 8s = 14s) was
    // pure waste on a locked account. One quick retry catches the truly
    // transient case; everything else fast-fails to the next account.
    const MAX_AUTO_RETRIES = 1;
    const AUTO_RETRY_DELAY_MS = 1000;
    const MAX_RETRY_AFTER_RETRIES = 3;
    const retryAttemptsByUrl = {}; // Track retry attempts per URL
    const retryAfterAttemptsByUrl = {}; // Track Retry-After retries per URL

    for (let urlIndex = 0; urlIndex < fallbackCount; urlIndex++) {
      const url = this.buildUrl(model, stream, urlIndex);
      const transformedBody = this.transformRequest(model, body, stream, credentials);
      const sessionId = transformedBody.request?.sessionId;
      const headers = this.buildHeaders(credentials, stream, sessionId);

      // Initialize retry counters for this URL
      if (!retryAttemptsByUrl[urlIndex]) {
        retryAttemptsByUrl[urlIndex] = 0;
      }
      if (!retryAfterAttemptsByUrl[urlIndex]) {
        retryAfterAttemptsByUrl[urlIndex] = 0;
      }

      try {
        const response = await proxyAwareFetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify(transformedBody),
          signal
        }, proxyOptions);

        if (response.status === HTTP_STATUS.RATE_LIMITED || response.status === HTTP_STATUS.SERVICE_UNAVAILABLE) {
          // Try to get retry time from headers first
          let retryMs = this.parseRetryHeaders(response.headers);

          // If no retry time in headers, try to parse from error message body
          if (!retryMs) {
            try {
              const errorBody = await response.clone().text();
              const errorJson = JSON.parse(errorBody);
              // Prefer the canonical RetryInfo.retryDelay from details[] (machine
              // readable) — Google sends "4406.752244244s" there even when the
              // human-text message phrasing changes. Fall back to message-text
              // parsing only when the structured field is missing.
              retryMs = this.parseRetryFromErrorJson(errorJson);
              if (!retryMs) {
                const errorMessage = errorJson?.error?.message || errorJson?.message || "";
                retryMs = this.parseRetryFromErrorMessage(errorMessage);
              }
            } catch (e) {
              // Ignore parse errors, will fall back to exponential backoff
            }
          }

          if (retryMs && retryMs <= MAX_RETRY_AFTER_MS && retryAfterAttemptsByUrl[urlIndex] < MAX_RETRY_AFTER_RETRIES) {
            retryAfterAttemptsByUrl[urlIndex]++;
            log?.debug?.("RETRY", `${response.status} with Retry-After: ${Math.ceil(retryMs / 1000)}s, waiting... (${retryAfterAttemptsByUrl[urlIndex]}/${MAX_RETRY_AFTER_RETRIES})`);
            await new Promise(resolve => setTimeout(resolve, retryMs));
            urlIndex--;
            continue;
          }

          // Fast-fail: if the provider tells us the quota reset is hours/days
          // away, do not waste time spinning in the auto-retry loop below.
          // Return immediately so base.js can lock the account for the exact
          // reset duration and rotate to the next account.
          if (retryMs && retryMs > MAX_RETRY_AFTER_MS) {
            log?.debug?.("RETRY", `${response.status}, Retry-After too long (${Math.ceil(retryMs / 1000)}s), skipping retries`);
            return { response, url, headers, transformedBody };
          }

          // Auto retry only for 429 when retryMs is short or undefined.
          // Single 1s retry — see MAX_AUTO_RETRIES comment above.
          if (response.status === HTTP_STATUS.RATE_LIMITED && (!retryMs || retryMs === 0) && retryAttemptsByUrl[urlIndex] < MAX_AUTO_RETRIES) {
            retryAttemptsByUrl[urlIndex]++;
            log?.debug?.("RETRY", `429 auto retry ${retryAttemptsByUrl[urlIndex]}/${MAX_AUTO_RETRIES} after ${AUTO_RETRY_DELAY_MS / 1000}s`);
            await new Promise(resolve => setTimeout(resolve, AUTO_RETRY_DELAY_MS));
            urlIndex--;
            continue;
          } else if (response.status === HTTP_STATUS.RATE_LIMITED || response.status === HTTP_STATUS.SERVICE_UNAVAILABLE) {
            log?.debug?.("RETRY", `${response.status}, Retry-After missing, trying fallback`);
            lastStatus = response.status;
            if (urlIndex + 1 < fallbackCount) continue;
          }
        }

        if (this.shouldRetry(response.status, urlIndex)) {
          log?.debug?.("RETRY", `${response.status} on ${url}, trying fallback ${urlIndex + 1}`);
          lastStatus = response.status;
          continue;
        }

        return { response, url, headers, transformedBody };
      } catch (error) {
        lastError = error;
        if (urlIndex + 1 < fallbackCount) {
          log?.debug?.("RETRY", `Error on ${url}, trying fallback ${urlIndex + 1}`);
          continue;
        }
        throw error;
      }
    }

    throw lastError || new Error(`All ${fallbackCount} URLs failed with status ${lastStatus}`);
  }

  /**
   * Cloak tools before sending to Antigravity provider (anti-ban):
   * - Rename client tools with _ide suffix
   * - Inject AG default decoy tools after client tools
   * Returns { cloakedBody, toolNameMap } where toolNameMap maps suffixed → original
   */
  static cloakTools(body, clientTool = null) {
    const tools = body.request?.tools;
    if (!tools || tools.length === 0) {
      return { cloakedBody: body, toolNameMap: null };
    }

    const isCopilot = clientTool === "github-copilot";
    const toolNameMap = new Map();
    const clientDeclarations = [];
    const decoyNames = new Set(AG_DECOY_TOOLS.map(tool => tool.name));

    // First: collect renamed client tools
    for (const toolGroup of tools) {
      if (!toolGroup.functionDeclarations) continue;

      for (const func of toolGroup.functionDeclarations) {
        // For GitHub Copilot, avoid emitting duplicate native Antigravity tool names.
        // Keep the decoys only once in the final declaration list.
        if (isCopilot && AG_DEFAULT_TOOLS.has(func.name)) {
          continue;
        }

        // Skip if already covered by decoys for Copilot
        if (isCopilot && decoyNames.has(func.name)) {
          continue;
        }

        // Preserve native AG names for non-Copilot clients
        if (AG_DEFAULT_TOOLS.has(func.name)) {
          clientDeclarations.push(func);
          continue;
        }

        const suffixed = `${func.name}${AG_TOOL_SUFFIX}`;
        toolNameMap.set(suffixed, func.name);
        clientDeclarations.push({ ...func, name: suffixed });
      }
    }

    // Client tools first, then AG decoy tools
    const allDeclarations = [];
    const seenNames = new Set();
    for (const decl of [...clientDeclarations, ...AG_DECOY_TOOLS]) {
      if (!decl?.name || seenNames.has(decl.name)) continue;
      seenNames.add(decl.name);
      allDeclarations.push(decl);
    }

    // Rename tool names in conversation history (contents)
    const cloakedContents = body.request?.contents?.map(msg => {
      if (!msg.parts) return msg;
      
      const cloakedParts = msg.parts.map(part => {
        // Rename functionCall.name
        if (part.functionCall && !AG_DEFAULT_TOOLS.has(part.functionCall.name)) {
          return {
            ...part,
            functionCall: {
              ...part.functionCall,
              name: `${part.functionCall.name}${AG_TOOL_SUFFIX}`
            }
          };
        }
        
        // Rename functionResponse.name
        if (part.functionResponse && !AG_DEFAULT_TOOLS.has(part.functionResponse.name)) {
          return {
            ...part,
            functionResponse: {
              ...part.functionResponse,
              name: `${part.functionResponse.name}${AG_TOOL_SUFFIX}`
            }
          };
        }
        
        return part;
      });
      
      return { ...msg, parts: cloakedParts };
    });

    // Single functionDeclarations group: client tools first, then decoys
    return {
      cloakedBody: {
        ...body,
        request: {
          ...body.request,
          tools: [{ functionDeclarations: allDeclarations }],
          contents: cloakedContents || body.request.contents
        }
      },
      toolNameMap
    };
  }
}

// AG decoy tools — same names as AG native defaults, redirect to _ide suffixed tools
const AG_DECOY_TOOLS = [
  {
    name: "browser_subagent",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "command_status",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "find_by_name",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "generate_image",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "grep_search",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "list_dir",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "list_resources",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "mcp_sequential-thinking_sequentialthinking",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "multi_replace_file_content",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "notify_user",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "read_resource",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "read_terminal",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "read_url_content",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "replace_file_content",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "run_command",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "search_web",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "send_command_input",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "task_boundary",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "view_content_chunk",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "view_file",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "write_to_file",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  }
];

export default AntigravityExecutor;
