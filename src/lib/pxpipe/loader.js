import fs from "fs";
import { pathToFileURL } from "url";
import { getInstallInfo, libraryEntry, applicabilityEntry, googleEntry, openaiEntry } from "./install.js";

// Tracks the last allowlist we pushed so we only re-import applicability.js
// when the configured set actually changes (a plain string compare).
let appliedModelBasesKey = null;

// Module cache: pxpipe is loaded once per process ("started") and dropped on
// "stop". In library mode start/stop govern the in-process module, not a daemon.
let cached = null; // { module, applicability, google, openai, version, loadedAt }
let loadPromise = null;

export function getLoadedInfo() {
  return cached ? { loaded: true, version: cached.version, loadedAt: cached.loadedAt } : { loaded: false };
}

export async function loadPxpipe() {
  if (cached) return cached;
  if (loadPromise) return loadPromise;
  loadPromise = doLoad().finally(() => { loadPromise = null; });
  return loadPromise;
}

async function importOptional(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return await import(/* webpackIgnore: true */ pathToFileURL(filePath).href);
  } catch {
    return null;
  }
}

async function doLoad() {
  const info = getInstallInfo();
  if (!info.installed) {
    const err = new Error("PXPIPE is not installed");
    err.code = "NOT_INSTALLED";
    throw err;
  }
  // Cache-bust per version so Repair/upgrade takes effect without a server restart.
  const url = `${pathToFileURL(libraryEntry()).href}?v=${encodeURIComponent(info.version || "0")}`;
  const mod = await import(/* webpackIgnore: true */ url);
  if (typeof mod.transformAnthropicMessages !== "function") {
    throw new Error("installed pxpipe package does not export transformAnthropicMessages");
  }
  // Load applicability/google/openai without cache-bust so they share the
  // single applicability module instance whose runtime allowlist they read.
  const [applicability, google, openai] = await Promise.all([
    importOptional(applicabilityEntry()),
    importOptional(googleEntry()),
    importOptional(openaiEntry()),
  ]);
  cached = { module: mod, applicability, google, openai, version: info.version, loadedAt: Date.now() };
  return cached;
}

export function unloadPxpipe() {
  const wasLoaded = !!cached;
  cached = null;
  appliedModelBasesKey = null;
  return wasLoaded;
}

function classifyPxpipeReason(info) {
  if (info?.compressed) return "applied";
  const r = info?.reason ?? "";
  if (r.startsWith("unsupported_model")) return "unsupported_model";
  if (r.startsWith("parse_error")) return "parse_error";
  if (r.startsWith("compress=false") || r.startsWith("compression_disabled")) return "compress_disabled";
  if (r.startsWith("below_min_chars")) return "below_min_chars";
  if (r.startsWith("below_min_tokens")) return "below_min_tokens";
  if (r.startsWith("not_profitable")) return "not_profitable";
  if (r.includes("image") && (r.includes("limit") || r.includes("cap"))) return "image_limit";
  return r || "passthrough";
}

function normalizeTransformResult(original, result) {
  const info = result?.info || {};
  return {
    body: result?.body instanceof Uint8Array ? result.body : original,
    applied: !!info.compressed,
    reason: classifyPxpipeReason(info),
    detail: info.reason,
    info,
    cache: { ownsCacheControl: false, markerCount: 0 },
  };
}

// Transform function for the request pipeline; null when unavailable (fail-open).
// autoLoad controls whether a cold cache triggers a load (first request warms it).
export async function getTransform({ autoLoad = true } = {}) {
  try {
    if (!cached && !autoLoad) return null;
    const { module: mod, applicability, google, openai } = await loadPxpipe();
    return async ({ body, model, format, options } = {}) => {
      if (!format || format === "claude") {
        return mod.transformAnthropicMessages({ body, model, options });
      }
      if (format === "gemini" || format === "gemini-cli" || format === "antigravity") {
        if (typeof google?.transformGoogleGenerateContent !== "function") {
          return { body, applied: false, reason: "unsupported_format", detail: format, info: { compressed: false } };
        }
        if (typeof applicability?.isPxpipeSupportedModel === "function" && !applicability.isPxpipeSupportedModel(model)) {
          return { body, applied: false, reason: "unsupported_model", detail: model ?? undefined, info: { compressed: false } };
        }
        const res = await google.transformGoogleGenerateContent(body, model, options);
        return normalizeTransformResult(body, res);
      }
      if (format === "openai" || format === "openai-responses" || format === "openai-response") {
        const fn = format === "openai" ? openai?.transformOpenAIChatCompletions : openai?.transformOpenAIResponses;
        if (typeof fn !== "function") {
          return { body, applied: false, reason: "unsupported_format", detail: format, info: { compressed: false } };
        }
        if (typeof applicability?.isPxpipeSupportedGptModel === "function" && !applicability.isPxpipeSupportedGptModel(model)) {
          return { body, applied: false, reason: "unsupported_model", detail: model ?? undefined, info: { compressed: false } };
        }
        const res = await fn(body, { ...options, model: model ?? undefined });
        return normalizeTransformResult(body, res);
      }
      return { body, applied: false, reason: "unsupported_format", detail: format, info: { compressed: false } };
    };
  } catch {
    return null;
  }
}

/**
 * Set which model families PXPIPE may transform.
 *
 * CRITICAL: pxpipe-proxy defaults to imaging ONLY `claude-fable-5`. Every other
 * model (claude-opus-4-8, claude-sonnet-4-6, …) returns `unsupported_model` and
 * is left untouched. Without this call the feature is inert for real traffic —
 * neither upstream's port nor the package configures it. We push the operator's
 * configured list (vision-capable Claude-family bases) so enabling PXPIPE
 * actually compresses the models the user routes to.
 *
 * Imaging only works for vision-capable models — a model that can't read images
 * would get unreadable context — so the list is an explicit allowlist, never
 * "all models".
 *
 * @param {string[]} bases - model-name bases, e.g. ["claude-opus-4","claude-sonnet-4"]
 */
export async function configureModelBases(bases) {
  const list = Array.isArray(bases) ? bases.map((s) => String(s).trim()).filter(Boolean) : [];
  const key = list.slice().sort().join(",");
  if (key === appliedModelBasesKey) return; // no change → skip the re-import
  try {
    const info = getInstallInfo();
    if (!info.installed) return;
    // No cache-bust query: match library.js's own internal import so we mutate
    // the same module instance whose state the transform reads.
    const mod = await import(/* webpackIgnore: true */ pathToFileURL(applicabilityEntry()).href);
    if (typeof mod.setAllowedModelBases === "function") {
      mod.setAllowedModelBases(list.length ? list : null);
      appliedModelBasesKey = key;
    }
  } catch {
    /* fail-open: an unconfigurable allowlist just means pxpipe stays conservative */
  }
}

// Health self-test: run a tiny synthetic Claude request through the transformer.
// A healthy module parses it and answers with a machine-readable reason.
export async function selfTest() {
  const startedAt = Date.now();
  const { module: mod } = await loadPxpipe();
  const body = new TextEncoder().encode(JSON.stringify({
    model: "claude-fable-5",
    max_tokens: 16,
    messages: [{ role: "user", content: "ping" }],
  }));
  const result = await mod.transformAnthropicMessages({ body, model: "claude-fable-5" });
  if (!result || typeof result.applied !== "boolean" || !(result.body instanceof Uint8Array)) {
    throw new Error("transform returned an unexpected shape");
  }
  return { ok: true, reason: result.reason, durationMs: Date.now() - startedAt };
}
