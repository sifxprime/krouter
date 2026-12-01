// Antigravity accounts on different plans serve different models. Account
// selection learns each account's served set and skips accounts lacking the model.
import { describe, expect, it, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => ({ rows: {}, conns: [], pool: null }));
const served = vi.hoisted(() => ({}));
const ensureQuotaCacheMock = vi.hoisted(() => vi.fn(async () => {}));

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
  getCachedConnections: vi.fn(async (provider, excludeSet, model, bypassModelLock) => (
    bypassModelLock && db.pool ? db.pool : db.conns
  )),
  lockAccountInMemory: vi.fn(),
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: vi.fn(async () => ({})),
}));
vi.mock("open-sse/services/quotaPreflight.js", () => ({
  isAccountAboveThreshold: vi.fn(() => true),
  warmQuotaCache: vi.fn(),
  ensureQuotaCache: ensureQuotaCacheMock,
  isModelServedByAccount: vi.fn((provider, id, model) => !(served[id] && !served[id].includes(model))),
  isModelFamilyServedByAccount: vi.fn((provider, id, model) => !(served[id] && !served[id].includes(model))),
  invalidateQuotaCache: vi.fn(),
  recordQuotaCacheHit: vi.fn(),
}));
vi.mock("open-sse/services/accountSelector.js", () => ({
  selectAccount: vi.fn((accounts) => ({ account: accounts[0] })),
  getRoundRobinState: vi.fn(() => ({})),
}));
vi.mock("@/sse/utils/logger.js", () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));

import { getProviderCredentials, markAccountUnavailable } from "../../src/sse/services/auth.js";

describe("getProviderCredentials skips accounts whose plan lacks the model", () => {
  beforeEach(() => {
    for (const k of Object.keys(served)) delete served[k];
    db.rows = {};
    db.pool = null;
    ensureQuotaCacheMock.mockClear();
    served.ultra = ["other"];
    db.conns = [
      { id: "ultra", provider: "antigravity", isActive: true, accessToken: "a", providerSpecificData: {} },
      { id: "pro", provider: "antigravity", isActive: true, accessToken: "b", providerSpecificData: {} },
    ];
  });

  it("routes a model to the account that serves it", async () => {
    const creds = await getProviderCredentials("antigravity", null, "neon");
    expect(creds.connectionId).toBe("pro");
  });

  it("still uses any account for a model all serve", async () => {
    const creds = await getProviderCredentials("antigravity", null, "other");
    expect(creds.connectionId).toBe("ultra");
  });

  it("never falls back to a non-serving account when the serving one is excluded", async () => {
    const creds = await getProviderCredentials("antigravity", new Set(["pro"]), "neon");
    expect(creds?.connectionId).toBeUndefined();
  });

  it("warms ensureQuotaCache on the full pool, including locked accounts", async () => {
    const unlockedOnly = [db.conns[0]];
    const fullPool = [...db.conns];
    db.conns = unlockedOnly;
    db.pool = fullPool;
    const creds = await getProviderCredentials("antigravity", null, "neon");
    expect(ensureQuotaCacheMock).toHaveBeenCalledWith(fullPool);
    expect(creds?.connectionId).toBeUndefined();
  });

  it("keeps all accounts when none serve the model", async () => {
    served.pro = ["other"];
    const creds = await getProviderCredentials("antigravity", null, "neon");
    expect(creds.connectionId).toBe("ultra");
  });
});

describe("markAccountUnavailable on Antigravity per-plan 404", () => {
  beforeEach(() => {
    db.rows = {};
  });

  it("locks only that model on the account and falls back to the next account", async () => {
    db.rows.free = { id: "free", provider: "antigravity" };
    const out = await markAccountUnavailable(
      "free",
      404,
      '{"error":{"code":404,"message":"Requested entity was not found.","status":"NOT_FOUND"}}',
      "antigravity",
      "gemini-4-neon-high",
    );
    expect(out.shouldFallback).toBe(true);
    expect(out.accountLock).toBe(false);
    expect(db.rows.free["modelLock_gemini-4-neon-high"]).toBeTruthy();
    expect(db.rows.free.modelLock___all).toBeUndefined();
  });
});

