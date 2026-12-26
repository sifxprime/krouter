// Tests for 0.5.32 cache preservation + cross-account stickiness.
//
// Three units under test:
//   1. generateConversationFingerprint  — same input → same fingerprint
//      regardless of connectionId, different from generateSessionId(...,
//      {connectionId})
//   2. bindConversationConnection + getStickyConnection — round-trip and TTL
//   3. prepareClaudeRequest(..., preserveCacheControl=true) — cache_control
//      markers survive byte-for-byte when the flag is set
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  generateSessionId,
  generateConversationFingerprint,
  bindConversationConnection,
  getStickyConnection,
  getStickyBindingInfo,
  clearStickyConnection,
  getStickyBindingCount,
  sweepFingerprintBindings,
  MAX_FINGERPRINT_BINDINGS,
  SESSION_TTL_MS,
  setFingerprintPersistence,
  hydrateFingerprintBindings,
  flushFingerprintBindings,
  flushFingerprintBindingsSync,
  resetFingerprintBindings,
} from "../../open-sse/services/sessionManager.js";
import { createStickyBindingsStore } from "../../src/lib/db/repos/stickyBindingsRepo.js";
import { createNodeSqliteAdapter } from "../../src/lib/db/adapters/nodeSqliteAdapter.js";
import {
  PROVIDER_DEFAULT_STICKY_LIMIT,
  getEffectiveStickyRoundRobinLimit,
} from "../../open-sse/config/providerStrategy.js";
import { prepareClaudeRequest } from "../../open-sse/translator/helpers/claudeHelper.js";

const sampleBody = () => ({
  model: "claude-sonnet-4-7",
  system: [
    { type: "text", text: "You are a helpful assistant." },
    { type: "text", text: "Be concise.", cache_control: { type: "ephemeral", ttl: "1h" } },
  ],
  tools: [{ name: "bash" }, { name: "read_file" }],
  messages: [
    { role: "user", content: "Hello there" },
    {
      role: "assistant",
      content: [
        { type: "text", text: "Hi! How can I help?" },
        { type: "tool_use", id: "tu_1", name: "bash", input: {} },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "tu_1", content: "ok" },
        { type: "text", text: "Continue" },
      ],
    },
  ],
});

