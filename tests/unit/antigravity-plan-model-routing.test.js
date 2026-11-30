// Antigravity accounts on different plans serve different models. Account
// selection learns each account's served set and skips accounts lacking the model.
import { describe, expect, it, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => ({ rows: {}, conns: [] }));
const served = vi.hoisted(() => ({}));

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
  getCachedConnections: vi.fn(async () => db.conns),
  lockAccountInMemory: vi.fn(),
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: vi.fn(async () => ({})),
}));
vi.mock("open-sse/services/quotaPreflight.js", () => ({
  isAccountAboveThreshold: vi.fn(() => true),
  warmQuotaCache: vi.fn(),
  ensureQuotaCache: vi.fn(async () => {}),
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

import { getProviderCredentials } from "../../src/sse/services/auth.js";

describe("getProviderCredentials skips accounts whose plan lacks the model", () => {
  beforeEach(() => {
    for (const k of Object.keys(served)) delete served[k]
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

  it("keeps all accounts when none serve the model", async () => {
    served.pro = ["other"];
    const creds = await getProviderCredentials("antigravity", null, "neon");
    expect(creds.connectionId).toBe("ultra");
  });
});

describe("isModelServedByAccount (real cache)", () => {
  it("fails open without a cache entry", async () => {
    const real = await vi.importActual("../../open-sse/services/quotaPreflight.js");
    expect(real.isModelServedByAccount("antigravity", "unknown", "neon")).toBe(true);
  });

  it("matches by family when the id is served but not listed", async () => {
    const real = await vi.importActual("../../open-sse/services/quotaPreflight.js");
    real._setQuotaCacheEntry("antigravity", "enabled", {}, ["gemini-4-argon-high", "gemini-2.5-pro"]);
    real._setQuotaCacheEntry("antigravity", "disabled", {}, ["gemini-4-argon-disabled", "gemini-2.5-pro"]);
    expect(real.isModelServedByAccount("antigravity", "enabled", "gemini-4-neon-high")).toBe(false);
    expect(real.isModelFamilyServedByAccount("antigravity", "enabled", "gemini-4-neon-high")).toBe(true);
    expect(real.isModelFamilyServedByAccount("antigravity", "disabled", "gemini-4-neon-high")).toBe(false);
    expect(real.isModelFamilyServedByAccount("antigravity", "disabled", "gemini-2.5-pro")).toBe(true);
  });
});
