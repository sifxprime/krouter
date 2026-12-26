/**
 * Cache & reasoning token metrics must survive saveUsageStats -> saveRequestUsage
 * into usageHistory and cost rollups in usageDaily.
 *
 * Previously saveUsageStats stripped every field except prompt_tokens and
 * completion_tokens, so usageHistory recorded zero cache/reasoning tokens and
 * calculateCost billed cached reads at full input price while ignoring cache
 * creation and reasoning tokens.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { calculateCostFromTokens, MODEL_PRICING } from "@/shared/constants/pricing.js";
import { extractUsage } from "../../open-sse/utils/usageTracking.js";
import { claudeToOpenAIResponse } from "../../open-sse/translator/response/claude-to-openai.js";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;
let saveUsageStats;
let extractUsageFromResponse;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "krouter-usage-cache-metrics-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  const rd = await import("../../open-sse/handlers/chatCore/requestDetail.js");
  saveUsageStats = rd.saveUsageStats;
  extractUsageFromResponse = rd.extractUsageFromResponse;
});

afterAll(() => {
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("saveUsageStats preserves cache & reasoning token metrics", () => {
  it("persists OpenAI cached_tokens and reasoning_tokens without double-billing reasoning_tokens", async () => {
    const model = "gpt-4o";
    const tokens = {
      prompt_tokens: 1_000_000,
      completion_tokens: 200_000,
      cached_tokens: 800_000,
      reasoning_tokens: 50_000,
    };

    await saveUsageStats({
      provider: "openai",
      model,
      tokens,
      connectionId: "conn-oai",
      endpoint: "/v1/chat/completions",
    });

    const rows = await db.getUsageHistory({ provider: "openai", model });
    expect(rows).toHaveLength(1);
    expect(rows[0].tokens).toEqual({
      prompt_tokens: 1_000_000,
      completion_tokens: 200_000,
      cached_tokens: 800_000,
      reasoning_tokens: 50_000,
    });

    const expectedCost = calculateCostFromTokens(tokens, MODEL_PRICING[model]);
    // completion_tokens (200k) includes reasoning_tokens (50k) -> 150k non-reasoning output + 50k reasoning
    // 200k * 2.50 + 800k * 1.25 + 150k * 10.00 + 50k * 15.00 = 0.50 + 1.00 + 1.50 + 0.75 = 3.75
    expect(rows[0].cost).toBeCloseTo(expectedCost, 6);
    expect(rows[0].cost).toBeCloseTo(3.75, 6);

    // usageDaily rollup (read via 7d period) carries the same non-double-billed cost
    const dailyStats = await db.getUsageStats("7d");
    expect(dailyStats.byProvider.openai.cost).toBeCloseTo(3.75, 6);
    expect(dailyStats.byProvider.openai.promptTokens).toBe(1_000_000);
    expect(dailyStats.byProvider.openai.completionTokens).toBe(200_000);
  });

  it("bills Codex / Responses API reasoning turns accurately without double-billing", async () => {
    const model = "gpt-5-codex";
    const rawUsage = {
      input_tokens: 1_000_000,
      output_tokens: 200_000,
      input_tokens_details: { cached_tokens: 800_000 },
      output_tokens_details: { reasoning_tokens: 120_000 },
    };

    await saveUsageStats({
      provider: "codex",
      model,
      tokens: rawUsage,
      endpoint: "/v1/responses",
    });

    const rows = await db.getUsageHistory({ provider: "codex", model });
    expect(rows).toHaveLength(1);
    expect(rows[0].tokens).toEqual({
      prompt_tokens: 1_000_000,
      completion_tokens: 200_000,
      cached_tokens: 800_000,
      reasoning_tokens: 120_000,
    });
    // gpt-5-codex: input 3.00, cached 1.50, output 12.00, reasoning 18.00
    // 200k * 3.00 + 800k * 1.50 + 80k * 12.00 + 120k * 18.00 = 0.60 + 1.20 + 0.96 + 2.16 = 4.92
    expect(rows[0].cost).toBeCloseTo(4.92, 6);
  });

  it("bills Gemini turns (candidatesTokenCount + thoughtsTokenCount + cachedContentTokenCount) accurately", async () => {
    const model = "gemini-2.5-pro";
    const usageMetadata = {
      promptTokenCount: 1_000_000,
      candidatesTokenCount: 100_000,
      cachedContentTokenCount: 600_000,
      thoughtsTokenCount: 50_000,
    };

    const nonStreamTokens = extractUsageFromResponse({ usageMetadata });
    expect(nonStreamTokens).toEqual({
      prompt_tokens: 1_000_000,
      completion_tokens: 150_000,
      cached_tokens: 600_000,
      reasoning_tokens: 50_000,
    });

    const streamTokens = extractUsage({ response: { usageMetadata } });
    expect(streamTokens.completion_tokens).toBe(150_000);
    expect(streamTokens.reasoning_tokens).toBe(50_000);

    await saveUsageStats({
      provider: "gemini",
      model,
      tokens: nonStreamTokens,
      endpoint: "/v1/chat/completions",
    });

    const rows = await db.getUsageHistory({ provider: "gemini", model });
    expect(rows).toHaveLength(1);
    expect(rows[0].tokens).toEqual({
      prompt_tokens: 1_000_000,
      completion_tokens: 150_000,
      cached_tokens: 600_000,
      reasoning_tokens: 50_000,
    });
    // gemini-2.5-pro: input 2.00, cached 0.25, output 12.00, reasoning 18.00
    // 400k * 2.00 + 600k * 0.25 + 100k * 12.00 + 50k * 18.00 = 0.80 + 0.15 + 1.20 + 0.90 = 3.05
    expect(rows[0].cost).toBeCloseTo(3.05, 6);
  });

  it("canonicalizes native Claude usage and bills exact Anthropic cost without under-billing", async () => {
    const model = "claude-sonnet-4-6";
    const rawAnthropic = {
      input_tokens: 500_000,
      output_tokens: 100_000,
      cache_read_input_tokens: 400_000,
      cache_creation_input_tokens: 200_000,
    };

    // 1. Direct raw Anthropic passed to saveUsageStats
    await saveUsageStats({
      provider: "claude",
      model,
      tokens: rawAnthropic,
      connectionId: "conn-claude",
      endpoint: "/v1/messages",
    });

    // 2. Non-streaming extractUsageFromResponse -> saveUsageStats
    const extractedNonStream = extractUsageFromResponse({ usage: rawAnthropic });
    expect(extractedNonStream.prompt_tokens).toBe(1_100_000);
    await saveUsageStats({
      provider: "claude-native-nonstream",
      model,
      tokens: extractedNonStream,
      endpoint: "/v1/messages",
    });

    // 3. Streaming extractUsage (message_delta) -> saveUsageStats
    const extractedStream = extractUsage({ type: "message_delta", usage: rawAnthropic });
    expect(extractedStream.prompt_tokens).toBe(1_100_000);
    await saveUsageStats({
      provider: "claude-native-stream",
      model,
      tokens: extractedStream,
      endpoint: "/v1/messages",
    });

    // claude-sonnet-4-6: input 3.00, cached 0.30, cache_creation 3.75, output 15.00
    // 500k * 3.00 + 400k * 0.30 + 200k * 3.75 + 100k * 15.00 = 1.50 + 0.12 + 0.75 + 1.50 = 3.87
    const expectedExactCost = 3.87;
    expect(calculateCostFromTokens(rawAnthropic, MODEL_PRICING[model])).toBeCloseTo(expectedExactCost, 6);

    for (const provider of ["claude", "claude-native-nonstream", "claude-native-stream"]) {
      const rows = await db.getUsageHistory({ provider, model });
      expect(rows).toHaveLength(1);
      expect(rows[0].tokens).toEqual({
        prompt_tokens: 1_100_000,
        completion_tokens: 100_000,
        cache_read_input_tokens: 400_000,
        cache_creation_input_tokens: 200_000,
      });
      expect(rows[0].tokens.cached_tokens).toBeUndefined();
      expect(rows[0].cost).toBeCloseTo(expectedExactCost, 6);
    }
  });

  it("bills translated claude-to-openai turns at exact Anthropic cost without 2.25x cache_creation double-billing", async () => {
    const model = "claude-sonnet-4-6";
    const state = { toolCalls: new Map() };
    claudeToOpenAIResponse({
      type: "message_start",
      message: {
        id: "msg_test_1",
        model,
        usage: {
          input_tokens: 500_000,
          cache_read_input_tokens: 400_000,
          cache_creation_input_tokens: 200_000,
        },
      },
    }, state);
    claudeToOpenAIResponse({
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 100_000 },
    }, state);

    await saveUsageStats({
      provider: "claude-translated",
      model,
      tokens: state.usage,
      endpoint: "/v1/chat/completions",
    });

    const rows = await db.getUsageHistory({ provider: "claude-translated", model });
    expect(rows).toHaveLength(1);
    expect(rows[0].tokens).toEqual({
      prompt_tokens: 1_100_000,
      completion_tokens: 100_000,
      cache_read_input_tokens: 400_000,
      cache_creation_input_tokens: 200_000,
    });
    // Exact same $3.87 as native Claude (NO cache_creation double-billing)
    expect(rows[0].cost).toBeCloseTo(3.87, 6);
  });

  it("uses consistent prompt_tokens/input_tokens precedence for skip guard, logging, and storage", async () => {
    await saveUsageStats({
      provider: "precedence-check",
      model: "gpt-4o",
      tokens: {
        prompt_tokens: 1000,
        input_tokens: 0,
        completion_tokens: 250,
        output_tokens: 0,
      },
    });

    const rows = await db.getUsageHistory({ provider: "precedence-check", model: "gpt-4o" });
    expect(rows).toHaveLength(1);
    expect(rows[0].tokens).toEqual({
      prompt_tokens: 1000,
      completion_tokens: 250,
    });
  });

  it("does not double-count cost when both cached_tokens and cache_read_input_tokens are present", async () => {
    const model = "gpt-5";
    const tokens = {
      prompt_tokens: 1_000_000,
      completion_tokens: 100_000,
      cached_tokens: 600_000,
      cache_read_input_tokens: 600_000,
    };

    await saveUsageStats({
      provider: "openrouter",
      model,
      tokens,
      endpoint: "/v1/chat/completions",
    });

    const rows = await db.getUsageHistory({ provider: "openrouter", model });
    expect(rows).toHaveLength(1);
    // 400k * 3.00 + 600k * 1.50 + 100k * 12.00 = 1.20 + 0.90 + 1.20 = 3.30
    expect(rows[0].cost).toBeCloseTo(3.30, 6);
  });

  it("preserves plain prompt_tokens / completion_tokens without adding zero cache fields", async () => {
    await saveUsageStats({
      provider: "groq",
      model: "plain-model",
      tokens: {
        prompt_tokens: 120,
        completion_tokens: 45,
        cached_tokens: 0,
        reasoning_tokens: 0,
      },
      endpoint: "/v1/chat/completions",
    });

    const rows = await db.getUsageHistory({ provider: "groq", model: "plain-model" });
    expect(rows).toHaveLength(1);
    expect(rows[0].tokens).toEqual({
      prompt_tokens: 120,
      completion_tokens: 45,
    });
  });

  it("skips all-zero usage objects", async () => {
    const before = (await db.getUsageHistory({ provider: "zero-check" })).length;
    await saveUsageStats({
      provider: "zero-check",
      model: "m",
      tokens: { prompt_tokens: 0, completion_tokens: 0 },
    });
    const after = (await db.getUsageHistory({ provider: "zero-check" })).length;
    expect(after).toBe(before);
  });
});

describe("extractUsageFromResponse reasoning & DeepSeek cache fields", () => {
  it("extracts output_tokens_details.reasoning_tokens from Responses API usage", () => {
    const u = extractUsageFromResponse({
      usage: {
        input_tokens: 1000,
        output_tokens: 200,
        input_tokens_details: { cached_tokens: 800 },
        output_tokens_details: { reasoning_tokens: 90 },
      },
    });
    expect(u.cached_tokens).toBe(800);
    expect(u.reasoning_tokens).toBe(90);
  });

  it("extracts DeepSeek prompt_cache_hit_tokens as cached_tokens", () => {
    const u = extractUsageFromResponse({
      usage: {
        prompt_tokens: 500,
        completion_tokens: 50,
        prompt_cache_hit_tokens: 350,
      },
    });
    expect(u.cached_tokens).toBe(350);
  });

  it("does not allow 0, NaN, or negative top-level values to shadow nested details", () => {
    const responsesUsage = extractUsageFromResponse({
      usage: {
        input_tokens: 1000,
        output_tokens: 200,
        cached_tokens: 0,
        reasoning_tokens: -5,
        input_tokens_details: { cached_tokens: 750 },
        output_tokens_details: { reasoning_tokens: 80 },
      },
    });
    expect(responsesUsage.cached_tokens).toBe(750);
    expect(responsesUsage.reasoning_tokens).toBe(80);

    const chatUsage = extractUsageFromResponse({
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 200,
        cached_tokens: Number.NaN,
        reasoning_tokens: 0,
        prompt_tokens_details: { cached_tokens: 600 },
        completion_tokens_details: { reasoning_tokens: 40 },
      },
    });
    expect(chatUsage.cached_tokens).toBe(600);
    expect(chatUsage.reasoning_tokens).toBe(40);
  });

  it("sanitizes NaN and negative token counts to 0 or undefined", () => {
    const u = extractUsageFromResponse({
      usage: {
        prompt_tokens: -10,
        completion_tokens: Number.NaN,
        cached_tokens: -5,
        reasoning_tokens: Number.NaN,
      },
    });
    expect(u).toEqual({
      prompt_tokens: 0,
      completion_tokens: 0,
      cached_tokens: undefined,
      reasoning_tokens: undefined,
    });
  });

  it("preserves Anthropic cache fields on OpenAI-shaped prompt_tokens responses", () => {
    const u = extractUsageFromResponse({
      usage: {
        prompt_tokens: 1_100_000,
        completion_tokens: 100_000,
        cache_read_input_tokens: 400_000,
        cache_creation_input_tokens: 200_000,
      },
    });
    expect(u).toEqual({
      prompt_tokens: 1_100_000,
      completion_tokens: 100_000,
      cached_tokens: undefined,
      reasoning_tokens: undefined,
      cache_read_input_tokens: 400_000,
      cache_creation_input_tokens: 200_000,
    });
  });
});