describe("generateConversationFingerprint — account-agnostic", () => {
  it("returns the same fingerprint regardless of connectionId", () => {
    const body = sampleBody();
    const fp1 = generateConversationFingerprint(body, { provider: "claude" });
    const fp2 = generateConversationFingerprint(body, { provider: "claude" });
    expect(fp1).toBe(fp2);
    expect(typeof fp1).toBe("string");
    expect(fp1.length).toBeGreaterThan(0);
  });

  it("differs from generateSessionId() which DOES include connectionId", () => {
    const body = sampleBody();
    const fp = generateConversationFingerprint(body, { provider: "claude" });
    const sidA = generateSessionId(body, { provider: "claude", connectionId: "conn-A" });
    const sidB = generateSessionId(body, { provider: "claude", connectionId: "conn-B" });

    // Connection-scoped IDs differ from each other and from the connectionless
    // fingerprint. (sidA / sidB include c:conn-A / c:conn-B in the hash input.)
    expect(sidA).not.toBe(sidB);
    expect(fp).not.toBe(sidA);
    expect(fp).not.toBe(sidB);
  });

  it("differs when first user message changes (new conversation)", () => {
    const a = sampleBody();
    const b = sampleBody();
    b.messages[0].content = "A completely different opening question";
    const fpA = generateConversationFingerprint(a, { provider: "claude" });
    const fpB = generateConversationFingerprint(b, { provider: "claude" });
    expect(fpA).not.toBe(fpB);
  });

  it("distinguishes Antigravity/Gemini conversations even with identical >9KB instruction prefix", () => {
    const sharedPrefix = "T3 Code instructions ".repeat(500); // >10KB shared prefix
    const mkAgy = (task, extraTurns = []) => ({
      project: "test-proj",
      model: "gemini-4-neon-high",
      userAgent: "antigravity",
      request: {
        systemInstruction: { parts: [{ text: "System prompt" }] },
        tools: [{ functionDeclarations: [{ name: "read_file" }, { name: "run_command" }] }],
        contents: [
          { role: "user", parts: [{ text: sharedPrefix + task }] },
          ...extraTurns,
        ],
      },
    });
    const convA1 = mkAgy("Investigate cache bug in session A");
    const convA2 = mkAgy("Investigate cache bug in session A", [
      { role: "model", parts: [{ text: "Checking logs..." }] },
      { role: "user", parts: [{ text: "Turn 2 follow-up" }] },
    ]);
    const convB = mkAgy("Fix login screen in session B");
    const fpA1 = generateConversationFingerprint(convA1, { provider: "antigravity" });
    const fpA2 = generateConversationFingerprint(convA2, { provider: "antigravity" });
    const fpB = generateConversationFingerprint(convB, { provider: "antigravity" });
    expect(fpA1).toBe(fpA2);
    expect(fpA1).not.toBe(fpB);
  });

  it("returns null for empty / null body", () => {
    expect(generateConversationFingerprint(null)).toBeNull();
    expect(generateConversationFingerprint({})).toBeNull();
  });

  it("avoids cross-session collisions when Gemini/Antigravity contents[0] has only non-text parts", () => {
    const mkMedia = (parts, extraTurns = []) => ({
      model: "gemini-4-neon-high",
      request: {
        systemInstruction: { parts: [{ text: "System" }] },
        contents: [{ role: "user", parts }, ...extraTurns],
      },
    });

    // Two different images (same PNG header prefix, differing later bytes)
    const pngHeader = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ";
    const imgA1 = mkMedia([{ inlineData: { mimeType: "image/png", data: pngHeader + "AAAA1111" } }]);
    const imgA2 = mkMedia(
      [{ inlineData: { mimeType: "image/png", data: pngHeader + "AAAA1111" } }],
      [{ role: "model", parts: [{ text: "Looks like image A" }] }],
    );
    const imgB = mkMedia([{ inlineData: { mimeType: "image/png", data: pngHeader + "BBBB2222" } }]);
    expect(generateConversationFingerprint(imgA1, { provider: "antigravity" }))
      .toBe(generateConversationFingerprint(imgA2, { provider: "antigravity" }));
    expect(generateConversationFingerprint(imgA1, { provider: "antigravity" }))
      .not.toBe(generateConversationFingerprint(imgB, { provider: "antigravity" }));

    // Two different fileData URIs
    const fileA = mkMedia([{ fileData: { mimeType: "application/pdf", fileUri: "gs://bucket/doc-a.pdf" } }]);
    const fileB = mkMedia([{ fileData: { mimeType: "application/pdf", fileUri: "gs://bucket/doc-b.pdf" } }]);
    expect(generateConversationFingerprint(fileA, { provider: "antigravity" }))
      .not.toBe(generateConversationFingerprint(fileB, { provider: "antigravity" }));

    // Two different functionCall / functionResponse parts
    const fnA = mkMedia([{ functionCall: { name: "read_file", args: { path: "/a" } } }]);
    const fnB = mkMedia([{ functionCall: { name: "read_file", args: { path: "/b" } } }]);
    expect(generateConversationFingerprint(fnA, { provider: "antigravity" }))
      .not.toBe(generateConversationFingerprint(fnB, { provider: "antigravity" }));

    // Whitespace-only text + image falls back to image descriptor (no collision)
    const wsImgA = mkMedia([{ text: "   " }, { inlineData: { mimeType: "image/jpeg", data: "IMG_A" } }]);
    const wsImgB = mkMedia([{ text: "   " }, { inlineData: { mimeType: "image/jpeg", data: "IMG_B" } }]);
    expect(generateConversationFingerprint(wsImgA, { provider: "antigravity" }))
      .not.toBe(generateConversationFingerprint(wsImgB, { provider: "antigravity" }));

    // Claude / OpenAI multimodal-only messages[0] also avoid collision
    const claudeImgA = {
      model: "claude-sonnet-4-7",
      messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } }] }],
    };
    const claudeImgB = {
      model: "claude-sonnet-4-7",
      messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "BBB" } }] }],
    };
    expect(generateConversationFingerprint(claudeImgA, { provider: "claude" }))
      .not.toBe(generateConversationFingerprint(claudeImgB, { provider: "claude" }));
  });
});

