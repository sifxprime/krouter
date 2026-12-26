import { saveRequestUsage, appendRequestLog, saveRequestDetail } from "@/lib/usageDb.js";
import { COLORS } from "../../utils/stream.js";

const OPTIONAL_PARAMS = [
  "temperature", "top_p", "top_k",
  "max_tokens", "max_completion_tokens",
  "thinking", "reasoning", "enable_thinking",
  "presence_penalty", "frequency_penalty",
  "seed", "stop", "tools", "tool_choice",
  "response_format", "prediction", "store", "metadata",
  "n", "logprobs", "top_logprobs", "logit_bias",
  "user", "parallel_tool_calls"
];

export function extractRequestConfig(body, stream) {
  const config = { messages: body.messages || [], model: body.model, stream };
  for (const param of OPTIONAL_PARAMS) {
    if (body[param] !== undefined) config[param] = body[param];
  }
  return config;
}

export function extractUsageFromResponse(responseBody) {
  if (!responseBody || typeof responseBody !== "object") return null;

  // Claude format
  // An OpenAI Responses body ({input_tokens, input_tokens_details:{cached_tokens}})
  // also lands here. Its prompt count is cache-INCLUSIVE and the cache figure rides
  // in input_tokens_details, so surface it as cached_tokens -- otherwise every
  // /v1/responses and codex request reports zero cache read.
  if (responseBody.usage?.input_tokens !== undefined) {
    return {
      prompt_tokens: responseBody.usage.input_tokens || 0,
      completion_tokens: responseBody.usage.output_tokens || 0,
      cached_tokens: responseBody.usage.cached_tokens ?? responseBody.usage.input_tokens_details?.cached_tokens,
      cache_read_input_tokens: responseBody.usage.cache_read_input_tokens,
      cache_creation_input_tokens: responseBody.usage.cache_creation_input_tokens,
      reasoning_tokens: responseBody.usage.reasoning_tokens ?? responseBody.usage.output_tokens_details?.reasoning_tokens
    };
  }

  // OpenAI format
  if (responseBody.usage?.prompt_tokens !== undefined) {
    return {
      prompt_tokens: responseBody.usage.prompt_tokens || 0,
      completion_tokens: responseBody.usage.completion_tokens || 0,
      cached_tokens: responseBody.usage.cached_tokens ?? responseBody.usage.prompt_tokens_details?.cached_tokens ?? responseBody.usage.prompt_cache_hit_tokens,
      reasoning_tokens: responseBody.usage.reasoning_tokens ?? responseBody.usage.completion_tokens_details?.reasoning_tokens
    };
  }

  // Gemini format (top-level usageMetadata)
  // upstream 59d858b6 (supersedes our 0.5.51 second branch, now removed) —
  // Antigravity / Cloud Code Assist / gemini-cli wrap the payload in
  // { response: {...} }, so reading usageMetadata off the top level found nothing
  // and every one of those requests logged zero tokens. cachedContentTokenCount is
  // included so cached prompts are not billed as fresh.
  const usageMetadata = responseBody.usageMetadata || responseBody.response?.usageMetadata;
  if (usageMetadata) {
    return {
      prompt_tokens: usageMetadata.promptTokenCount || 0,
      completion_tokens: usageMetadata.candidatesTokenCount || 0,
      cached_tokens: usageMetadata.cachedContentTokenCount || 0,
      reasoning_tokens: usageMetadata.thoughtsTokenCount || 0
    };
  }

  // 0.5.166 — Ollama non-streaming (stream:false /api/chat) puts the counts at the
  // top level, not under `usage`. With no branch here those requests recorded no
  // usage row at all. prompt_eval_cached_count is a cache-read subset of
  // prompt_eval_count (cache-INCLUSIVE) (upstream 46627249).
  if (responseBody.done === true &&
      (responseBody.prompt_eval_count !== undefined || responseBody.eval_count !== undefined)) {
    const prompt = responseBody.prompt_eval_count || 0;
    const completion = responseBody.eval_count || 0;
    return {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
      cached_tokens: responseBody.prompt_eval_cached_count || 0
    };
  }

  return null;
}

