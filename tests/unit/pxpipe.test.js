import { describe, expect, it, vi } from "vitest";
import {
  compressWithPxpipe,
  formatPxpipeLog,
  estimatePromptTokens,
  resolveTimeoutMs,
  DEFAULT_COLLAPSE_HIGH_WATER_TOKENS,
  DEFAULT_TIMEOUT_MS,
  MAX_DYNAMIC_TIMEOUT_MS,
} from "../../open-sse/rtk/pxpipe.js";

const bigText = "x".repeat(30000);
const claudeBody = () => ({
  model: "claude-fable-5",
  max_tokens: 100,
  messages: [{ role: "user", content: bigText }],
});

// A transform double mimicking pxpipe-proxy/transform's contract.
const appliedTransform = (outBody) => async () => ({
  applied: true,
  reason: "applied",
  body: new TextEncoder().encode(JSON.stringify(outBody)),
  info: { compressedChars: 25000, imageCount: 2, imageBytes: 5000, imagePixels: 1500000 },
  cache: { ownsCacheControl: true, markerCount: 1 },
});

describe("compressWithPxpipe gates", () => {
  it("skips when disabled", async () => {
    const { body, summary } = await compressWithPxpipe(claudeBody(), { enabled: false });
    expect(body).toBeNull();
    expect(summary.reason).toBe("disabled");
  });

  it("skips when transform is unavailable (not installed)", async () => {
    const { body, summary } = await compressWithPxpipe(claudeBody(), { enabled: true, format: "claude", transform: null });
    expect(body).toBeNull();
    expect(summary.reason).toBe("not_installed");
  });

  it("skips unsupported formats", async () => {
    const transform = vi.fn();
    const { body, summary } = await compressWithPxpipe(claudeBody(), { enabled: true, format: "ollama", transform });
    expect(body).toBeNull();
    expect(summary.reason).toBe("unsupported_format");
    expect(transform).not.toHaveBeenCalled();
  });

  it("dispatches antigravity, gemini, and openai formats and honors package token metrics", async () => {
    for (const fmt of ["antigravity", "gemini", "gemini-cli", "openai", "openai-responses"]) {
      const seen = [];
      const out = { request: { contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data: "abc" } }] }] } };
      const transform = async (input) => {
        seen.push(input);
        return {
          applied: true,
          reason: "applied",
          body: new TextEncoder().encode(JSON.stringify(out)),
          info: {
            compressed: true,
            compressedChars: 24000,
            imageCount: 1,
            imageBytes: 1234,
            imageTokens: 1078,
            baselineImagedTokens: 6000,
            nativeInjectedTokens: 40,
          },
          cache: { ownsCacheControl: false, markerCount: 0 },
        };
      };
      const { body, summary } = await compressWithPxpipe(claudeBody(), {
        enabled: true,
        format: fmt,
        model: fmt === "openai" ? "gpt-5.6-sol" : "gemini-4-hydrogen-high",
        minChars: 1000,
        transform,
      });
      expect(seen).toHaveLength(1);
      expect(seen[0].format).toBe(fmt);
      expect(body).toEqual(out);
      expect(summary.applied).toBe(true);
      expect(summary.tokensBeforeEst).toBeGreaterThan(summary.tokensAfterEst);
      expect(summary.tokensAfterEst).toBe(Math.round((summary.originalChars - 24000) / 4) + 1078 + 40);
    }
  });

  it("bypasses small prompts below minChars", async () => {
    const transform = vi.fn();
    const small = { model: "claude-fable-5", messages: [{ role: "user", content: "hi" }] };
    const { body, summary } = await compressWithPxpipe(small, { enabled: true, format: "claude", minChars: 25000, transform });
    expect(body).toBeNull();
    expect(summary.reason).toBe("below_threshold");
    expect(transform).not.toHaveBeenCalled();
  });

  it("applies the transform and reports savings", async () => {
    const compressed = { model: "claude-fable-5", messages: [{ role: "user", content: "imaged" }] };
    const { body, summary } = await compressWithPxpipe(claudeBody(), {
      enabled: true, format: "claude", minChars: 1000, transform: appliedTransform(compressed),
    });
    expect(body).toEqual(compressed);
    expect(summary.applied).toBe(true);
    expect(summary.imageCount).toBe(2);
    expect(summary.tokensBeforeEst).toBeGreaterThan(summary.tokensAfterEst);
    expect(summary.savedPct).toBeGreaterThan(0);
    expect(formatPxpipeLog(summary)).toContain("2 image(s)");
  });

  it("passes through when the transform declines (not_profitable)", async () => {
    const transform = async () => ({ applied: false, reason: "not_profitable", body: new Uint8Array(), info: {} });
    const { body, summary } = await compressWithPxpipe(claudeBody(), {
      enabled: true, format: "claude", minChars: 1000, transform,
    });
    expect(body).toBeNull();
    expect(summary.reason).toBe("not_profitable");
  });

  it("fails open when the transform throws", async () => {
    const transform = async () => { throw new Error("boom"); };
    const { body, summary } = await compressWithPxpipe(claudeBody(), {
      enabled: true, format: "claude", minChars: 1000, transform,
    });
    expect(body).toBeNull();
    expect(summary.reason).toBe("transform_error");
    expect(summary.detail).toBe("boom");
  });

  it("fails open on timeout", async () => {
    const transform = () => new Promise(() => {}); // never resolves
    const { body, summary } = await compressWithPxpipe(claudeBody(), {
      enabled: true, format: "claude", minChars: 1000, timeoutMs: 50, transform,
    });
    expect(body).toBeNull();
    expect(summary.reason).toBe("timeout");
  });

  it("does not log skipped requests as savings", () => {
    expect(formatPxpipeLog({ applied: false, reason: "below_threshold" })).toBeNull();
    expect(formatPxpipeLog(null)).toBeNull();
  });
});

