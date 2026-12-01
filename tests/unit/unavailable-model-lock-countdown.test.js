/**
 * Model-scoped countdown and error attribution for deriveUnavailableResult().
 *
 * deriveUnavailableResult() previously called getEarliestModelLockUntil(c) across
 * every modelLock_* key on each connection, so an unrelated 2m lock on modelA
 * masked a 6h lock on modelB. It also read lastError/errorCode from lockedConns[0]
 * instead of the connection that owned the earliest lock, and could leak a 404
 * recorded for another model into a 503 rate-limited reply via parkedAccountStatus().
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const db = vi.hoisted(() => ({ rows: {} }));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: vi.fn(async () => []),
  validateApiKey: vi.fn(async () => true),
  updateProviderConnection: vi.fn(async (id, patch) => {
    db.rows[id] = { ...(db.rows[id] || { id }), ...patch };
    return db.rows[id];
  }),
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
  isAccountAboveThreshold: vi.fn(() => false),
  warmQuotaCache: vi.fn(),
  invalidateQuotaCache: vi.fn(),
  recordQuotaCacheHit: vi.fn(),
}));
vi.mock("@/sse/utils/logger.js", () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));

import { deriveUnavailableResult, markAccountUnavailable, clearAccountError } from "../../src/sse/services/auth.js";
import {
  getEarliestModelLockUntil,
  getModelLockUntil,
  parkedAccountStatus,
  MODEL_LOCK_ALL,
} from "../../open-sse/services/accountFallback.js";

const NOW = Date.UTC(2026, 11, 1, 18, 0, 0);
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const iso = (ms) => new Date(ms).toISOString();

beforeEach(() => {
  db.rows = {};
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("getModelLockUntil and getEarliestModelLockUntil", () => {
  it("returns the earliest active lock across all keys when model is omitted (backward compatibility)", () => {
    const conn = {
      modelLock_expired: iso(NOW - 5 * MIN),
      modelLock_invalid: "not-a-date",
      modelLock_modelA: iso(NOW + 2 * MIN),
      modelLock_modelB: iso(NOW + 6 * HOUR),
    };
    expect(getEarliestModelLockUntil(conn)).toBe(iso(NOW + 2 * MIN));
    expect(getEarliestModelLockUntil(null)).toBeNull();
    expect(getEarliestModelLockUntil({ modelLock_expired: iso(NOW - 1000) })).toBeNull();
  });

  it("scopes to max(modelLock_${model}, modelLock___all) when model is provided", () => {
    const conn = {
      modelLock_modelA: iso(NOW + 2 * MIN),
      modelLock_modelB: iso(NOW + 6 * HOUR),
    };
    expect(getEarliestModelLockUntil(conn, "modelB")).toBe(iso(NOW + 6 * HOUR));
    expect(getModelLockUntil(conn, "modelB")).toBe(iso(NOW + 6 * HOUR));
    expect(getModelLockUntil(conn, "modelC")).toBeNull();

    const accountLocked = {
      modelLock_modelB: iso(NOW + 5 * MIN),
      [MODEL_LOCK_ALL]: iso(NOW + 24 * HOUR),
    };
    expect(getEarliestModelLockUntil(accountLocked, "modelB")).toBe(iso(NOW + 24 * HOUR));
    expect(getModelLockUntil(accountLocked, "modelB")).toBe(iso(NOW + 24 * HOUR));
    expect(getModelLockUntil(accountLocked, null)).toBe(iso(NOW + 24 * HOUR));
  });
});

describe("deriveUnavailableResult model-aware countdown and connection attribution", () => {
  it("ignores shorter locks on unrelated models (reports ~6h for modelB, not 2m from modelA)", () => {
    const conns = [
      {
        id: "c1",
        modelLock_modelA: iso(NOW + 2 * MIN),
        modelLock_modelB: iso(NOW + 6 * HOUR),
        lastError: "429 quota exhausted",
        errorCode: 429,
        lastErrorModel: "modelB",
      },
    ];
    const r = deriveUnavailableResult(conns, "antigravity", "modelB");
    expect(r).toEqual({
      allRateLimited: true,
      retryAfter: iso(NOW + 6 * HOUR),
      retryAfterHuman: "reset after 6h",
      lastError: "429 quota exhausted",
      lastErrorCode: 429,
    });
  });

  it("uses max(modelLock___all, modelLock_modelB) when an account-wide lock outlasts the model lock", () => {
    const conns = [
      {
        id: "c1",
        [MODEL_LOCK_ALL]: iso(NOW + 24 * HOUR),
        modelLock_modelB: iso(NOW + 5 * MIN),
        lastError: "Account spend cap reached",
        errorCode: 429,
        lastErrorModel: null,
      },
    ];
    const r = deriveUnavailableResult(conns, "antigravity", "modelB");
    expect(r).toEqual({
      allRateLimited: true,
      retryAfter: iso(NOW + 24 * HOUR),
      retryAfterHuman: "reset after 24h",
      lastError: "Account spend cap reached",
      lastErrorCode: 429,
    });
  });

  it("picks the earliest lock across connections AND its own lastError/lastErrorCode", () => {
    const conns = [
      {
        id: "later",
        modelLock_modelA: iso(NOW + 2 * MIN),
        modelLock_modelB: iso(NOW + 6 * HOUR),
        lastError: "modelA 404 not found",
        errorCode: 404,
        lastErrorModel: "modelA",
      },
      {
        id: "sooner",
        modelLock_modelB: iso(NOW + 45 * MIN),
        lastError: "sooner connection 429 quota",
        errorCode: 429,
        lastErrorModel: "modelB",
      },
      {
        id: "latest",
        modelLock_modelB: iso(NOW + 12 * HOUR),
        lastError: "latest connection 503",
        errorCode: 503,
        lastErrorModel: "modelB",
      },
    ];
    const r = deriveUnavailableResult(conns, "antigravity", "modelB");
    expect(r).toEqual({
      allRateLimited: true,
      retryAfter: iso(NOW + 45 * MIN),
      retryAfterHuman: "reset after 45m",
      lastError: "sooner connection 429 quota",
      lastErrorCode: 429,
    });
  });

  it("prevents a stale 404 from another model from poisoning a 503 rate-limited response", async () => {
    await markAccountUnavailable("c1", 429, "Quota exhausted", "antigravity", "modelB", NOW + 6 * HOUR);
    await markAccountUnavailable("c1", 404, "Model modelA not found", "antigravity", "modelA");

    const row = db.rows["c1"];
    expect(row.errorCode).toBe(404);
    expect(row.lastErrorModel).toBe("modelA");

    // Request for rate-limited modelB must NOT inherit modelA's 404 or 30m countdown.
    const forModelB = deriveUnavailableResult([row], "antigravity", "modelB");
    expect(forModelB.retryAfter).toBe(iso(NOW + 6 * HOUR));
    expect(forModelB.lastErrorCode).toBeNull();
    expect(forModelB.lastError).toBeNull();
    expect(parkedAccountStatus(forModelB.lastErrorCode, 503)).toBe(503);

    // Request for modelA itself still reports its honest 404.
    const forModelA = deriveUnavailableResult([row], "antigravity", "modelA");
    expect(forModelA.lastErrorCode).toBe(404);
    expect(parkedAccountStatus(forModelA.lastErrorCode, 503)).toBe(404);
  });

  it("clears errorCode and lastErrorModel once all locks clear on success", async () => {
    await markAccountUnavailable("c2", 404, "Model not found", "antigravity", "modelA");
    expect(db.rows["c2"].errorCode).toBe(404);
    expect(db.rows["c2"].lastErrorModel).toBe("modelA");

    await clearAccountError("c2", db.rows["c2"], "modelA");
    expect(db.rows["c2"].errorCode).toBeNull();
    expect(db.rows["c2"].lastErrorModel).toBeNull();
  });
});
