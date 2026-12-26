// PXPIPE: render bulky Claude-format context as dense PNGs via pxpipe-proxy's
// library API (transformAnthropicMessages). Fail-open like every token saver:
// any error/timeout returns { body: null, summary } and leaves the request untouched.
import { FORMATS } from "../translator/formats.js";

export const DEFAULT_TIMEOUT_MS = 15_000;
export const MAX_DYNAMIC_TIMEOUT_MS = 60_000;
export const TIMEOUT_SCALE_START_CHARS = 500_000;
export const TIMEOUT_EXTRA_MS_PER_1M_CHARS = 15_000;
const DEFAULT_MIN_CHARS = 25000;
// pxpipe's own profitability gate assumes ~4 chars/token; reuse it for the
// estimated before/after numbers surfaced in stats (marked "estimated" in UI).
const EST_CHARS_PER_TOKEN = 4;
// Flat per-image token estimate used by estimatePromptTokens so large base64
// screenshots and compressible tool results do not falsely trip the high-water
// safety valve.
const EST_TOKENS_PER_IMAGE = 1500;
// Matches pxpipe-proxy's compressGoogleToolResults thresholds so
// estimatePromptTokens reflects post-compression token cost for tool outputs
// that pxpipe will image in-place without requiring collapseHistory.
const TOOL_RESULT_MIN_CHARS = 4500;
const TOOL_RESULT_CHARS_PER_IMAGE = 28_080;
const TOOL_RESULT_MAX_IMAGES = 10;
const TOOL_RESULT_MAX_COMPRESSIBLE_CHARS = TOOL_RESULT_CHARS_PER_IMAGE * TOOL_RESULT_MAX_IMAGES;
const TOOL_RESULT_POINTER_TOKENS = 100;
// Approximate ratio of extracted fact-sheet text retained alongside imaged
// tool results in pxpipe-proxy's compressGoogleToolResults.
const TOOL_RESULT_FACT_SHEET_RATIO = 0.06;
const TOOL_RESULT_TEXT_KEYS = ["content", "output", "result", "error"];
const EXACT_TEXT_TOOL_NAMES = new Set([
  "read",
  "read_file",
  "view_file",
  "file_read",
  "get_file_contents",
]);
// High-water safety valve (estimated post-compression prompt tokens) for
// implicit-prefix-cache formats (Gemini/Antigravity, 1M context window). Below
// this threshold, collapseHistory defaults to false so prefix caches stay warm;
// once a session nears the 1M window (~30% headroom at 700k), allow coarse
// history collapse to prevent 400 context-window errors (unless
// collapseHistory: false was explicitly forced by the caller). Set
// KROUTER_PXPIPE_COLLAPSE_HIGH_WATER_TOKENS=0 (or pass
// collapseHighWaterTokens: 0) to disable auto-collapse.
export const DEFAULT_COLLAPSE_HIGH_WATER_TOKENS = 700_000;

function isExactTextToolName(name) {
  if (typeof name !== "string" || !name) return false;
  const bare = name.includes(":") ? name.slice(name.lastIndexOf(":") + 1) : name;
  return EXACT_TEXT_TOOL_NAMES.has(bare.toLowerCase());
}

function serializeBody(body) {
  try {
    return JSON.stringify(body) || "";
  } catch {
    return "";
  }
}

function bodyChars(body) {
  return serializeBody(body).length;
}

function estTokens(chars) {
  return Math.round(chars / EST_CHARS_PER_TOKEN);
}

