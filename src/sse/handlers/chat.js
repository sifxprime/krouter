import "open-sse/index.js";

import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  isValidApiKey,
} from "../services/auth.js";
import { getSettings } from "@/lib/localDb";
import { getModelInfo, getComboModels } from "../services/model.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import { getEffectiveFallbackStrategy, getEffectiveStickyRoundRobinLimit } from "open-sse/config/providerStrategy.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { parkedAccountStatus } from "open-sse/services/accountFallback.js";
import { getRetiredModelError } from "open-sse/config/retiredModels.js";
import { handleComboChat, handleFusionChat, detectRequiredCapabilities } from "open-sse/services/combo.js";
import { augmentModelsWithCapacityAdapter, withCapacityAdapterStripping, getActiveAdapterStrategy } from "open-sse/services/capacityAdapter.js";
import { handleBypassRequest } from "open-sse/utils/bypassHandler.js";
import { getTransform as getPxpipeTransform, configureModelBases as configurePxpipeModels } from "@/lib/pxpipe/loader.js";
import { appendPxpipeEvent } from "@/lib/pxpipe/events.js";

// Load the pxpipe transform AND push the configured model allowlist, so the
// feature actually fires for the user's models (the package defaults to
// claude-fable-5 only). Returns null when disabled/not installed (fail-open).
async function resolvePxpipeTransform(settings) {
  if (!settings?.pxpipeEnabled) return null;
  await configurePxpipeModels(settings.pxpipeModels);
  return getPxpipeTransform();
}
import { lookupCache, saveToCache } from "open-sse/services/responseCache.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { recordOutcome } from "@/shared/services/connectionHealth";
import { detectFormatByEndpoint } from "open-sse/translator/formats.js";
import * as log from "../utils/logger.js";
import { updateProviderCredentials, checkAndRefreshToken } from "../services/tokenRefresh.js";
import { getProjectIdForConnection } from "open-sse/services/projectId.js";
import { ensureStickyBindingsHydrated } from "@/lib/db/repos/stickyBindingsRepo.js";
import {
  generateConversationFingerprint,
  getStickyConnection,
  bindConversationConnection,
  clearStickyConnection,
} from "open-sse/services/sessionManager.js";

// Combo can nest into another combo (e.g. user creates "coding" that points at
// "coding2"). A misconfigured combo that references itself, or a cycle between
// two combos, would otherwise loop until the stack blew up. Cap the depth low
// — combos referencing combos referencing combos is already a smell.
const MAX_COMBO_RECURSION_DEPTH = 3;

/**
 * Handle chat completion request
 * Supports: OpenAI, Claude, Gemini, OpenAI Responses API formats
 * Format detection and translation handled by translator
 */