describe("isModelServedByAccount / isModelFamilyServedByAccount (real cache)", () => {
  it("fails open without a cache entry", async () => {
    const real = await vi.importActual("../../open-sse/services/quotaPreflight.js");
    real.clearQuotaCache();
    expect(real.isModelServedByAccount("antigravity", "unknown", "neon")).toBe(true);
  });

  it("scopes sub-family matching to the 3-segment codename and ignores -disabled", async () => {
    const real = await vi.importActual("../../open-sse/services/quotaPreflight.js");
    real.clearQuotaCache();
    real._setQuotaCacheEntry("antigravity", "argonOnly", {}, ["gemini-4-argon-low", "gemini-2.5-pro"]);
    real._setQuotaCacheEntry("antigravity", "disabled", {}, ["gemini-4-argon-disabled", "gemini-4-neon-disabled", "gemini-2.5-pro"]);
    real._setQuotaCacheEntry("antigravity", "ultra", {}, ["gemini-4-hydrogen-high", "gemini-4-neon-low", "gemini-2.5-pro"]);

    // Exact match vs sibling tier in the same 3-segment sub-family
    expect(real.isModelServedByAccount("antigravity", "argonOnly", "gemini-4-argon-high")).toBe(false);
    expect(real.isModelFamilyServedByAccount("antigravity", "argonOnly", "gemini-4-argon-high")).toBe(true);
    expect(real.isModelFamilyServedByAccount("antigravity", "disabled", "gemini-4-argon-high")).toBe(false);

    // Distinct gemini-4 codenames must NOT cross-contaminate
    expect(real.isModelFamilyServedByAccount("antigravity", "argonOnly", "gemini-4-hydrogen-high")).toBe(false);
    expect(real.isModelFamilyServedByAccount("antigravity", "argonOnly", "gemini-4-neon-high")).toBe(false);
    expect(real.isModelFamilyServedByAccount("antigravity", "disabled", "gemini-4-hydrogen-high")).toBe(false);
    expect(real.isModelFamilyServedByAccount("antigravity", "disabled", "gemini-4-neon-high")).toBe(false);

    // Sibling tier of neon matches ultra, not disabled
    expect(real.isModelFamilyServedByAccount("antigravity", "ultra", "gemini-4-neon-high")).toBe(true);
    expect(real.isModelFamilyServedByAccount("antigravity", "disabled", "gemini-2.5-pro")).toBe(true);
  });

  it("preserves served model roster when invalidateQuotaCache clears stale quota numbers", async () => {
    const real = await vi.importActual("../../open-sse/services/quotaPreflight.js");
    real.clearQuotaCache();
    real._setQuotaCacheEntry(
      "antigravity",
      "free",
      { "gemini-3.5-flash-lite": { remainingPercentage: 10, resetAt: null, limitReached: false } },
      ["gemini-4-hydrogen-high", "gemini-4-neon-disabled"],
    );
    expect(real.isAccountAboveThreshold("antigravity", "free", "gemini-3.5-flash-lite", 50)).toBe(false);
    expect(real.isModelServedByAccount("antigravity", "free", "gemini-4-neon-high")).toBe(false);

    // A 429/503 invalidates quota numbers, but must NOT wipe plan capabilities
    real.invalidateQuotaCache("antigravity", "free");
    expect(real.isAccountAboveThreshold("antigravity", "free", "gemini-3.5-flash-lite", 50)).toBe(true);
    expect(real.isModelServedByAccount("antigravity", "free", "gemini-4-neon-high")).toBe(false);
    expect(real.isModelServedByAccount("antigravity", "free", "gemini-4-hydrogen-high")).toBe(true);
  });
});