describe("stickyRoundRobinLimit resolution and per-conversation enforcement", () => {
  const FP = "test-sticky-limit-fp";
  beforeEach(() => {
    clearStickyConnection(FP);
  });

  it("resolves effective stickyRoundRobinLimit with provider override > provider default > global > 3", () => {
    expect(PROVIDER_DEFAULT_STICKY_LIMIT.antigravity).toBe(0);
    expect(getEffectiveStickyRoundRobinLimit({}, "antigravity")).toBe(0);
    expect(getEffectiveStickyRoundRobinLimit({ stickyRoundRobinLimit: 5 }, "antigravity")).toBe(0);
    expect(getEffectiveStickyRoundRobinLimit({ providerStrategies: { antigravity: { stickyRoundRobinLimit: 1 } } }, "antigravity")).toBe(1);
    expect(getEffectiveStickyRoundRobinLimit({ providerStrategies: { antigravity: { stickyRoundRobinLimit: 0 } } }, "antigravity")).toBe(0);
    expect(getEffectiveStickyRoundRobinLimit({ stickyRoundRobinLimit: 0 }, "claude")).toBe(0);
    expect(getEffectiveStickyRoundRobinLimit({ stickyRoundRobinLimit: 4 }, "claude")).toBe(4);
    expect(getEffectiveStickyRoundRobinLimit({}, "claude")).toBe(3);
  });

  it("enforces maxUses on getStickyConnection and resets useCount on account switch", () => {
    bindConversationConnection(FP, "conn-A"); // use 1
    expect(getStickyBindingInfo(FP)?.useCount).toBe(1);
    // maxUses=1 immediately rotates (use 1 >= 1)
    expect(getStickyConnection(FP, { maxUses: 1 })).toBeNull();

    // maxUses=3 keeps pinned for 3 uses, then rotates on the 4th check
    bindConversationConnection(FP, "conn-A"); // use 1
    expect(getStickyConnection(FP, { maxUses: 3 })).toBe("conn-A");
    bindConversationConnection(FP, "conn-A"); // use 2
    expect(getStickyConnection(FP, { maxUses: 3 })).toBe("conn-A");
    bindConversationConnection(FP, "conn-A"); // use 3
    expect(getStickyConnection(FP, { maxUses: 3 })).toBeNull();

    // Switching to conn-B resets useCount to 1
    bindConversationConnection(FP, "conn-B");
    expect(getStickyBindingInfo(FP)).toMatchObject({ connectionId: "conn-B", useCount: 1 });
    // maxUses=0 keeps pinned indefinitely
    for (let i = 0; i < 10; i++) {
      expect(getStickyConnection(FP, { maxUses: 0 })).toBe("conn-B");
      bindConversationConnection(FP, "conn-B");
    }
    expect(getStickyConnection(FP, { maxUses: 0 })).toBe("conn-B");
  });
});