export async function handleChat(request, clientRawRequest = null) {
  let body;
  try {
    body = await request.json();
  } catch {
    log.warn("CHAT", "Invalid JSON body");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }

  // Build clientRawRequest for logging (if not provided)
  if (!clientRawRequest) {
    const url = new URL(request.url);
    clientRawRequest = {
      endpoint: url.pathname,
      body,
      headers: Object.fromEntries(request.headers.entries())
    };
  }
  // 0.5.123 (upstream 13ed1456) — removed cacheClaudeHeaders(): the global cache it
  // fed leaked one client's identity headers onto every later request. The claude
  // executor now uses the static per-provider fingerprint + per-model anthropic-beta.

  // Log request endpoint and model
  const url = new URL(request.url);
  // Claude Code appends `[1m]` to the model name when the 1M-context beta is on, and the
  // marker matches no combo, alias or provider/model pair — so the request died at model
  // resolution with "Invalid model format". The capability itself rides in the
  // anthropic-beta header, which is forwarded untouched. (upstream ee7a9616)
  const { model: modelStr, contextMarker } = stripModelContextMarker(body.model);
  if (contextMarker) body.model = modelStr;

  // Count messages (support both messages[] and input[] formats)
  const msgCount = body.messages?.length || body.input?.length || 0;
  const toolCount = body.tools?.length || 0;
  const effort = body.reasoning_effort || body.reasoning?.effort || null;
  log.request("POST", `${url.pathname} | ${modelStr} | ${msgCount} msgs${toolCount ? ` | ${toolCount} tools` : ""}${effort ? ` | effort=${effort}` : ""}`);

  // Log API key (masked)
  const authHeader = request.headers.get("Authorization");
  const apiKey = extractApiKey(request);
  if (authHeader && apiKey) {
    const masked = log.maskKey(apiKey);
    log.debug("AUTH", `API Key: ${masked}`);
  } else {
    log.debug("AUTH", "No API key provided (local mode)");
  }

  // Enforce API key if enabled in settings
  const settings = await getSettings();
  if (settings.requireApiKey) {
    if (!apiKey) {
      log.warn("AUTH", "Missing API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
    }
    const valid = await isValidApiKey(apiKey);
    if (!valid) {
      log.warn("AUTH", "Invalid API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
    }
  }

  if (!modelStr) {
    log.warn("CHAT", "Missing model");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
  }

  // Routing intelligence (0.5.29) — lightweight intent classification + complexity
  // score, logged for the dashboard / debug, NOT used to override user routing.
  // Opt-in display: settings.routingIntelligenceEnabled (default true, log-only).
  try {
    const { classifyPromptIntent } = await import("open-sse/services/intentClassifier.js");
    const { classifyRequestComplexity } = await import("open-sse/services/complexityRouter.js");
    const firstUserMsg = (body?.messages || []).find(m => m?.role === "user");
    const promptText = typeof firstUserMsg?.content === "string"
      ? firstUserMsg.content
      : Array.isArray(firstUserMsg?.content)
        ? (firstUserMsg.content.find(p => p?.text)?.text || "")
        : "";
    const systemMsg = (body?.messages || []).find(m => m?.role === "system");
    const systemText = typeof systemMsg?.content === "string" ? systemMsg.content : "";
    const intent = classifyPromptIntent(promptText, systemText);
    const complexity = classifyRequestComplexity(body);
    log.debug("ROUTING", `intent=${intent} | complexity=${complexity.level} score=${complexity.score} tier=${complexity.recommendedTier}${complexity.hasToolUse ? " tools=yes" : ""}`);
  } catch (e) {
    // fail-open: routing intelligence is purely advisory
    log.debug("ROUTING", `classify failed: ${e?.message}`);
  }

  // Bypass naming/warmup requests before combo rotation to avoid wasting rotation slots
  const userAgent = request?.headers?.get("user-agent") || "";
  const bypassResponse = handleBypassRequest(body, modelStr, userAgent, !!settings.ccFilterNaming);
  if (bypassResponse) return bypassResponse.response || bypassResponse;

  // Response cache: serve repeated identical non-streaming requests from memory
  // (warmup probes, title generation, structured-output retries). Cache is keyed
  // by exact request shape and gated on temperature ≤ 0.3 + stream=false.
  if (settings.responseCacheEnabled) {
    const cached = lookupCache({ model: modelStr, body });
    if (cached) {
      log.info("CHAT", `[CACHE HIT] ${modelStr} (${cached.bodyBytes}B saved)`);
      return new Response(cached.body, {
        status: cached.status,
        headers: {
          "Content-Type": cached.contentType,
          "X-Cache": "HIT",
          "X-Cache-Age-Ms": String(Date.now() - cached.storedAt),
        },
      });
    }
  }

  // 0.5.125 (upstream 6498b312) — modalities the request actually carries, so the
  // capacity adapter can float in a capable fallback model when the target can't.
  const requiredCapabilities = detectRequiredCapabilities(body);

  // Check if model is a combo (has multiple models with fallback)
  const comboModels = await getComboModels(modelStr);
  if (comboModels) {
    // Check for combo-specific strategy first, fallback to global
    const comboStrategies = settings.comboStrategies || {};
    const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
    const comboStrategy = comboSpecificStrategy || settings.comboStrategy || "fallback";
    // Append capacity-adapter models only when NO combo member can satisfy the request.
    const augmentedModels = augmentModelsWithCapacityAdapter(comboModels, requiredCapabilities, settings);
    const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));

    if (comboStrategy === "fusion") {
      log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion)`);
      return handleFusionChat({
        body,
        models: comboModels,
        handleSingleModel: (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, settings, 1),
        log,
        comboName: modelStr,
        judgeModel: comboStrategies[modelStr]?.judgeModel,
        tuning: comboStrategies[modelStr]?.fusionTuning,
      });
    }

    const comboStickyLimit = settings.comboStickyRoundRobinLimit;
    log.info("CHAT", `Combo "${modelStr}" with ${augmentedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
    return handleComboChat({
      body,
      models: augmentedModels,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, settings, 1),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy,
      comboStickyLimit
    });
  }

  // Single model request — may still switch to a capacity-adapter model if the
  // target lacks a capability the request needs (e.g. no vision, request has an image).
  const soloAugmented = augmentModelsWithCapacityAdapter([modelStr], requiredCapabilities, settings);
  if (soloAugmented.length > 1) {
    const adapterAdded = soloAugmented.filter((m) => m !== modelStr);
    log.info("CHAT", `Capacity adapter for [${[...requiredCapabilities].join(",")}] on "${modelStr}" → trying ${soloAugmented.join(", ")}`);
    return handleComboChat({
      body,
      models: soloAugmented,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, settings, 1),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy: getActiveAdapterStrategy(requiredCapabilities, settings)
    });
  }

  return handleSingleModelChat(body, modelStr, clientRawRequest, request, apiKey, settings, 0);
}

