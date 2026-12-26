// Tests for 0.5.32 cache preservation + cross-account stickiness.
//
// Three units under test:
//   1. generateConversationFingerprint  — same input → same fingerprint
//      regardless of connectionId, different from generateSessionId(...,
//      {connectionId})
//   2. bindConversationConnection + getStickyConnection — round-trip and TTL
//   3. prepareClaudeRequest(..., preserveCacheControl=true) — cache_control
//      markers survive byte-for-byte when the flag is set
import { describe, expect, it, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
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
} from "../../open-sse/services/sessionManager.js";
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