describe("session/fingerprint derivation precedes compressWithPxpipe (P2 regression)", () => {
  it("chatCore derives userSessionId before compressWithPxpipe mutates translatedBody", () => {
    const src = readFileSync("open-sse/handlers/chatCore.js", "utf8");
    const deriveIdx = src.indexOf("deriveUserSessionId(translatedBody");
    const pxpipeIdx = src.indexOf("compressWithPxpipe(translatedBody");
    expect(deriveIdx).toBeGreaterThan(-1);
    expect(pxpipeIdx).toBeGreaterThan(-1);
    expect(deriveIdx).toBeLessThan(pxpipeIdx);
  });

  it("chat.js derives conversationFingerprint before calling handleChatCore", () => {
    const src = readFileSync("src/sse/handlers/chat.js", "utf8");
    const fpIdx = src.indexOf("generateConversationFingerprint(body");
    const coreIdx = src.indexOf("await handleChatCore(");
    expect(fpIdx).toBeGreaterThan(-1);
    expect(coreIdx).toBeGreaterThan(-1);
    expect(fpIdx).toBeLessThan(coreIdx);
  });

  it("sessionId stays invariant across turns even when later turns are large enough for pxpipe", () => {
    const sys = "Rule ".repeat(2000);
    const turn1 = {
      model: "gemini-4-neon-high",
      request: {
        systemInstruction: { parts: [{ text: sys }] },
        contents: [{ role: "user", parts: [{ text: "Fix the bug in auth.js" }] }],
      },
    };
    const turn2 = {
      model: "gemini-4-neon-high",
      request: {
        systemInstruction: { parts: [{ text: sys }] },
        contents: [
          { role: "user", parts: [{ text: "Fix the bug in auth.js" }] },
          { role: "model", parts: [{ text: "Reading auth.js..." }] },
          { role: "user", parts: [{ text: "x".repeat(40000) }] },
        ],
      },
    };
    // Pre-pxpipe derivation matches identically across Turn 1 and Turn 2
    expect(generateSessionId(turn1, { provider: "antigravity", connectionId: "acct-1" }))
      .toBe(generateSessionId(turn2, { provider: "antigravity", connectionId: "acct-1" }));
    expect(generateConversationFingerprint(turn1, { provider: "antigravity" }))
      .toBe(generateConversationFingerprint(turn2, { provider: "antigravity" }));
  });
});

describe("sticky connection binding", () => {
  const FP = "test-fingerprint-deadbeef";
  beforeEach(() => {
    clearStickyConnection(FP);
  });

  it("returns null when nothing was bound", () => {
    expect(getStickyConnection(FP)).toBeNull();
  });

  it("returns the bound connectionId after binding", () => {
    bindConversationConnection(FP, "conn-XYZ");
    expect(getStickyConnection(FP)).toBe("conn-XYZ");
  });

  it("clearStickyConnection removes the entry", () => {
    bindConversationConnection(FP, "conn-XYZ");
    clearStickyConnection(FP);
    expect(getStickyConnection(FP)).toBeNull();
  });

  it("ignores empty fingerprint / connectionId", () => {
    bindConversationConnection("", "conn-A");
    bindConversationConnection(FP, "");
    expect(getStickyConnection(FP)).toBeNull();
  });

  it("getStickyConnection returns null for null / undefined input", () => {
    expect(getStickyConnection(null)).toBeNull();
    expect(getStickyConnection(undefined)).toBeNull();
  });

  it("sweepFingerprintBindings evicts expired entries and enforces LRU cap by lastUsed", () => {
    const keys = [];
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now");
    try {
      // Seed 5 bindings at staggered timestamps
      for (let i = 0; i < 5; i++) {
        const key = `test-sweep-fp-${i}`;
        keys.push(key);
        nowSpy.mockReturnValue(baseNow + i * 1000);
        bindConversationConnection(key, `conn-${i}`);
      }
      // Refresh fp-0 so it becomes the most recently used entry
      nowSpy.mockReturnValue(baseNow + 10_000);
      expect(getStickyConnection("test-sweep-fp-0")).toBe("conn-0");

      // LRU cap of 3 should evict the 2 oldest (fp-1, fp-2) and keep fp-0, fp-3, fp-4
      const lruEvicted = sweepFingerprintBindings(baseNow + 10_000, 3);
      expect(lruEvicted).toBeGreaterThanOrEqual(2);
      expect(getStickyBindingCount()).toBeLessThanOrEqual(3);
      expect(getStickyConnection("test-sweep-fp-1")).toBeNull();
      expect(getStickyConnection("test-sweep-fp-2")).toBeNull();
      expect(getStickyConnection("test-sweep-fp-0")).toBe("conn-0");
      expect(getStickyConnection("test-sweep-fp-3")).toBe("conn-3");
      expect(getStickyConnection("test-sweep-fp-4")).toBe("conn-4");

      // Advance past SESSION_TTL_MS (15m) -> TTL sweep removes remaining stale entries
      const expiredEvicted = sweepFingerprintBindings(baseNow + 10_000 + 16 * 60 * 1000, MAX_FINGERPRINT_BINDINGS);
      expect(expiredEvicted).toBeGreaterThanOrEqual(3);
      expect(getStickyBindingCount()).toBe(0);
    } finally {
      nowSpy.mockRestore();
      for (const k of keys) clearStickyConnection(k);
    }
  });
});