export function buildRequestDetail(base, overrides = {}) {
  return {
    provider: base.provider || "unknown",
    model: base.model || "unknown",
    connectionId: base.connectionId || undefined,
    timestamp: new Date().toISOString(),
    latency: base.latency || { ttft: 0, total: 0 },
    tokens: base.tokens || { prompt_tokens: 0, completion_tokens: 0 },
    request: base.request,
    providerRequest: base.providerRequest || null,
    providerResponse: base.providerResponse || null,
    response: base.response || {},
    pxpipe: base.pxpipe || undefined,
    status: base.status || "success",
    // Set when the provider returned 200 with no usable output — see
    // utils/emptyCompletion.js. Without these the dashboard shows an ordinary
    // success next to a blank reply and the cause is invisible.
    warning: base.warning || undefined,
    warningDetail: base.warningDetail || undefined,
    ...overrides
  };
}

function toPositiveTokenCount(value) {
  if (value === undefined || value === null) return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function saveUsageStats({ provider, model, tokens, connectionId, apiKey, endpoint, tool = null, label = "USAGE" }) {
  if (!tokens || typeof tokens !== "object") return;

  const inTokens = tokens.input_tokens ?? tokens.prompt_tokens ?? 0;
  const outTokens = tokens.output_tokens ?? tokens.completion_tokens ?? 0;

  const cachedTokens =
    toPositiveTokenCount(tokens.cached_tokens) ??
    toPositiveTokenCount(tokens.prompt_tokens_details?.cached_tokens) ??
    toPositiveTokenCount(tokens.input_tokens_details?.cached_tokens) ??
    toPositiveTokenCount(tokens.prompt_cache_hit_tokens);
  const cacheReadInputTokens = toPositiveTokenCount(tokens.cache_read_input_tokens);
  const cacheCreationInputTokens = toPositiveTokenCount(tokens.cache_creation_input_tokens);
  const reasoningTokens =
    toPositiveTokenCount(tokens.reasoning_tokens) ??
    toPositiveTokenCount(tokens.completion_tokens_details?.reasoning_tokens) ??
    toPositiveTokenCount(tokens.output_tokens_details?.reasoning_tokens);

  if (inTokens === 0 && outTokens === 0 && !cachedTokens && !cacheReadInputTokens && !cacheCreationInputTokens && !reasoningTokens) return;

  const time = new Date().toLocaleTimeString("en-US", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const accountSuffix = connectionId ? ` | account=${connectionId.slice(0, 8)}...` : "";
  console.log(`${COLORS.green}[${time}] 📊 [${label}] ${provider.toUpperCase()} | in=${inTokens} | out=${outTokens}${accountSuffix}${COLORS.reset}`);

  // Normalize to OpenAI token shape for storage while preserving cache & reasoning metrics.
  // Keep cached_tokens (OpenAI/Gemini/Ollama/Responses) and cache_read_input_tokens (Claude)
  // distinct so callers never duplicate one into the other; calculateCost reads
  // `cached_tokens || cache_read_input_tokens` so both are honored without double-counting.
  const normalized = {
    prompt_tokens: tokens.prompt_tokens ?? tokens.input_tokens ?? 0,
    completion_tokens: tokens.completion_tokens ?? tokens.output_tokens ?? 0
  };
  if (cachedTokens !== undefined) normalized.cached_tokens = cachedTokens;
  if (cacheReadInputTokens !== undefined) normalized.cache_read_input_tokens = cacheReadInputTokens;
  if (cacheCreationInputTokens !== undefined) normalized.cache_creation_input_tokens = cacheCreationInputTokens;
  if (reasoningTokens !== undefined) normalized.reasoning_tokens = reasoningTokens;

  return saveRequestUsage({
    provider: provider || "unknown",
    model: model || "unknown",
    tokens: normalized,
    timestamp: new Date().toISOString(),
    connectionId: connectionId || undefined,
    apiKey: apiKey || undefined,
    endpoint: endpoint || null,
    // Which IDE this turn was captured from, when it was captured at all.
    // `provider` says who served it; this says who asked.
    tool: tool || null
  }).catch(() => {});
}