// Resolve transform timeout budget (ms).
// Precedence:
// 1. Explicit caller timeoutMs when positive AND either timeoutMsExplicit is
//    true or timeoutMs !== DEFAULT_TIMEOUT_MS. (0 / null / undefined = auto.)
// 2. KROUTER_PXPIPE_TIMEOUT_MS env override when set to a positive number.
// 3. Dynamic scaling from DEFAULT_TIMEOUT_MS (15s) up to MAX_DYNAMIC_TIMEOUT_MS
//    (60s) for large payloads (>500k chars) to prevent fail-open double cache
//    busts on 1M-4M-char requests. Note: callers that forward the default
//    settingsRepo value (15000) without timeoutMsExplicit still get dynamic
//    scaling on large payloads; pass timeoutMsExplicit: true or set
//    KROUTER_PXPIPE_TIMEOUT_MS=15000 to enforce a hard 15s cap.
export function resolveTimeoutMs(originalChars, optTimeoutMs, timeoutMsExplicit = false) {
  const opt = optTimeoutMs !== undefined && optTimeoutMs !== null ? Number(optTimeoutMs) : NaN;
  if (Number.isFinite(opt) && opt > 0 && (timeoutMsExplicit || opt !== DEFAULT_TIMEOUT_MS)) {
    return opt;
  }
  const envRaw = process.env.KROUTER_PXPIPE_TIMEOUT_MS;
  if (envRaw !== undefined && envRaw !== "") {
    const envVal = Number(envRaw);
    if (Number.isFinite(envVal) && envVal > 0) return envVal;
  }
  const chars = Math.max(0, Number(originalChars) || 0);
  if (chars <= TIMEOUT_SCALE_START_CHARS) return DEFAULT_TIMEOUT_MS;
  const extraMs = Math.round(
    ((chars - TIMEOUT_SCALE_START_CHARS) / 1_000_000) * TIMEOUT_EXTRA_MS_PER_1M_CHARS
  );
  return Math.min(MAX_DYNAMIC_TIMEOUT_MS, DEFAULT_TIMEOUT_MS + extraMs);
}

// Estimate post-compression prompt tokens while discounting raw base64 image
// payloads, opaque Gemini thoughtSignature replay tokens, and large tool-result
// payloads that pxpipe will image in-place, so 75k-150k billed prompts do not
// prematurely trip the high-water collapse safety valve.
export function estimatePromptTokens(body) {
  if (!body || typeof body !== "object") return 0;
  let textChars = 0;
  let imageCount = 0;
  let extraTokens = 0;
  const seen = new WeakSet();
  const stack = [body];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node == null) continue;
    if (typeof node === "string") {
      if (node.startsWith("data:") && node.includes(";base64,")) {
        imageCount++;
      } else {
        textChars += node.length;
      }
      continue;
    }
    if (typeof node !== "object") {
      textChars += String(node).length;
      continue;
    }
    if (seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) stack.push(node[i]);
      continue;
    }
    // Gemini inlineData / inline_data: only apply the flat image token discount
    // for image/* (or unspecified mimeType); do not flat-discount PDFs/audio/video.
    const inline = node.inlineData || node.inline_data;
    const inlineMime = inline && typeof inline === "object" ? (inline.mimeType ?? inline.mime_type) : undefined;
    if (
      inline &&
      typeof inline === "object" &&
      typeof inline.data === "string" &&
      (!inlineMime || (typeof inlineMime === "string" && inlineMime.startsWith("image/")))
    ) {
      imageCount++;
      for (const [k, v] of Object.entries(node)) {
        if (k === "inlineData" || k === "inline_data") continue;
        if ((k === "thoughtSignature" || k === "thought_signature") && typeof v === "string") continue;
        textChars += k.length;
        stack.push(v);
      }
      continue;
    }
    if ((node.type === "image" || node.type === "document") && node.source && typeof node.source.data === "string") {
      imageCount++;
      continue;
    }
    // Gemini functionResponse payloads that compressGoogleToolResults will image
    // in-place (non-exact-text tools, first qualifying key >=4500 chars and
    // <=10 image pages, no parts yet). Matches pxpipe-proxy/dist/core/google.js:
    // if the first key >=4500 chars exceeds max, do NOT fall through to later keys.
    const fr = node.functionResponse;
    if (fr && typeof fr === "object" && !Array.isArray(fr)) {
      const resp = fr.response;
      const hasParts = Array.isArray(fr.parts) && fr.parts.length > 0;
      let compressibleKey;
      if (
        !hasParts &&
        !isExactTextToolName(fr.name) &&
        resp &&
        typeof resp === "object" &&
        !Array.isArray(resp)
      ) {
        const firstKey = TOOL_RESULT_TEXT_KEYS.find(
          (k) => typeof resp[k] === "string" && resp[k].length >= TOOL_RESULT_MIN_CHARS
        );
        if (firstKey && resp[firstKey].length <= TOOL_RESULT_MAX_COMPRESSIBLE_CHARS) {
          compressibleKey = firstKey;
        }
      }
      if (compressibleKey) {
        const len = resp[compressibleKey].length;
        imageCount += Math.ceil(len / TOOL_RESULT_CHARS_PER_IMAGE);
        extraTokens +=
          TOOL_RESULT_POINTER_TOKENS +
          Math.ceil((len * TOOL_RESULT_FACT_SHEET_RATIO) / EST_CHARS_PER_TOKEN);
        for (const [k, v] of Object.entries(resp)) {
          if (k === compressibleKey) continue;
          textChars += k.length + 3;
          stack.push(v);
        }
        for (const [k, v] of Object.entries(fr)) {
          if (k === "response") continue;
          textChars += k.length + 3;
          stack.push(v);
        }
        for (const [k, v] of Object.entries(node)) {
          if (k === "functionResponse") continue;
          if ((k === "thoughtSignature" || k === "thought_signature") && typeof v === "string") continue;
          textChars += k.length + 3;
          stack.push(v);
        }
        continue;
      }
    }
    for (const [k, v] of Object.entries(node)) {
      if ((k === "thoughtSignature" || k === "thought_signature") && typeof v === "string") continue;
      textChars += k.length + 3;
      stack.push(v);
    }
  }
  return Math.round(textChars / EST_CHARS_PER_TOKEN) + imageCount * EST_TOKENS_PER_IMAGE + extraTokens;
}

