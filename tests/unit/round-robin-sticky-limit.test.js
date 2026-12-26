// Integration tests verifying stickyRoundRobinLimit enforcement across
// getProviderCredentials (auth.js) + sessionManager conversation bindings.
import { describe, expect, it, vi, beforeEach } from "vitest";

const state = vi.hoisted(() => ({
  conns: [],
  settings: {},
  tick: 1_700_000_000_000,
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: vi.fn(async () => state.conns),
  validateApiKey: vi.fn(async () => true),
  getSettings: vi.fn(async () => state.settings),
  updateProviderConnection: vi.fn(async (id, patch) => {
    const conn = state.conns.find((c) => c.id === id);
    if (conn) {
      Object.assign(conn, patch);
      if (patch.lastUsedAt) {
        // Ensure strictly increasing timestamps across fast test calls
        state.tick += 1000;
        conn.lastUsedAt = new Date(state.tick).toISOString();
      }
    }
    return conn || null;
  }),
  updateProviderConnectionAtomic: vi.fn(async () => null),
}));
vi.mock("@/shared/services/healthCache.js", () => ({
  getCachedConnections: vi.fn(async () => state.conns),
  lockAccountInMemory: vi.fn(),
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: vi.fn(async () => ({})),
}));
vi.mock("open-sse/services/quotaPreflight.js", () => ({
  isAccountAboveThreshold: vi.fn(() => true),
  warmQuotaCache: vi.fn(),
  ensureQuotaCache: vi.fn(async () => {}),
  isModelServedByAccount: vi.fn(() => true),
  isModelFamilyServedByAccount: vi.fn(() => true),
  invalidateQuotaCache: vi.fn(),
  recordQuotaCacheHit: vi.fn(),
}));
vi.mock("open-sse/services/accountSelector.js", () => ({
  selectAccount: vi.fn((accounts) => ({ account: accounts[0] })),
  getRoundRobinState: vi.fn(() => ({})),
}));
vi.mock("@/sse/utils/logger.js", () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

import { getProviderCredentials } from "../../src/sse/services/auth.js";
import {
  getEffectiveFallbackStrategy,
  getEffectiveStickyRoundRobinLimit,
} from "../../open-sse/config/providerStrategy.js";
import {
  bindConversationConnection,
  getStickyConnection,
  clearStickyConnection,
} from "../../open-sse/services/sessionManager.js";

// Mirrors handleSingleModelChat's sticky selection + post-success binding.
async function simulateTurn(provider, fp) {
  const strategy = getEffectiveFallbackStrategy(state.settings, provider);
  const limit = strategy === "round-robin"
    ? getEffectiveStickyRoundRobinLimit(state.settings, provider)
    : 0;
  const stickyId = getStickyConnection(fp, { maxUses: limit });
  const creds = await getProviderCredentials(provider, new Set(), "gemini-4-neon-high", {
    preferredConnectionId: stickyId,
  });
  if (limit === 1) {
    clearStickyConnection(fp);
  } else {
    bindConversationConnection(fp, creds.connectionId);
  }
  return creds.connectionId;
}

describe("round-robin stickyRoundRobinLimit integration", () => {
  beforeEach(() => {
    state.tick = 1_700_000_000_000;
    state.conns = [
      { id: "acct-A", provider: "antigravity", priority: 1, isActive: true, accessToken: "a", providerSpecificData: {} },
      { id: "acct-B", provider: "antigravity", priority: 2, isActive: true, accessToken: "b", providerSpecificData: {} },
      { id: "acct-C", provider: "antigravity", priority: 3, isActive: true, accessToken: "c", providerSpecificData: {} },
    ];
    state.settings = {};
    clearStickyConnection("conv-1");
    clearStickyConnection("conv-2");
    clearStickyConnection("conv-3");
  });

  it("stickyRoundRobinLimit=1 rotates an active conversation on every turn", async () => {
    state.settings = {
      providerStrategies: {
        antigravity: { fallbackStrategy: "round-robin", stickyRoundRobinLimit: 1 },
      },
    };
    const picks = [];
    for (let i = 0; i < 6; i++) {
      picks.push(await simulateTurn("antigravity", "conv-1"));
    }
    expect(picks).toEqual(["acct-A", "acct-B", "acct-C", "acct-A", "acct-B", "acct-C"]);
  });

  it("stickyRoundRobinLimit=3 keeps an active conversation pinned for 3 turns, then rotates", async () => {
    state.settings = {
      providerStrategies: {
        antigravity: { fallbackStrategy: "round-robin", stickyRoundRobinLimit: 3 },
      },
    };
    const picks = [];
    for (let i = 0; i < 9; i++) {
      picks.push(await simulateTurn("antigravity", "conv-1"));
    }
    expect(picks).toEqual([
      "acct-A", "acct-A", "acct-A",
      "acct-B", "acct-B", "acct-B",
      "acct-C", "acct-C", "acct-C",
    ]);
  });

  it("stickyRoundRobinLimit=0 (Antigravity default) pins each active conversation while rotating new conversations 1-per-account", async () => {
    // Default Antigravity settings: round-robin with stickyRoundRobinLimit=0
    state.settings = {};
    const c1t1 = await simulateTurn("antigravity", "conv-1");
    const c1t2 = await simulateTurn("antigravity", "conv-1");
    const c2t1 = await simulateTurn("antigravity", "conv-2");
    const c1t3 = await simulateTurn("antigravity", "conv-1");
    const c3t1 = await simulateTurn("antigravity", "conv-3");
    const c2t2 = await simulateTurn("antigravity", "conv-2");
    const c3t2 = await simulateTurn("antigravity", "conv-3");

    expect(c1t1).toBe("acct-A");
    expect(c1t2).toBe("acct-A");
    expect(c1t3).toBe("acct-A");
    expect(c2t1).toBe("acct-B");
    expect(c2t2).toBe("acct-B");
    expect(c3t1).toBe("acct-C");
    expect(c3t2).toBe("acct-C");
  });
});
