// Regression tests for Antigravity bare 429 synthetic-reset bug:
// A bare 429 "Resource has been exhausted (e.g. check quota)." with NO RetryInfo
// and NO duration text must not be promoted into a precise resetsAtMs that
// bypasses TPM daily-quota disambiguation and parks the model for 6 hours.
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

const db = vi.hoisted(() => ({ rows: {} }));
const isAccountAboveThresholdMock = vi.hoisted(() => vi.fn(() => true));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: vi.fn(async () => []),
  validateApiKey: vi.fn(async () => true),
  updateProviderConnection: vi.fn(async () => null),
  getSettings: vi.fn(async () => ({})),
  updateProviderConnectionAtomic: vi.fn(async (id, compute) => {
    const existing = db.rows[id] || { id };
    const patch = compute(existing);
    if (!patch) return null;
    db.rows[id] = { ...existing, ...patch };
    return db.rows[id];
  }),
}));
vi.mock("@/shared/services/healthCache.js", () => ({
  getCachedConnections: vi.fn(async () => []),
  lockAccountInMemory: vi.fn(),
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: vi.fn(async () => ({})),
}));
vi.mock("open-sse/services/quotaPreflight.js", () => ({
  isAccountAboveThreshold: isAccountAboveThresholdMock,
  warmQuotaCache: vi.fn(),
  invalidateQuotaCache: vi.fn(),
  recordQuotaCacheHit: vi.fn(),
}));
vi.mock("@/sse/utils/logger.js", () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));

import { AntigravityExecutor } from "../../open-sse/executors/antigravity.js";
import { parseUpstreamError, formatProviderError } from "../../open-sse/utils/error.js";
import { markAccountUnavailable } from "../../src/sse/services/auth.js";
import { MAX_QUOTA_RESET_COOLDOWN_MS } from "../../open-sse/config/errorConfig.js";

const NOW = Date.UTC(2026, 11, 1, 18, 0, 0);
const HOUR = 60 * 60 * 1000;
const lockMs = (row, model) => new Date(row[`modelLock_${model}`]).getTime() - NOW;