/**
 * Handle single model chat request
 * @param {object} settings - Settings read once at the top of handleChat (avoids redundant DB reads on every request and inside the fallback loop)
 * @param {number} depth - Combo recursion depth; capped at MAX_COMBO_RECURSION_DEPTH
 */
async function handleSingleModelChat(body, modelStr, clientRawRequest = null, request = null, apiKey = null, settings = null, depth = 0) {
  // Settings comes from handleChat; only re-read if invoked through an unusual path that bypassed the top-level.
  if (!settings) settings = await getSettings();
  const modelInfo = await getModelInfo(modelStr);

  // If provider is null, this might be a combo name - check and handle
  if (!modelInfo.provider) {
    const comboModels = await getComboModels(modelStr);
    if (comboModels) {
      if (depth >= MAX_COMBO_RECURSION_DEPTH) {
        log.warn("CHAT", `Combo recursion limit hit for "${modelStr}" at depth ${depth} — refusing to dispatch`);
        return errorResponse(HTTP_STATUS.BAD_REQUEST, `Combo recursion limit (${MAX_COMBO_RECURSION_DEPTH}) exceeded for "${modelStr}"`);
      }
      // Check for combo-specific strategy first, fallback to global
      const comboStrategies = settings.comboStrategies || {};
      const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
      const comboStrategy = comboSpecificStrategy || settings.comboStrategy || "fallback";

      if (comboStrategy === "fusion") {
        log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion, depth: ${depth})`);
        return handleFusionChat({
          body,
          models: comboModels,
          handleSingleModel: (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, settings, depth + 1),
          log,
          comboName: modelStr,
          judgeModel: comboStrategies[modelStr]?.judgeModel,
          tuning: comboStrategies[modelStr]?.fusionTuning,
        });
      }

      const comboStickyLimit = settings.comboStickyRoundRobinLimit;
      log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit}, depth: ${depth})`);
      return handleComboChat({
        body,
        models: comboModels,
        handleSingleModel: (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, settings, depth + 1),
        log,
        comboName: modelStr,
        comboStrategy,
        comboStickyLimit
      });
    }
    log.warn("CHAT", "Invalid model format", { model: modelStr });
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
  }

  const { provider, model } = modelInfo;

  // 0.5.119 — Reject models the upstream has retired with a clear, actionable
  // message instead of forwarding to the provider and surfacing its opaque
  // reply (OpenCode returns `ModelError: Model <x> is not supported`). Their
  // free tier is dead; the live equivalents are on paid opencode-go (API key).
  const retiredError = getRetiredModelError(model);
  if (retiredError) {
    log.warn("CHAT", `Retired model "${model}" requested → ${retiredError}`);
    return errorResponse(HTTP_STATUS.BAD_REQUEST, retiredError);
  }

  // Log model routing (alias → actual model)
  if (modelStr !== `${provider}/${model}`) {
    log.info("ROUTING", `${modelStr} → ${provider}/${model}`);
  } else {
    log.info("ROUTING", `Provider: ${provider}, Model: ${model}`);
  }

  // Extract userAgent from request
  const userAgent = request?.headers?.get("user-agent") || "";
  // "Test Connection" probes set this header to force a fresh upstream call
  // even when cached modelLock cooldowns would normally exclude the account.
  // Without this, a model that already recovered upstream would keep showing
  // a 30-min-stale error in the dashboard.
  const bypassModelLock = request?.headers?.get("x-bypass-modellock") === "1";

  // Try with available accounts (fallback on errors)
  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;

  // 0.5.32 — conversation stickiness across rotation. Compute a fingerprint
  // that is stable across the whole conversation (same model+system+tools+
  // first-user msg+provider) but does NOT include connectionId.
  // Under round-robin, enforce stickyRoundRobinLimit honestly:
  //   - 0      : pin active conversations for their full lifetime (until 15m
  //              idle TTL or failover) so upstream prompt caches stay warm,
  //              while new conversations rotate 1-per-account in auth.js.
  //   - N >= 1 : keep an active conversation pinned for up to N calls, then
  //              rotate to the next account (1 = rotate every call).
  // Non-round-robin strategies always pin for the full conversation.
  const effectiveStrategy = getEffectiveFallbackStrategy(settings, provider);
  const roundRobinStickyLimit = effectiveStrategy === "round-robin"
    ? getEffectiveStickyRoundRobinLimit(settings, provider)
    : 0;
  const conversationFingerprint = generateConversationFingerprint(body, { provider });
  if (conversationFingerprint) {
    await ensureStickyBindingsHydrated();
  }
  let stickyConnectionId = conversationFingerprint
    ? getStickyConnection(conversationFingerprint, { maxUses: roundRobinStickyLimit })
    : null;

  while (true) {
    const credentials = await getProviderCredentials(provider, excludeConnectionIds, model, {
      bypassModelLock,
      // Only use sticky on the FIRST iteration. If the sticky account fails
      // (returned in excludeConnectionIds on retry), fall through to normal
      // selection — option (a): drop stickiness rather than wait for recovery.
      preferredConnectionId: (stickyConnectionId && !excludeConnectionIds.has(stickyConnectionId)) ? stickyConnectionId : null,
    });

    // All accounts unavailable
    if (!credentials || credentials.allRateLimited) {
      if (credentials?.allRateLimited) {
        const errorMsg = lastError || credentials.lastError || "Unavailable";
        // 0.5.166 — every account is parked: always 503 + Retry-After, never the last
        // upstream status. A stale 401/400 here made Claude Code treat a cooldown as a
        // bad key (upstream 15687d19).
        // 0.5.169 — with one carve-out. A 404 is request-scoped: the model id is wrong,
        // and no wait fixes it, so answering 503 + "retry after 30m" parks the client on
        // something that will never change. Report the 404 and send no Retry-After, so
        // the client picks another model instead of sleeping. See parkedAccountStatus.
        const status = parkedAccountStatus(credentials.lastErrorCode, HTTP_STATUS.SERVICE_UNAVAILABLE);
        log.warn("CHAT", `[${provider}/${model}] ${errorMsg} (${status === HTTP_STATUS.SERVICE_UNAVAILABLE ? credentials.retryAfterHuman : `reported as ${status}`})`);
        if (status !== HTTP_STATUS.SERVICE_UNAVAILABLE) {
          return errorResponse(status, `[${provider}/${model}] ${errorMsg}`);
        }
        return unavailableResponse(status, `[${provider}/${model}] ${errorMsg}`, credentials.retryAfter, credentials.retryAfterHuman);
      }
      if (excludeConnectionIds.size === 0) {
        log.warn("AUTH", `No active credentials for provider: ${provider}`);
        return errorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, `No active credentials for provider: ${provider}`);
      }
      log.warn("CHAT", "No more accounts available", { provider });
      return errorResponse(lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE, lastError || "All accounts unavailable");
    }

    // Log account selection
    log.info("AUTH", `\x1b[32mUsing ${provider} account: ${credentials.connectionName}\x1b[0m`);

    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);

    // Ensure real project ID is available for providers that need it (P0 fix: cold miss)
    if ((provider === "antigravity" || provider === "gemini-cli") && !refreshedCredentials.projectId) {
      const pid = await getProjectIdForConnection(credentials.connectionId, refreshedCredentials.accessToken, provider);
      if (pid) {
        refreshedCredentials.projectId = pid;
        // Persist to DB in background so subsequent requests have it immediately
        updateProviderCredentials(credentials.connectionId, { projectId: pid }).catch(() => { });
      }
    }

    // Use shared chatCore — settings was passed in from handleChat (read once per request)
    const providerThinking = (settings.providerThinking || {})[provider] || null;
    const modelTransports = (settings.providerModelTransports || {})[provider] || null;
    const requestStartedAtMs = Date.now();
    const result = await handleChatCore({
      body: { ...body, model: `${provider}/${model}` },
      modelInfo: { provider, model },
      // Per-model protocol overrides (OpenCode Go) ride on a request-scoped copy;
      // the stored connection is never touched.
      credentials: modelTransports ? { ...refreshedCredentials, modelTransports } : refreshedCredentials,
      log,
      clientRawRequest,
      connectionId: credentials.connectionId,
      userAgent,
      apiKey,
      ccFilterNaming: !!settings.ccFilterNaming,
      rtkEnabled: !!settings.rtkEnabled,
      headroomEnabled: !!settings.headroomEnabled,
      headroomUrl: settings.headroomUrl || "http://localhost:8787",
      headroomCompressUserMessages: !!settings.headroomCompressUserMessages,
      cavemanEnabled: !!settings.cavemanEnabled,
      cavemanLevel: settings.cavemanLevel || "full",
      ponytailEnabled: !!settings.ponytailEnabled,
      ponytailLevel: settings.ponytailLevel || "full",
      pxpipeEnabled: !!settings.pxpipeEnabled,
      pxpipeMinChars: settings.pxpipeMinChars,
      pxpipeTimeoutMs: settings.pxpipeTimeoutMs,
      // Lazily warms the in-process module on first use; null when not installed (fail-open).
      pxpipeTransform: await resolvePxpipeTransform(settings),
      onPxpipeEvent: appendPxpipeEvent,
      providerThinking,
      settings, // for emergencyFallback config (0.5.28)
      // Detect source format by endpoint + body
      sourceFormatOverride: request?.url ? detectFormatByEndpoint(new URL(request.url).pathname, body) : null,
      onCredentialsRefreshed: async (newCreds) => {
        await updateProviderCredentials(credentials.connectionId, {
          ...newCreds,
          existingProviderSpecificData: credentials.providerSpecificData,
          testStatus: "active"
        });
      },
      onRequestSuccess: async () => {
        await clearAccountError(credentials.connectionId, credentials, model);
      }
    });

    // Record health observation for this connection (used by the auth picker's
    // smart re-rank). Counts a successful upstream response and tracks the
    // wall-clock latency so consistently-fast accounts float to the top.
    // 0.5.92 — Also emit into the Zenith routing decision log for the dashboard's
    // visibility panel. `meta` is optional in recordOutcome; safe to pass here.
    recordOutcome(
      credentials.connectionId,
      !!result.success,
      Date.now() - requestStartedAtMs,
      { provider, model, strategy: "zenith" },
    );

    if (result.success) {
      // 0.5.32 — record the conversation→account binding so subsequent turns
      // on this same conversation route back to the same account (up to
      // stickyRoundRobinLimit under round-robin, or full conversation when 0 /
      // non-round-robin). Only bind on success — failures shouldn't sticky the
      // user to a misbehaving account.
      if (conversationFingerprint && credentials.connectionId) {
        if (roundRobinStickyLimit === 1) {
          clearStickyConnection(conversationFingerprint);
        } else {
          bindConversationConnection(conversationFingerprint, credentials.connectionId);
        }
      }

      // Save to response cache (best-effort, async — non-blocking).
      // Only fires when caching is enabled AND request body is cacheable
      // (non-streaming + low temperature). Streaming responses are skipped
      // entirely by lookup/save guards.
      if (settings.responseCacheEnabled && body.stream !== true) {
        try {
          const cloned = result.response.clone();
          const contentType = cloned.headers.get("content-type") || "application/json";
          cloned.text().then((respText) => {
            saveToCache({
              model: modelStr,
              body,
              status: cloned.status,
              contentType,
              responseBody: respText,
              estimatedTokens: Math.ceil(respText.length / 4),
              ttlMs: (settings.responseCacheTtlSec || 300) * 1000,
            });
          }).catch(() => { /* ignore */ });
        } catch { /* clone failed — skip cache, return response */ }
      }
      return result.response;
    }

    // Emergency fallback (0.5.28): 402 / budget exhaustion → redirect to free model.
    // Only fires when settings.emergencyFallbackEnabled is true; loop-protected by
    // body.__emergencyFallbackUsed flag.
    if (result.emergencyFallback && !body.__emergencyFallbackUsed) {
      const fb = result.emergencyFallback;
      log.info("EMERGENCY", `${provider}/${model} → ${fb.provider}/${fb.model} (${fb.reason})`);
      try {
        const fbCreds = await getProviderCredentials(fb.provider, new Set(), fb.model);
        if (fbCreds && !fbCreds.allRateLimited) {
          const fbBody = { ...body, __emergencyFallbackUsed: true, model: `${fb.provider}/${fb.model}` };
          if (fb.maxOutputTokens) fbBody.max_tokens = Math.min(fbBody.max_tokens || fb.maxOutputTokens, fb.maxOutputTokens);
          const fbResult = await handleChatCore({
            body: fbBody,
            modelInfo: { provider: fb.provider, model: fb.model },
            credentials: (settings.providerModelTransports || {})[fb.provider]
              ? { ...fbCreds, modelTransports: settings.providerModelTransports[fb.provider] }
              : fbCreds,
            log, clientRawRequest, userAgent, apiKey,
            connectionId: fbCreds.connectionId,
            ccFilterNaming: !!settings.ccFilterNaming,
            rtkEnabled: !!settings.rtkEnabled,
            headroomEnabled: !!settings.headroomEnabled,
            headroomUrl: settings.headroomUrl || "http://localhost:8787",
            headroomCompressUserMessages: !!settings.headroomCompressUserMessages,
            cavemanEnabled: !!settings.cavemanEnabled,
            cavemanLevel: settings.cavemanLevel || "full",
            ponytailEnabled: !!settings.ponytailEnabled,
            ponytailLevel: settings.ponytailLevel || "full",
            pxpipeEnabled: !!settings.pxpipeEnabled,
            pxpipeMinChars: settings.pxpipeMinChars,
            pxpipeTimeoutMs: settings.pxpipeTimeoutMs,
            pxpipeTransform: await resolvePxpipeTransform(settings),
            onPxpipeEvent: appendPxpipeEvent,
            providerThinking: (settings.providerThinking || {})[fb.provider] || null,
            sourceFormatOverride: request?.url ? detectFormatByEndpoint(new URL(request.url).pathname, body) : null,
            settings,
          });
          if (fbResult.success) return fbResult.response;
          // If the fallback also failed, fall through to normal error handling
          log.warn("EMERGENCY", `fallback ${fb.provider}/${fb.model} also failed: ${fbResult.status}`);
        } else {
          log.warn("EMERGENCY", `no credentials for fallback ${fb.provider}, skipping`);
        }
      } catch (e) {
        log.warn("EMERGENCY", `fallback path threw: ${e.message}`);
      }
    }

    // Mark account unavailable (auto-calculates cooldown with exponential backoff, or precise resetsAtMs)
    const { shouldFallback } = await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model, result.resetsAtMs);

    if (shouldFallback) {
      log.warn("AUTH", `Account ${credentials.connectionName} unavailable (${result.status}), trying fallback`);
      if (conversationFingerprint && credentials.connectionId === stickyConnectionId) {
        clearStickyConnection(conversationFingerprint);
      }
      excludeConnectionIds.add(credentials.connectionId);
      lastError = result.error;
      lastStatus = result.status;
      continue;
    }

    return result.response;
  }
}