describe("pxpipe integration wiring (0.5.111)", () => {
  it("chat.js passes the pxpipe transform + event hook to both chatCore calls", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync("src/sse/handlers/chat.js", "utf8");
    // Loaded lazily and only when enabled (fail-open when not installed).
    // resolvePxpipeTransform configures the model allowlist then loads the transform.
    expect(src).toMatch(/pxpipeTransform: await resolvePxpipeTransform\(settings\)/);
    expect(src).toMatch(/onPxpipeEvent: appendPxpipeEvent/);
    // Both the primary and fallback handleChatCore calls must be wired.
    const occurrences = src.match(/pxpipeTransform:/g) || [];
    expect(occurrences.length).toBeGreaterThanOrEqual(2);
  });

  it("chatCore runs pxpipe last in the token-saver block and threads the summary", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync("open-sse/handlers/chatCore.js", "utf8");
    expect(src).toMatch(/compressWithPxpipe\(translatedBody/);
    // Threaded to the request-detail log via sharedCtx.
    expect(src).toMatch(/pxpipe: pxpipeSummary/);
  });

  it("settings default pxpipe off with a sane threshold", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync("src/lib/db/repos/settingsRepo.js", "utf8");
    expect(src).toMatch(/pxpipeEnabled: false/);
    expect(src).toMatch(/pxpipeMinChars: 25000/);
  });
});

describe("pxpipe model allowlist (0.5.112 fix — feature was inert without it)", () => {
  it("chat.js configures the allowlist before loading the transform", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync("src/sse/handlers/chat.js", "utf8");
    // Without this, pxpipe-proxy images ONLY claude-fable-5 and real traffic
    // (claude-opus-4-8, …) returns unsupported_model — the feature does nothing.
    expect(src).toMatch(/configurePxpipeModels\(settings\.pxpipeModels\)/);
    expect(src).toMatch(/resolvePxpipeTransform\(settings\)/);
  });

  it("settings default the allowlist to vision-capable Claude bases", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync("src/lib/db/repos/settingsRepo.js", "utf8");
    expect(src).toMatch(/pxpipeModels:\s*\[/);
    expect(src).toMatch(/claude-opus-4/);
  });

  it("settings default the allowlist to vision-capable Claude and Gemini bases", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync("src/lib/db/repos/settingsRepo.js", "utf8");
    expect(src).toMatch(/pxpipeModels:\s*\[[^\]]*"gemini"/);
  });

  it("the loader exposes configureModelBases + install exposes format entrypoints", async () => {
    const loader = await import("@/lib/pxpipe/loader.js");
    const install = await import("@/lib/pxpipe/install.js");
    expect(typeof loader.configureModelBases).toBe("function");
    expect(typeof install.applicabilityEntry).toBe("function");
    expect(typeof install.googleEntry).toBe("function");
    expect(typeof install.openaiEntry).toBe("function");
    // configureModelBases must not throw when the package isn't loadable.
    await loader.configureModelBases(["claude-opus-4", "gemini"]);
  });
});