function make429Response(bodyObj, headers = {}) {
  const body = typeof bodyObj === "string" ? bodyObj : JSON.stringify(bodyObj);
  return new Response(body, {
    status: 429,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

async function handleAntigravity429(connId, model, response) {
  const executor = new AntigravityExecutor();
  const parsed = await parseUpstreamError(response, executor);
  const errMsg = formatProviderError(new Error(parsed.message), "antigravity", model, parsed.statusCode);
  return {
    parsed,
    outcome: await markAccountUnavailable(
      connId,
      parsed.statusCode,
      errMsg,
      "antigravity",
      model,
      parsed.resetsAtMs,
      parsed.heuristicCooldownMs ? { heuristicCooldownMs: parsed.heuristicCooldownMs } : undefined
    ),
  };
}

describe("Antigravity 429: real upstream resets vs synthetic heuristic fallback", () => {
  beforeEach(() => {
    db.rows = {};
    isAccountAboveThresholdMock.mockReset();
    isAccountAboveThresholdMock.mockReturnValue(true);
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("bare 'Resource has been exhausted (e.g. check quota).' uses 90s TPM cooldown when daily quota is healthy", async () => {
    db.rows.ag1 = { id: "ag1", provider: "antigravity" };
    const res = make429Response({
      error: {
        code: 429,
        message: "Resource has been exhausted (e.g. check quota).",
        status: "RESOURCE_EXHAUSTED",
      },
    });

    const { parsed, outcome } = await handleAntigravity429("ag1", "gemini-3-pro", res);
    expect(parsed.resetsAtMs).toBeNull();
    expect(outcome.shouldFallback).toBe(true);
    expect(outcome.cooldownMs).toBe(90 * 1000);
    expect(lockMs(db.rows.ag1, "gemini-3-pro")).toBe(90 * 1000);
    expect(db.rows.ag1.lastError).toMatch(/TPM/);
  });

  it("bare 'Resource has been exhausted (e.g. check quota).' takes short 60s cooldown when daily quota is low", async () => {
    isAccountAboveThresholdMock.mockReturnValue(false);
    db.rows.ag2 = { id: "ag2", provider: "antigravity" };
    const res = make429Response({
      error: {
        code: 429,
        message: "Resource has been exhausted (e.g. check quota).",
        status: "RESOURCE_EXHAUSTED",
      },
    });

    const { parsed, outcome } = await handleAntigravity429("ag2", "gemini-3-pro", res);
    expect(parsed.resetsAtMs).toBeNull();
    expect(outcome.cooldownMs).toBe(60 * 1000);
    expect(lockMs(db.rows.ag2, "gemini-3-pro")).toBe(60 * 1000);
    expect(outcome.cooldownMs).toBeLessThan(MAX_QUOTA_RESET_COOLDOWN_MS);
  });

  it("bare 'Individual quota reached' without reset hint downgrades to 90s TPM when healthy, 6h when exhausted", async () => {
    db.rows.ag3 = { id: "ag3", provider: "antigravity" };
    const healthy = await handleAntigravity429("ag3", "gemini-3-pro", make429Response({
      error: { code: 429, message: "Individual quota reached", status: "RESOURCE_EXHAUSTED" },
    }));
    expect(healthy.parsed.resetsAtMs).toBeNull();
    expect(healthy.outcome.cooldownMs).toBe(90 * 1000);
    expect(db.rows.ag3.lastError).toMatch(/TPM/);

    isAccountAboveThresholdMock.mockReturnValue(false);
    db.rows.ag4 = { id: "ag4", provider: "antigravity" };
    const exhausted = await handleAntigravity429("ag4", "gemini-3-pro", make429Response({
      error: { code: 429, message: "Individual quota reached", status: "RESOURCE_EXHAUSTED" },
    }));
    expect(exhausted.parsed.resetsAtMs).toBeNull();
    expect(exhausted.outcome.cooldownMs).toBe(MAX_QUOTA_RESET_COOLDOWN_MS);
  });

  it("real RetryInfo (retryDelay: '7200s') produces precise resetsAtMs and locks 2h without TPM downgrade", async () => {
    db.rows.ag5 = { id: "ag5", provider: "antigravity" };
    const res = make429Response({
      error: {
        code: 429,
        message: "Resource has been exhausted (e.g. check quota).",
        status: "RESOURCE_EXHAUSTED",
        details: [
          { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "7200s" },
        ],
      },
    });

    const { parsed, outcome } = await handleAntigravity429("ag5", "gemini-3-pro", res);
    expect(parsed.resetsAtMs).toBe(NOW + 2 * HOUR);
    expect(parsed.heuristicCooldownMs).toBeUndefined();
    expect(outcome.cooldownMs).toBe(2 * HOUR);
    expect(lockMs(db.rows.ag5, "gemini-3-pro")).toBe(2 * HOUR);
    expect(db.rows.ag5.lastError).not.toMatch(/TPM/);
  });

  it("explicit 'Resets in 2h' text produces precise resetsAtMs and locks 2h without TPM downgrade", async () => {
    db.rows.ag6 = { id: "ag6", provider: "antigravity" };
    const res = make429Response({
      error: {
        code: 429,
        message: "Individual quota reached. Resets in 2h.",
        status: "RESOURCE_EXHAUSTED",
      },
    });

    const { parsed, outcome } = await handleAntigravity429("ag6", "gemini-3-pro", res);
    expect(parsed.resetsAtMs).toBe(NOW + 2 * HOUR);
    expect(outcome.cooldownMs).toBe(2 * HOUR);
    expect(lockMs(db.rows.ag6, "gemini-3-pro")).toBe(2 * HOUR);
    expect(db.rows.ag6.lastError).not.toMatch(/TPM/);
  });

  it("HTTP Retry-After header is preserved as precise resetsAtMs over synthetic heuristics", async () => {
    db.rows.ag7 = { id: "ag7", provider: "antigravity" };
    const res = make429Response(
      {
        error: {
          code: 429,
          message: "Resource has been exhausted (e.g. check quota).",
          status: "RESOURCE_EXHAUSTED",
        },
      },
      { "Retry-After": "7200" }
    );

    const { parsed, outcome } = await handleAntigravity429("ag7", "gemini-3-pro", res);
    expect(parsed.resetsAtMs).toBe(NOW + 2 * HOUR);
    expect(parsed.heuristicCooldownMs).toBeUndefined();
    expect(outcome.cooldownMs).toBe(2 * HOUR);
    expect(db.rows.ag7.lastError).not.toMatch(/TPM/);
  });

  it("genuine credits-exhausted messages still lock up to 6h without TPM downgrade", async () => {
    for (const [idx, message] of [
      "google_one_ai: insufficient credits",
      "Resource has been exhausted: minimumCreditAmountForUsage",
      "Insufficient credits remaining on this account",
    ].entries()) {
      const id = `ag-cred-${idx}`;
      db.rows[id] = { id, provider: "antigravity" };
      const { outcome } = await handleAntigravity429(id, "gemini-3-pro", make429Response({
        error: { code: 429, message, status: "RESOURCE_EXHAUSTED" },
      }));
      expect(outcome.cooldownMs).toBe(MAX_QUOTA_RESET_COOLDOWN_MS);
      expect(lockMs(db.rows[id], "gemini-3-pro")).toBe(MAX_QUOTA_RESET_COOLDOWN_MS);
      expect(db.rows[id].lastError).not.toMatch(/TPM/);
    }
  });
});