function resolveCollapseHighWaterTokens(optValue) {
  if (optValue !== undefined && optValue !== null) {
    const n = Number(optValue);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  const envRaw = process.env.KROUTER_PXPIPE_COLLAPSE_HIGH_WATER_TOKENS;
  if (envRaw !== undefined && envRaw !== "") {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return DEFAULT_COLLAPSE_HIGH_WATER_TOKENS;
}

function skipped(reason, extra = {}) {
  return { body: null, summary: { applied: false, reason, ...extra } };
}

const SUPPORTED_PXPIPE_FORMATS = new Set([
  FORMATS.CLAUDE,
  FORMATS.GEMINI,
  FORMATS.GEMINI_CLI,
  FORMATS.ANTIGRAVITY,
  FORMATS.OPENAI,
  FORMATS.OPENAI_RESPONSES,
  FORMATS.OPENAI_RESPONSE,
]);

// Formats whose upstream relies on implicit prefix caching without explicit
// cache_control breakpoints (pxpipe's ownsCacheControl === false). History
// collapse mutates contents[0] every ~4 turns (8 history units) when sealing a
// new epoch PNG, invalidating the entire implicit prompt cache back to 0 cached
// tokens on every seal. Static system+tools PNG compression and in-place large
// tool-result PNG compression remain byte-stable across turns, so disable
// history collapse by default on these formats unless explicitly requested.
const IMPLICIT_PREFIX_CACHE_FORMATS = new Set([
  FORMATS.GEMINI,
  FORMATS.GEMINI_CLI,
  FORMATS.ANTIGRAVITY,
]);

// Transform a supported request body through pxpipe (Claude, Gemini/Antigravity,
// OpenAI Chat/Responses). Returns { body: <new body object> | null, summary }.
// opts.transform is injected by the host (src side) so open-sse stays free of
// filesystem/install concerns and remains usable standalone.
export async function compressWithPxpipe(body, { enabled, format, model, minChars, timeoutMs, timeoutMsExplicit, transform, collapseHistory, collapseHighWaterTokens } = {}) {
  if (!enabled) return skipped("disabled");
  if (typeof transform !== "function") return skipped("not_installed");
  if (!body) return skipped("missing_body");
  if (!SUPPORTED_PXPIPE_FORMATS.has(format)) return skipped("unsupported_format", { detail: format });

  const startedAt = Date.now();
  const rawJson = serializeBody(body);
  const originalChars = rawJson.length;
  const threshold = Number(minChars) > 0 ? Number(minChars) : DEFAULT_MIN_CHARS;
  if (originalChars < threshold) {
    return skipped("below_threshold", { originalChars, threshold });
  }

  try {
    const encoded = new TextEncoder().encode(rawJson);
    const budget = resolveTimeoutMs(originalChars, timeoutMs, timeoutMsExplicit === true);
    let effectiveCollapseHistory;
    let collapseHighWaterTriggered = false;
    if (typeof collapseHistory === "boolean") {
      effectiveCollapseHistory = collapseHistory;
    } else if (!IMPLICIT_PREFIX_CACHE_FORMATS.has(format)) {
      effectiveCollapseHistory = true;
    } else {
      const highWater = resolveCollapseHighWaterTokens(collapseHighWaterTokens);
      const promptTokensEst = estimatePromptTokens(body);
      collapseHighWaterTriggered = highWater > 0 && promptTokensEst >= highWater;
      effectiveCollapseHistory = collapseHighWaterTriggered;
    }
    const transformOptions =
      typeof collapseHistory !== "boolean" && !IMPLICIT_PREFIX_CACHE_FORMATS.has(format)
        ? { minCompressChars: threshold }
        : { minCompressChars: threshold, collapseHistory: effectiveCollapseHistory };
    // Transform is local CPU work and can't be aborted; race a timer and discard
    // the result if it loses (input body is never mutated). Attach a no-op catch
    // on timeout so post-timeout rejections cannot trigger unhandledRejection,
    // while pre-timeout errors still propagate to our catch block.
    let timer;
    const transformP = Promise.resolve().then(() =>
      transform({
        body: encoded,
        model,
        format,
        options: transformOptions,
      })
    );
    const result = await Promise.race([
      transformP,
      new Promise((resolve) => {
        timer = setTimeout(() => {
          transformP.catch(() => {});
          resolve(null);
        }, budget);
      }),
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
    if (!result) return skipped("timeout", { originalChars, timeoutMs: budget, durationMs: Date.now() - startedAt });
    if (!result.applied) {
      return skipped(result.reason || "passthrough", {
        detail: result.detail,
        originalChars,
        durationMs: Date.now() - startedAt,
      });
    }

    const newBody = JSON.parse(new TextDecoder().decode(result.body));
    const compressedBodyChars = bodyChars(newBody);
    const info = result.info || {};
    const imagedChars = info.compressedChars || 0;
    // The transformed body is BIGGER in bytes (base64 PNGs) but cheaper in tokens:
    // images bill by pixels/tiles, not encoded length. Prefer the package's exact
    // model-aware imageTokens when present, else fall back to Anthropic pixels/750.
    const imageTokensEst = info.imageTokens
      || (info.imagePixels ? Math.round(info.imagePixels / 750) : (info.imageCount || 0) * 4761);
    const untouchedChars = Math.max(0, originalChars - imagedChars);
    const baselineImaged = info.baselineImagedTokens || estTokens(imagedChars);
    const nativeInjected = info.nativeInjectedTokens || 0;
    const summary = {
      applied: true,
      reason: "applied",
      originalChars,
      compressedBodyChars,
      imagedChars,
      imageCount: info.imageCount || 0,
      imageBytes: info.imageBytes || 0,
      tokensBeforeEst: info.baselineTokens || (estTokens(untouchedChars) + baselineImaged),
      tokensAfterEst: estTokens(untouchedChars) + imageTokensEst + nativeInjected,
      durationMs: Date.now() - startedAt,
      cacheOwnsControl: result.cache?.ownsCacheControl === true,
      collapseHistory: effectiveCollapseHistory,
      collapseHighWaterTriggered,
    };
    summary.tokensSavedEst = Math.max(0, summary.tokensBeforeEst - summary.tokensAfterEst);
    summary.savedPct = summary.tokensBeforeEst > 0
      ? +((summary.tokensSavedEst / summary.tokensBeforeEst) * 100).toFixed(2)
      : 0;
    return { body: newBody, summary };
  } catch (e) {
    return skipped("transform_error", { detail: e?.message || String(e), originalChars, durationMs: Date.now() - startedAt });
  }
}

export function formatPxpipeLog(summary) {
  if (!summary) return null;
  if (!summary.applied) return null;
  return `imaged ${summary.imagedChars}ch → ${summary.imageCount} image(s) | est ${summary.tokensBeforeEst}→${summary.tokensAfterEst} tokens (-${summary.savedPct}%) | ${summary.durationMs}ms`;
}