describe("prepareClaudeRequest preserveCacheControl flag", () => {
  it("default (false) STRIPS and rewrites cache_control on system blocks", () => {
    const body = sampleBody();
    const before = JSON.stringify(body.system);
    const result = prepareClaudeRequest({ ...body, system: structuredClone(body.system) }, "claude");
    // Default behavior: first block's cache_control was removed, last block's
    // got rewritten to ttl: "1h"
    expect(result.system[0].cache_control).toBeUndefined();
    expect(result.system[result.system.length - 1].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  it("preserveCacheControl=true leaves system cache_control markers byte-identical", () => {
    const body = sampleBody();
    const systemBefore = JSON.parse(JSON.stringify(body.system));
    const result = prepareClaudeRequest(
      { ...body, system: structuredClone(body.system) },
      "claude",
      null,
      null,
      true,
    );
    // System array should be unchanged — same blocks, same cache_control placement
    expect(result.system).toEqual(systemBefore);
  });

  it("preserveCacheControl=true leaves message content cache_control unchanged", () => {
    const body = sampleBody();
    // Add a cache_control to a tool_result content block
    const messagesBefore = structuredClone(body.messages);
    messagesBefore[2].content[0].cache_control = { type: "ephemeral" };
    body.messages[2].content[0].cache_control = { type: "ephemeral" };

    const result = prepareClaudeRequest(
      { ...body, messages: structuredClone(body.messages) },
      "claude",
      null,
      null,
      true,
    );

    // The cache_control marker on the tool_result block must survive
    expect(result.messages[2].content[0].cache_control).toEqual({ type: "ephemeral" });
  });

  it("preserveCacheControl=false (default) strips message content cache_control", () => {
    const body = sampleBody();
    body.messages[2].content[0].cache_control = { type: "ephemeral" };
    const result = prepareClaudeRequest(
      { ...body, messages: structuredClone(body.messages) },
      "claude",
    );
    // Stripped from content blocks
    expect(result.messages[2].content[0].cache_control).toBeUndefined();
  });

  it("preserveCacheControl=true does NOT add cache_control to the last assistant", () => {
    const body = sampleBody();
    // Strip any pre-existing cache_control so we can detect new injections
    for (const m of body.messages) {
      if (Array.isArray(m.content)) for (const b of m.content) delete b.cache_control;
    }
    const result = prepareClaudeRequest(
      { ...body, messages: structuredClone(body.messages) },
      "claude",
      null,
      null,
      true,
    );
    // No cache_control should have been added to any message content block
    for (const m of result.messages) {
      if (Array.isArray(m.content)) {
        for (const b of m.content) {
          expect(b.cache_control).toBeUndefined();
        }
      }
    }
  });
});

async function openTempSqliteAdapter(dbPath) {
  try {
    return await createNodeSqliteAdapter(dbPath);
  } catch {
    const { createSqlJsAdapter } = await import("../../src/lib/db/adapters/sqljsAdapter.js");
    return await createSqlJsAdapter(dbPath);
  }
}

describe("sticky bindings SQLite persistence across restarts", () => {
  let tmpDir = null;
  let dbAdapter = null;

  beforeEach(async () => {
    resetFingerprintBindings();
    setFingerprintPersistence(null);
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "krouter-sticky-test-"));
    dbAdapter = await openTempSqliteAdapter(path.join(tmpDir, "sticky.sqlite"));
  });

  afterEach(() => {
    setFingerprintPersistence(null);
    resetFingerprintBindings();
    try { dbAdapter?.close(); } catch { /* ignore */ }
    dbAdapter = null;
    if (tmpDir) {
      try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      tmpDir = null;
    }
  });

  it("survives a simulated restart (clear in-memory map + re-hydrate from temp SQLite DB)", async () => {
    const store = createStickyBindingsStore(dbAdapter);
    setFingerprintPersistence(store, { flushDebounceMs: 5 });

    bindConversationConnection("fp-restart-1", "acct-alpha");
    bindConversationConnection("fp-restart-2", "acct-beta");
    await flushFingerprintBindings();

    // Simulate process restart: wipe in-memory map & hydration state (SQLite stays intact)
    resetFingerprintBindings();
    expect(getStickyBindingCount()).toBe(0);
    expect(getStickyConnection("fp-restart-1")).toBeNull();

    // Re-hydrate from SQLite
    const res = await hydrateFingerprintBindings();
    expect(res.hydrated).toBe(2);
    expect(getStickyConnection("fp-restart-1")).toBe("acct-alpha");
    expect(getStickyConnection("fp-restart-2")).toBe("acct-beta");
  });

  it("does NOT hydrate expired entries (> SESSION_TTL_MS) and prunes them from SQLite", async () => {
    const baseNow = 1_750_000_000_000;
    const nowSpy = vi.spyOn(Date, "now");
    try {
      const store = createStickyBindingsStore(dbAdapter);
      setFingerprintPersistence(store, { flushDebounceMs: 5 });

      nowSpy.mockReturnValue(baseNow);
      bindConversationConnection("fp-stale", "acct-old");

      nowSpy.mockReturnValue(baseNow + SESSION_TTL_MS - 60_000);
      bindConversationConnection("fp-fresh", "acct-new");
      await flushFingerprintBindings();

      // Simulate restart after fp-stale has expired (> SESSION_TTL_MS) while fp-fresh is still valid
      const restartNow = baseNow + SESSION_TTL_MS + 10_000;
      nowSpy.mockReturnValue(restartNow);
      resetFingerprintBindings();

      const res = await hydrateFingerprintBindings(restartNow);
      expect(res.hydrated).toBe(1);
      expect(getStickyConnection("fp-stale")).toBeNull();
      expect(getStickyConnection("fp-fresh")).toBe("acct-new");

      // Expired row must be pruned from SQLite itself
      const remaining = dbAdapter.all(`SELECT fingerprint FROM stickyBindings`);
      expect(remaining.map((r) => r.fingerprint)).toEqual(["fp-fresh"]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("clearStickyConnection removes the persisted entry so failover does not resurrect a dead account after restart", async () => {
    const store = createStickyBindingsStore(dbAdapter);
    setFingerprintPersistence(store, { flushDebounceMs: 5 });

    bindConversationConnection("fp-failover", "acct-dead");
    bindConversationConnection("fp-healthy", "acct-good");
    await flushFingerprintBindings();

    // Failover clears the dead account binding
    clearStickyConnection("fp-failover");
    await flushFingerprintBindings();

    // Simulate restart
    resetFingerprintBindings();
    await hydrateFingerprintBindings();

    expect(getStickyConnection("fp-failover")).toBeNull();
    expect(getStickyConnection("fp-healthy")).toBe("acct-good");
  });

  it("preserves useCount across restarts so stickyRoundRobinLimit (maxUses) remains accurate", async () => {
    const store = createStickyBindingsStore(dbAdapter);
    setFingerprintPersistence(store, { flushDebounceMs: 5 });

    bindConversationConnection("fp-uses", "acct-A"); // useCount = 1
    bindConversationConnection("fp-uses", "acct-A"); // useCount = 2
    await flushFingerprintBindings();

    // Simulate restart
    resetFingerprintBindings();
    await hydrateFingerprintBindings();

    expect(getStickyBindingInfo("fp-uses")).toMatchObject({
      connectionId: "acct-A",
      useCount: 2,
    });
    // With maxUses=3, useCount=2 is still below limit -> stays pinned
    expect(getStickyConnection("fp-uses", { maxUses: 3 })).toBe("acct-A");
    // Next bind increments to useCount=3
    bindConversationConnection("fp-uses", "acct-A");
    expect(getStickyBindingInfo("fp-uses")?.useCount).toBe(3);
    // Now at limit (3 >= 3) -> rotates (returns null and deletes persisted binding)
    expect(getStickyConnection("fp-uses", { maxUses: 3 })).toBeNull();
    await flushFingerprintBindings();

    resetFingerprintBindings();
    await hydrateFingerprintBindings();
    expect(getStickyConnection("fp-uses")).toBeNull();
  });

  it("persists sweepFingerprintBindings LRU evictions and flushFingerprintBindingsSync writes on shutdown", async () => {
    const baseNow = 1_760_000_000_000;
    const nowSpy = vi.spyOn(Date, "now");
    try {
      const store = createStickyBindingsStore(dbAdapter);
      // Long debounce so writes stay buffered until sync flush
      setFingerprintPersistence(store, { flushDebounceMs: 60_000 });

      for (let i = 0; i < 4; i++) {
        nowSpy.mockReturnValue(baseNow + i * 1000);
        bindConversationConnection(`fp-lru-${i}`, `acct-${i}`);
      }
      // Synchronous shutdown flush persists buffered writes immediately
      expect(flushFingerprintBindingsSync()).toBe(true);
      expect(dbAdapter.all(`SELECT fingerprint FROM stickyBindings`).length).toBe(4);

      // Sweep down to LRU cap of 2 -> evicts fp-lru-0 and fp-lru-1
      nowSpy.mockReturnValue(baseNow + 5000);
      sweepFingerprintBindings(baseNow + 5000, 2);
      await flushFingerprintBindings();

      resetFingerprintBindings();
      await hydrateFingerprintBindings(baseNow + 5000);
      expect(getStickyConnection("fp-lru-0")).toBeNull();
      expect(getStickyConnection("fp-lru-1")).toBeNull();
      expect(getStickyConnection("fp-lru-2")).toBe("acct-2");
      expect(getStickyConnection("fp-lru-3")).toBe("acct-3");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("fails open gracefully when no DB adapter is configured or DB throws", async () => {
    // 1. No adapter configured: all operations succeed in-memory without error
    setFingerprintPersistence(null);
    expect(await hydrateFingerprintBindings()).toMatchObject({ hydrated: 0, skipped: true });
    bindConversationConnection("fp-mem-only", "acct-mem");
    expect(getStickyConnection("fp-mem-only")).toBe("acct-mem");
    expect(await flushFingerprintBindings()).toMatchObject({ flushed: false });
    expect(flushFingerprintBindingsSync()).toBe(false);

    // 2. Broken adapter that throws on every method: still fail-open
    const brokenStore = {
      loadActive: vi.fn(async () => { throw new Error("SQLITE_BUSY"); }),
      flushBatch: vi.fn(async () => { throw new Error("SQLITE_READONLY"); }),
      flushBatchSync: vi.fn(() => { throw new Error("SQLITE_CORRUPT"); }),
    };
    resetFingerprintBindings();
    setFingerprintPersistence(brokenStore, { flushDebounceMs: 5 });

    const hydrateRes = await hydrateFingerprintBindings();
    expect(hydrateRes.hydrated).toBe(0);
    expect(hydrateRes.error).toBeInstanceOf(Error);

    bindConversationConnection("fp-broken-db", "acct-live");
    expect(getStickyConnection("fp-broken-db")).toBe("acct-live");
    await expect(flushFingerprintBindings()).resolves.toMatchObject({ flushed: false });
    bindConversationConnection("fp-broken-db-2", "acct-live-2");
    expect(flushFingerprintBindingsSync()).toBe(false);
    expect(getStickyConnection("fp-broken-db-2")).toBe("acct-live-2");
  });
});