describe("pxpipe live package multi-format integration", () => {
  it("compresses an Antigravity Gemini 4 request envelope when pxpipe-proxy is installed", async () => {
    const install = await import("@/lib/pxpipe/install.js");
    if (!install.getInstallInfo().installed) return;

    const loader = await import("@/lib/pxpipe/loader.js");
    await loader.configureModelBases(["gemini", "claude-opus-5-5"]);
    const transform = await loader.getTransform();
    expect(typeof transform).toBe("function");

    const bigSystem = Array.from({ length: 320 }, (_, i) =>
      `Rule ${i}: Always verify schema invariants, handle pagination cursors, and emit structured diagnostics.`
    ).join("\n");
    const agyBody = {
      project: "test-proj",
      model: "gemini-4-hydrogen-high",
      request: {
        systemInstruction: { parts: [{ text: bigSystem }] },
        contents: [{ role: "user", parts: [{ text: "Summarize rule 42." }] }],
      },
    };

    const { body, summary } = await compressWithPxpipe(agyBody, {
      enabled: true,
      format: "antigravity",
      model: "gemini-4-hydrogen-high",
      minChars: 1000,
      transform,
    });
    expect(summary.applied).toBe(true);
    expect(summary.imageCount).toBeGreaterThanOrEqual(1);
    expect(summary.tokensAfterEst).toBeLessThan(summary.tokensBeforeEst);
    const parts = body?.request?.contents?.[0]?.parts || [];
    expect(parts.some((p) => p?.inlineData?.mimeType === "image/png" && typeof p.inlineData.data === "string")).toBe(true);

    // Unmeasured model safely fails open without throwing.
    const unsupported = await compressWithPxpipe(agyBody, {
      enabled: true,
      format: "antigravity",
      model: "gemini-3.5-flash-lite",
      minChars: 1000,
      transform,
    });
    expect(unsupported.body).toBeNull();
    expect(unsupported.summary.reason).toBe("unsupported_model");
  });

  it("disables history collapse by default on implicit-prefix-cache formats (Gemini/Antigravity) to preserve prompt cache", async () => {
    const seen = [];
    const transform = vi.fn(async ({ format, options }) => {
      seen.push({ format, options });
      return {
        applied: true,
        reason: "applied",
        body: new TextEncoder().encode(JSON.stringify({ request: { contents: [] } })),
        info: {
          compressedChars: 25000,
          imageCount: 2,
          imageBytes: 5000,
          imagePixels: 1500000,
          imageTokens: 1000,
          baselineImagedTokens: 6000,
          nativeInjectedTokens: 40,
        },
        cache: { ownsCacheControl: false, markerCount: 0 },
      };
    });

    for (const fmt of ["gemini", "gemini-cli", "antigravity"]) {
      await compressWithPxpipe(claudeBody(), {
        enabled: true,
        format: fmt,
        model: "gemini-4-neon-high",
        minChars: 1000,
        transform,
      });
    }
    for (const fmt of ["claude", "openai", "openai-responses"]) {
      await compressWithPxpipe(claudeBody(), {
        enabled: true,
        format: fmt,
        model: fmt === "claude" ? "claude-fable-5" : "gpt-5.6-sol",
        minChars: 1000,
        transform,
      });
    }
    // Explicit override still honored
    await compressWithPxpipe(claudeBody(), {
      enabled: true,
      format: "antigravity",
      model: "gemini-4-neon-high",
      minChars: 1000,
      collapseHistory: true,
      transform,
    });

    expect(seen.slice(0, 3).map((s) => s.options)).toEqual([
      { minCompressChars: 1000, collapseHistory: false },
      { minCompressChars: 1000, collapseHistory: false },
      { minCompressChars: 1000, collapseHistory: false },
    ]);
    expect(seen.slice(3, 6).map((s) => s.options)).toEqual([
      { minCompressChars: 1000 },
      { minCompressChars: 1000 },
      { minCompressChars: 1000 },
    ]);
    expect(seen[6].options).toEqual({ minCompressChars: 1000, collapseHistory: true });
  });

  it("enables history collapse safety valve on implicit-prefix-cache formats when estimated prompt tokens exceed high-water threshold", async () => {
    const seen = [];
    const transform = vi.fn(async ({ format, options }) => {
      seen.push({ format, options });
      return {
        applied: true,
        reason: "applied",
        body: new TextEncoder().encode(JSON.stringify({ request: { contents: [] } })),
        info: {
          compressedChars: 25000,
          imageCount: 2,
          imageBytes: 5000,
          imagePixels: 1500000,
          imageTokens: 1000,
          baselineImagedTokens: 6000,
          nativeInjectedTokens: 40,
        },
        cache: { ownsCacheControl: false, markerCount: 0 },
      };
    });

    expect(DEFAULT_COLLAPSE_HIGH_WATER_TOKENS).toBe(900_000);

    // ~10k estimated tokens (~40k chars)
    const mediumBody = {
      model: "gemini-4-neon-high",
      request: {
        contents: [{ role: "user", parts: [{ text: "a".repeat(40_000) }] }],
      },
    };
    const est = estimatePromptTokens(mediumBody);
    expect(est).toBeGreaterThanOrEqual(9_500);
    expect(est).toBeLessThanOrEqual(11_000);

    // 1. Below custom high-water threshold (20k) -> collapseHistory: false
    const below = await compressWithPxpipe(mediumBody, {
      enabled: true,
      format: "antigravity",
      model: "gemini-4-neon-high",
      minChars: 1000,
      collapseHighWaterTokens: 20_000,
      transform,
    });
    expect(seen[0].options).toEqual({ minCompressChars: 1000, collapseHistory: false });
    expect(below.summary.collapseHistory).toBe(false);
    expect(below.summary.collapseHighWaterTriggered).toBe(false);

    // 2. Above custom high-water threshold (8k) -> safety valve engages
    const above = await compressWithPxpipe(mediumBody, {
      enabled: true,
      format: "antigravity",
      model: "gemini-4-neon-high",
      minChars: 1000,
      collapseHighWaterTokens: 8_000,
      transform,
    });
    expect(seen[1].options).toEqual({ minCompressChars: 1000, collapseHistory: true });
    expect(above.summary.collapseHistory).toBe(true);
    expect(above.summary.collapseHighWaterTriggered).toBe(true);

    // 3. Explicit collapseHistory: false ALWAYS overrides the safety valve
    const forcedOff = await compressWithPxpipe(mediumBody, {
      enabled: true,
      format: "antigravity",
      model: "gemini-4-neon-high",
      minChars: 1000,
      collapseHistory: false,
      collapseHighWaterTokens: 8_000,
      transform,
    });
    expect(seen[2].options).toEqual({ minCompressChars: 1000, collapseHistory: false });
    expect(forcedOff.summary.collapseHistory).toBe(false);
    expect(forcedOff.summary.collapseHighWaterTriggered).toBe(false);

    // 4. collapseHighWaterTokens: 0 disables the safety valve
    const valveDisabled = await compressWithPxpipe(mediumBody, {
      enabled: true,
      format: "antigravity",
      model: "gemini-4-neon-high",
      minChars: 1000,
      collapseHighWaterTokens: 0,
      transform,
    });
    expect(seen[3].options).toEqual({ minCompressChars: 1000, collapseHistory: false });
    expect(valveDisabled.summary.collapseHighWaterTriggered).toBe(false);

    // 5. Env var KROUTER_PXPIPE_COLLAPSE_HIGH_WATER_TOKENS configures threshold
    const prevEnv = process.env.KROUTER_PXPIPE_COLLAPSE_HIGH_WATER_TOKENS;
    try {
      process.env.KROUTER_PXPIPE_COLLAPSE_HIGH_WATER_TOKENS = "8000";
      const envTriggered = await compressWithPxpipe(mediumBody, {
        enabled: true,
        format: "gemini",
        model: "gemini-4-neon-high",
        minChars: 1000,
        transform,
      });
      expect(seen[4].options).toEqual({ minCompressChars: 1000, collapseHistory: true });
      expect(envTriggered.summary.collapseHighWaterTriggered).toBe(true);
    } finally {
      if (prevEnv === undefined) delete process.env.KROUTER_PXPIPE_COLLAPSE_HIGH_WATER_TOKENS;
      else process.env.KROUTER_PXPIPE_COLLAPSE_HIGH_WATER_TOKENS = prevEnv;
    }

    // 6. Base64 inlineData images do NOT falsely trip the high-water text-token valve
    const screenshotBody = {
      model: "gemini-4-neon-high",
      request: {
        contents: [
          {
            role: "user",
            parts: [
              { text: "Analyze these screenshots " + "z".repeat(4_000) },
              { inlineData: { mimeType: "image/png", data: "A".repeat(1_600_000) } },
            ],
          },
        ],
      },
    };
    expect(estimatePromptTokens(screenshotBody)).toBeLessThan(10_000);
    const imgRes = await compressWithPxpipe(screenshotBody, {
      enabled: true,
      format: "antigravity",
      model: "gemini-4-neon-high",
      minChars: 1000,
      transform,
    });
    expect(seen[5].options).toEqual({ minCompressChars: 1000, collapseHistory: false });
    expect(imgRes.summary.collapseHighWaterTriggered).toBe(false);

    // 7. Long 1.88M-char Gemini 4 session with compressible tool results + thoughtSignatures
    //    estimates post-compression tokens (~180k-200k), well below 900k -> no premature collapse.
    const toolContents = [];
    for (let i = 0; i < 30; i++) {
      toolContents.push({
        role: "model",
        parts: [{ functionCall: { name: "run_command", args: { cmd: `step ${i}` } }, thoughtSignature: "S".repeat(4_000) }],
      });
      toolContents.push({
        role: "user",
        parts: [{ functionResponse: { name: "run_command", response: { output: "x".repeat(50_000) } } }],
      });
    }
    toolContents.push({ role: "user", parts: [{ text: "q".repeat(260_000) }] });
    const longSessionBody = { model: "gemini-4-neon-high", request: { contents: toolContents } };
    const longEst = estimatePromptTokens(longSessionBody);
    expect(longEst).toBeGreaterThan(100_000);
    expect(longEst).toBeLessThan(220_000);
    const longRes = await compressWithPxpipe(longSessionBody, {
      enabled: true,
      format: "antigravity",
      model: "gemini-4-neon-high",
      minChars: 1000,
      transform,
    });
    expect(seen[6].options).toEqual({ minCompressChars: 1000, collapseHistory: false });
    expect(longRes.summary.collapseHighWaterTriggered).toBe(false);

    // 8. Exact-text tools (read_file / namespaced view_file) and >10-page tool results
    //    are NOT imaged in-place, so estimatePromptTokens keeps their raw text token cost.
    const exactToolBody = {
      request: {
        contents: [
          { role: "user", parts: [{ functionResponse: { name: "read_file", response: { content: "r".repeat(40_000) } } }] },
          { role: "user", parts: [{ functionResponse: { name: "mcp:view_file", response: { content: "v".repeat(40_000) } } }] },
          { role: "user", parts: [{ functionResponse: { name: "run_command", response: { output: "o".repeat(300_000) } } }] },
        ],
      },
    };
    expect(estimatePromptTokens(exactToolBody)).toBeGreaterThanOrEqual(90_000);
  });

  it("scales pxpipe timeout dynamically for large payloads while respecting explicit and env overrides", async () => {
    const prevEnv = process.env.KROUTER_PXPIPE_TIMEOUT_MS;
    try {
      delete process.env.KROUTER_PXPIPE_TIMEOUT_MS;

      // <= 500k chars -> base 15s
      expect(resolveTimeoutMs(100_000)).toBe(DEFAULT_TIMEOUT_MS);
      expect(resolveTimeoutMs(500_000)).toBe(DEFAULT_TIMEOUT_MS);

      // 1M, 2M, 3M chars scale up smoothly; 4M chars caps at 60s
      expect(resolveTimeoutMs(1_000_000)).toBe(22_500);
      expect(resolveTimeoutMs(2_000_000)).toBe(37_500);
      expect(resolveTimeoutMs(3_000_000)).toBe(52_500);
      expect(resolveTimeoutMs(4_000_000)).toBe(MAX_DYNAMIC_TIMEOUT_MS);

      // Default settingsRepo value (15000) still allows dynamic scaling on large payloads
      expect(resolveTimeoutMs(2_000_000, DEFAULT_TIMEOUT_MS)).toBe(37_500);

      // Explicit non-default caller timeoutMs always wins
      expect(resolveTimeoutMs(4_000_000, 50)).toBe(50);
      expect(resolveTimeoutMs(4_000_000, 25_000)).toBe(25_000);

      // KROUTER_PXPIPE_TIMEOUT_MS overrides default/dynamic scaling (including hard 15s cap)
      process.env.KROUTER_PXPIPE_TIMEOUT_MS = "15000";
      expect(resolveTimeoutMs(4_000_000)).toBe(15_000);
      expect(resolveTimeoutMs(4_000_000, DEFAULT_TIMEOUT_MS)).toBe(15_000);
      // Explicit non-default caller override still wins over env
      expect(resolveTimeoutMs(4_000_000, 50)).toBe(50);

      process.env.KROUTER_PXPIPE_TIMEOUT_MS = "45000";
      expect(resolveTimeoutMs(100_000)).toBe(45_000);
    } finally {
      if (prevEnv === undefined) delete process.env.KROUTER_PXPIPE_TIMEOUT_MS;
      else process.env.KROUTER_PXPIPE_TIMEOUT_MS = prevEnv;
    }

    // compressWithPxpipe surfaces the effective timeoutMs in timeout summaries
    const never = () => new Promise(() => {});
    const { body, summary } = await compressWithPxpipe(claudeBody(), {
      enabled: true,
      format: "claude",
      minChars: 1000,
      timeoutMs: 40,
      transform: never,
    });
    expect(body).toBeNull();
    expect(summary.reason).toBe("timeout");
    expect(summary.timeoutMs).toBe(40);
  });

  it("keeps Antigravity multi-turn prefix byte-identical across turns when pxpipe-proxy is installed", async () => {
    const install = await import("@/lib/pxpipe/install.js");
    if (!install.getInstallInfo().installed) return;
    const loader = await import("@/lib/pxpipe/loader.js");
    await loader.configureModelBases(["gemini"]);
    const transform = await loader.getTransform();

    const bigSystem = Array.from({ length: 320 }, (_, i) =>
      `Rule ${i}: Always preserve prompt prefix stability across multi-turn agent tool loops.`
    ).join("\n");
    const contents = [
      { role: "user", parts: [{ text: "Start investigating the issue." }] },
    ];
    let prevOut = null;

    for (let turn = 1; turn <= 12; turn++) {
      const agyBody = {
        project: "test-proj",
        model: "gemini-4-neon-high",
        userAgent: "antigravity",
        request: {
          systemInstruction: { parts: [{ text: bigSystem }] },
          contents: structuredClone(contents),
        },
      };
      const { body, summary } = await compressWithPxpipe(agyBody, {
        enabled: true,
        format: "antigravity",
        model: "gemini-4-neon-high",
        minChars: 1000,
        transform,
      });
      expect(summary.applied).toBe(true);
      if (prevOut) {
        expect(body.request.systemInstruction).toEqual(prevOut.request.systemInstruction);
        // Every prior turn in contents must remain byte-identical (strict append-only prefix).
        for (let i = 0; i < prevOut.request.contents.length; i++) {
          expect(body.request.contents[i]).toEqual(prevOut.request.contents[i]);
        }
      }
      prevOut = body;
      contents.push({
        role: "model",
        parts: [{ functionCall: { name: "run_command", args: { cmd: `step ${turn}` } }, thoughtSignature: `sig_${turn}` }],
      });
      contents.push({
        role: "user",
        parts: [{ functionResponse: { name: "run_command", response: { output: `step ${turn} output: ` + "x".repeat(6000) } } }],
      });
    }
  });
});
