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
  it("persists OpenAI/Gemini cached_tokens and reasoning_tokens into usageHistory and usageDaily cost", async () => {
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
    // 200k * 2.50 + 800k * 1.25 + 200k * 10.00 + 50k * 15.00 = 0.50 + 1.00 + 2.00 + 0.75 = 4.25
    expect(rows[0].cost).toBeCloseTo(expectedCost, 6);
    expect(rows[0].cost).toBeCloseTo(4.25, 6);

    // usageDaily rollup (read via 7d period) carries the same cache-discounted cost
    const dailyStats = await db.getUsageStats("7d");
    expect(dailyStats.byProvider.openai.cost).toBeCloseTo(4.25, 6);
    expect(dailyStats.byProvider.openai.promptTokens).toBe(1_000_000);
    expect(dailyStats.byProvider.openai.completionTokens).toBe(200_000);
  });

  it("persists Claude cache_read_input_tokens and cache_creation_input_tokens without duplicating into cached_tokens", async () => {
    const model = "claude-sonnet-4-6";
    const tokens = {
      input_tokens: 500_000,
      output_tokens: 100_000,
      cache_read_input_tokens: 400_000,
      cache_creation_input_tokens: 200_000,
    };

    await saveUsageStats({
      provider: "claude",
      model,
      tokens,
      connectionId: "conn-claude",
      endpoint: "/v1/messages",
    });

    const rows = await db.getUsageHistory({ provider: "claude", model });
    expect(rows).toHaveLength(1);
    expect(rows[0].tokens).toEqual({
      prompt_tokens: 500_000,
      completion_tokens: 100_000,
      cache_read_input_tokens: 400_000,
      cache_creation_input_tokens: 200_000,
    });
    expect(rows[0].tokens.cached_tokens).toBeUndefined();

    const expectedCost = calculateCostFromTokens(tokens, MODEL_PRICING[model]);
    expect(rows[0].cost).toBeCloseTo(expectedCost, 6);
  });

  it("extracts nested Responses API and Chat Completions details when passed raw provider usage", async () => {
    await saveUsageStats({
      provider: "codex",
      model: "gpt-5-codex",
      tokens: {
        input_tokens: 1200,
        output_tokens: 300,
        input_tokens_details: { cached_tokens: 1024 },
        output_tokens_details: { reasoning_tokens: 64 },
      },
      endpoint: "/v1/responses",
    });

    const rows = await db.getUsageHistory({ provider: "codex", model: "gpt-5-codex" });
    expect(rows).toHaveLength(1);
    expect(rows[0].tokens).toEqual({
      prompt_tokens: 1200,
      completion_tokens: 300,
      cached_tokens: 1024,
      reasoning_tokens: 64,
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
});
