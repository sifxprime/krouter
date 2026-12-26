// PXPIPE: render bulky Claude-format context as dense PNGs via pxpipe-proxy's
// library API (transformAnthropicMessages). Fail-open like every token saver:
// any error/timeout returns { body: null, summary } and leaves the request untouched.
import { FORMATS } from "../translator/formats.js";

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MIN_CHARS = 25000;
// pxpipe's own profitability gate assumes ~4 chars/token; reuse it for the
// estimated before/after numbers surfaced in stats (marked "estimated" in UI).
const EST_CHARS_PER_TOKEN = 4;
// Flat per-image token estimate used by estimatePromptTokens so large base64
// screenshots do not falsely trip the text-context high-water safety valve.
const EST_TOKENS_PER_IMAGE = 1500;
// High-water safety valve (estimated prompt tokens) for implicit-prefix-cache
// formats (Gemini/Antigravity). Below this threshold, collapseHistory defaults
// to false so prefix caches stay warm; once a very long session (200+ turns)
// exceeds it, allow coarse history collapse to prevent unbounded context growth
// and 400 context-window errors (unless collapseHistory: false was explicitly
// forced by the caller). Set KROUTER_PXPIPE_COLLAPSE_HIGH_WATER_TOKENS=0 (or
// pass collapseHighWaterTokens: 0) to disable auto-collapse.
export const DEFAULT_COLLAPSE_HIGH_WATER_TOKENS = 320_000;

function bodyChars(body) {
  try {
    return JSON.stringify(body)?.length || 0;
  } catch {
    return 0;
  }
}

function estTokens(chars) {
  return Math.round(chars / EST_CHARS_PER_TOKEN);
}

// Estimate prompt tokens while discounting raw base64 media payloads (which
// bill by pixels/tiles, not base64 byte length) so screenshot-heavy short
// sessions do not prematurely trip the high-water collapse safety valve.
export function estimatePromptTokens(body) {
  if (!body || typeof body !== "object") return 0;
  let textChars = 0;
  let imageCount = 0;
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
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) stack.push(node[i]);
      continue;
    }
    // Gemini inlineData / inline_data or Anthropic image/document source with base64 data
    const inline = node.inlineData || node.inline_data;
    if (inline && typeof inline === "object" && typeof inline.data === "string") {
      imageCount++;
      for (const [k, v] of Object.entries(node)) {
        if (k === "inlineData" || k === "inline_data") continue;
        textChars += k.length;
        stack.push(v);
      }
      continue;
    }
    if ((node.type === "image" || node.type === "document") && node.source && typeof node.source.data === "string") {
      imageCount++;
      continue;
    }
    for (const [k, v] of Object.entries(node)) {
      textChars += k.length + 3;
      stack.push(v);
    }
  }
  return Math.round(textChars / EST_CHARS_PER_TOKEN) + imageCount * EST_TOKENS_PER_IMAGE;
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
export async function compressWithPxpipe(body, { enabled, format, model, minChars, timeoutMs, transform, collapseHistory, collapseHighWaterTokens } = {}) {
  if (!enabled) return skipped("disabled");
  if (typeof transform !== "function") return skipped("not_installed");
  if (!body) return skipped("missing_body");
  if (!SUPPORTED_PXPIPE_FORMATS.has(format)) return skipped("unsupported_format", { detail: format });

  const startedAt = Date.now();
  const originalChars = bodyChars(body);
  const threshold = Number(minChars) > 0 ? Number(minChars) : DEFAULT_MIN_CHARS;
  if (originalChars < threshold) {
    return skipped("below_threshold", { originalChars, threshold });
  }

  try {
    const encoded = new TextEncoder().encode(JSON.stringify(body));
    const budget = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;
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
    // the result if it loses (input body is never mutated).
    const result = await Promise.race([
      transform({
        body: encoded,
        model,
        format,
        options: transformOptions,
      }),
      new Promise((resolve) => setTimeout(() => resolve(null), budget)),
    ]);
    if (!result) return skipped("timeout", { originalChars, durationMs: Date.now() - startedAt });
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
