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

function toPositiveTokenCount(value) {
  if (value === undefined || value === null) return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function toNonNegativeTokenCount(value) {
  if (value === undefined || value === null) return 0;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function extractUsageFromResponse(responseBody) {
  if (!responseBody || typeof responseBody !== "object") return null;

  // Claude format
  // An OpenAI Responses body ({input_tokens, input_tokens_details:{cached_tokens}})
  // also lands here. Its prompt count is cache-INCLUSIVE and the cache figure rides
  // in input_tokens_details, so surface it as cached_tokens -- otherwise every
  // /v1/responses and codex request reports zero cache read.
  // Raw Anthropic bodies carry cache-EXCLUSIVE input_tokens alongside
  // cache_read_input_tokens / cache_creation_input_tokens, so canonicalize
  // prompt_tokens to total cache-inclusive input tokens.
  if (responseBody.usage?.input_tokens !== undefined) {
    const rawInput = toNonNegativeTokenCount(responseBody.usage.input_tokens);
    const cacheRead = toPositiveTokenCount(responseBody.usage.cache_read_input_tokens);
    const cacheCreation = toPositiveTokenCount(responseBody.usage.cache_creation_input_tokens);
    return {
      prompt_tokens: rawInput + (cacheRead || 0) + (cacheCreation || 0),
      completion_tokens: toNonNegativeTokenCount(responseBody.usage.output_tokens),
      cached_tokens:
        toPositiveTokenCount(responseBody.usage.cached_tokens) ??
        toPositiveTokenCount(responseBody.usage.input_tokens_details?.cached_tokens),
      cache_read_input_tokens: cacheRead,
      cache_creation_input_tokens: cacheCreation,
      reasoning_tokens:
        toPositiveTokenCount(responseBody.usage.reasoning_tokens) ??
        toPositiveTokenCount(responseBody.usage.output_tokens_details?.reasoning_tokens)
    };
  }

  // OpenAI format (also preserves Anthropic cache fields when OpenAI-shaped proxies emit them)
  if (responseBody.usage?.prompt_tokens !== undefined) {
    const result = {
      prompt_tokens: toNonNegativeTokenCount(responseBody.usage.prompt_tokens),
      completion_tokens: toNonNegativeTokenCount(responseBody.usage.completion_tokens),
      cached_tokens:
        toPositiveTokenCount(responseBody.usage.cached_tokens) ??
        toPositiveTokenCount(responseBody.usage.prompt_tokens_details?.cached_tokens) ??
        toPositiveTokenCount(responseBody.usage.prompt_cache_hit_tokens),
      reasoning_tokens:
        toPositiveTokenCount(responseBody.usage.reasoning_tokens) ??
        toPositiveTokenCount(responseBody.usage.completion_tokens_details?.reasoning_tokens)
    };
    const cacheRead = toPositiveTokenCount(responseBody.usage.cache_read_input_tokens);
    const cacheCreation =
      toPositiveTokenCount(responseBody.usage.cache_creation_input_tokens) ??
      toPositiveTokenCount(responseBody.usage.prompt_tokens_details?.cache_creation_tokens);
    if (cacheRead !== undefined) result.cache_read_input_tokens = cacheRead;
    if (cacheCreation !== undefined) result.cache_creation_input_tokens = cacheCreation;
    return result;
  }

  // Gemini format (top-level usageMetadata)
  // upstream 59d858b6 (supersedes our 0.5.51 second branch, now removed) —
  // Antigravity / Cloud Code Assist / gemini-cli wrap the payload in
  // { response: {...} }, so reading usageMetadata off the top level found nothing
  // and every one of those requests logged zero tokens. cachedContentTokenCount is
  // included so cached prompts are not billed as fresh.
  // Gemini candidatesTokenCount excludes thoughtsTokenCount, so sum them to match
  // canonical reasoning-inclusive completion_tokens (same as gemini-to-openai.js).
  const usageMetadata = responseBody.usageMetadata || responseBody.response?.usageMetadata;
  if (usageMetadata) {
    const candidates = toNonNegativeTokenCount(usageMetadata.candidatesTokenCount);
    const thoughts = toNonNegativeTokenCount(usageMetadata.thoughtsTokenCount);
    return {
      prompt_tokens: toNonNegativeTokenCount(usageMetadata.promptTokenCount),
      completion_tokens: candidates + thoughts,
      cached_tokens: toNonNegativeTokenCount(usageMetadata.cachedContentTokenCount),
      reasoning_tokens: thoughts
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

export function saveUsageStats({ provider, model, tokens, connectionId, apiKey, endpoint, tool = null, label = "USAGE" }) {
  if (!tokens || typeof tokens !== "object") return;

  const cachedTokens =
    toPositiveTokenCount(tokens.cached_tokens) ??
    toPositiveTokenCount(tokens.prompt_tokens_details?.cached_tokens) ??
    toPositiveTokenCount(tokens.input_tokens_details?.cached_tokens) ??
    toPositiveTokenCount(tokens.prompt_cache_hit_tokens);
  const cacheReadInputTokens = toPositiveTokenCount(tokens.cache_read_input_tokens);
  const cacheCreationInputTokens =
    toPositiveTokenCount(tokens.cache_creation_input_tokens) ??
    toPositiveTokenCount(tokens.prompt_tokens_details?.cache_creation_tokens);
  const reasoningTokens =
    toPositiveTokenCount(tokens.reasoning_tokens) ??
    toPositiveTokenCount(tokens.completion_tokens_details?.reasoning_tokens) ??
    toPositiveTokenCount(tokens.output_tokens_details?.reasoning_tokens);

  // Compute promptTokens and completionTokens once with consistent precedence:
  // prompt_tokens/completion_tokens win over raw input_tokens/output_tokens
  // (e.g. claude-to-openai emits both cache-inclusive prompt_tokens and
  // cache-exclusive input_tokens). When only raw Anthropic input_tokens is
  // provided alongside Anthropic cache fields, canonicalize to cache-inclusive.
  const hasPromptTokens = tokens.prompt_tokens !== undefined && tokens.prompt_tokens !== null;
  const promptTokens = hasPromptTokens
    ? toNonNegativeTokenCount(tokens.prompt_tokens)
    : toNonNegativeTokenCount(tokens.input_tokens) + (cacheReadInputTokens || 0) + (cacheCreationInputTokens || 0);

  const hasCompletionTokens = tokens.completion_tokens !== undefined && tokens.completion_tokens !== null;
  const completionTokens = hasCompletionTokens
    ? toNonNegativeTokenCount(tokens.completion_tokens)
    : toNonNegativeTokenCount(tokens.output_tokens);

  if (promptTokens === 0 && completionTokens === 0 && !cachedTokens && !cacheReadInputTokens && !cacheCreationInputTokens && !reasoningTokens) return;

  const time = new Date().toLocaleTimeString("en-US", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const accountSuffix = connectionId ? ` | account=${connectionId.slice(0, 8)}...` : "";
  console.log(`${COLORS.green}[${time}] 📊 [${label}] ${provider.toUpperCase()} | in=${promptTokens} | out=${completionTokens}${accountSuffix}${COLORS.reset}`);

  // Normalize to canonical OpenAI token shape for storage:
  // - prompt_tokens is total cache-inclusive input tokens
  // - completion_tokens is total reasoning-inclusive output tokens
  // Keep cached_tokens (OpenAI/Gemini/Ollama/Responses) and cache_read_input_tokens (Claude)
  // distinct so callers never duplicate one into the other; calculateCost reads
  // `cached_tokens || cache_read_input_tokens` so both are honored without double-counting.
  const normalized = {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens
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
