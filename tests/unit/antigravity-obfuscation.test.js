// Tests for antigravityObfuscation (0.5.29).
import { describe, expect, it, beforeEach } from "vitest";
import {
  obfuscateSensitiveWords,
  obfuscateBodyStrings,
  obfuscateGeminiContents,
  setAntigravitySensitiveWords,
  getAntigravitySensitiveWords,
} from "../../open-sse/services/antigravityObfuscation.js";

const ZWJ = "‍";

describe("obfuscateSensitiveWords", () => {
  beforeEach(() => setAntigravitySensitiveWords([]));

  it("inserts ZWJ after first char of a sensitive word", () => {
    setAntigravitySensitiveWords(["claude-code"]);
    expect(obfuscateSensitiveWords("running on claude-code now")).toBe(`running on c${ZWJ}laude-code now`);
  });

  it("is case-insensitive in matching but preserves original case", () => {
    setAntigravitySensitiveWords(["cursor"]);
    expect(obfuscateSensitiveWords("Cursor IDE")).toBe(`C${ZWJ}ursor IDE`);
    expect(obfuscateSensitiveWords("CURSOR")).toBe(`C${ZWJ}URSOR`);
  });

  it("obfuscates every occurrence", () => {
    setAntigravitySensitiveWords(["cursor"]);
    const out = obfuscateSensitiveWords("cursor + cursor + cursor");
    expect(out.match(new RegExp(`c${ZWJ}ursor`, "g")).length).toBe(3);
  });

  it("ignores single-char words gracefully", () => {
    setAntigravitySensitiveWords(["a"]);
    expect(obfuscateSensitiveWords("a quick test")).toBe("a quick test");
  });

  it("returns the input unchanged when no words configured", () => {
    setAntigravitySensitiveWords([]);
    // Defaults restored — should obfuscate "claude-code" anyway via default list
    const out = obfuscateSensitiveWords("foo");
    expect(out).toBe("foo");
  });

  it("default word list includes common ones", () => {
    setAntigravitySensitiveWords([]); // restore defaults
    const defaults = getAntigravitySensitiveWords();
    expect(defaults).toContain("claude-code");
    expect(defaults).toContain("cursor");
    expect(defaults).toContain("opencode");
  });

  it("handles non-string input gracefully", () => {
    expect(obfuscateSensitiveWords(null)).toBeNull();
    expect(obfuscateSensitiveWords(undefined)).toBeUndefined();
    expect(obfuscateSensitiveWords(123)).toBe(123);
  });

  it("respects word boundaries and does not corrupt substrings or identifiers", () => {
    setAntigravitySensitiveWords([]);
    expect(obfuscateSensitiveWords("decline incline recline")).toBe("decline incline recline");
    expect(obfuscateSensitiveWords("raider precursor cursor_id get_cursor")).toBe(
      "raider precursor cursor_id get_cursor"
    );
  });

  it("does not inject ZWJ into file paths", () => {
    setAntigravitySensitiveWords([]);
    expect(obfuscateSensitiveWords("/home/saren/projects/krouter/open-sse")).toBe(
      "/home/saren/projects/krouter/open-sse"
    );
    expect(obfuscateSensitiveWords("C:\\Users\\cursor\\app")).toBe("C:\\Users\\cursor\\app");
  });
});

describe("obfuscateBodyStrings — recursive walk", () => {
  beforeEach(() => setAntigravitySensitiveWords(["cursor"]));

  it("walks arrays of strings", () => {
    const out = obfuscateBodyStrings(["hello cursor", "no match"]);
    expect(out[0]).toBe(`hello c${ZWJ}ursor`);
    expect(out[1]).toBe("no match");
  });

  it("walks nested objects", () => {
    const body = { messages: [{ role: "user", content: "I'm using cursor" }] };
    const out = obfuscateBodyStrings(body);
    expect(out.messages[0].content).toBe(`I'm using c${ZWJ}ursor`);
  });

  it("never mutates the input", () => {
    const orig = { x: "use cursor here" };
    const _out = obfuscateBodyStrings(orig);
    expect(orig.x).toBe("use cursor here");
  });

  it("respects maxDepth", () => {
    const deep = { a: { b: { c: { d: "deep cursor here" } } } };
    const out = obfuscateBodyStrings(deep, 2);
    // At depth 2, the inner "cursor" is NOT obfuscated
    expect(out.a.b.c.d).toBe("deep cursor here");
  });

  it("passes through primitives unchanged", () => {
    expect(obfuscateBodyStrings(42)).toBe(42);
    expect(obfuscateBodyStrings(null)).toBe(null);
    expect(obfuscateBodyStrings(true)).toBe(true);
  });

  it("never mutates base64 thought signatures even when they contain sensitive substrings", () => {
    setAntigravitySensitiveWords([]);
    const sig = "4PbNOfc+HEcLInegZMqNiMClJ";
    const body = {
      contents: [
        {
          role: "model",
          parts: [
            { text: "Using cline here", thoughtSignature: sig },
            { text: "snake", thought_signature: sig },
            { text: "legacy", signature: sig },
          ],
        },
      ],
    };
    const out = obfuscateBodyStrings(body);
    expect(out.contents[0].parts[0].text).toBe(`Using c${ZWJ}line here`);
    expect(out.contents[0].parts[0].thoughtSignature).toBe(sig);
    expect(out.contents[0].parts[1].thought_signature).toBe(sig);
    expect(out.contents[0].parts[2].signature).toBe(sig);
  });

  it("skips structured protocol subtrees like functionCall, functionResponse, and fileData", () => {
    setAntigravitySensitiveWords([]);
    const body = {
      functionCall: { id: "cursor", name: "cursor", args: { query: "use cline" } },
      functionResponse: { id: "cline", name: "cursor", response: { output: "cursor" } },
      fileData: { fileUri: "https://example.com/cursor", mimeType: "text/plain" },
      text: "Using cursor here",
    };
    const out = obfuscateBodyStrings(body);
    expect(out.functionCall).toEqual(body.functionCall);
    expect(out.functionResponse).toEqual(body.functionResponse);
    expect(out.fileData).toEqual(body.fileData);
    expect(out.text).toBe(`Using c${ZWJ}ursor here`);
  });
});

describe("obfuscateGeminiContents — allowlist part.text", () => {
  beforeEach(() => setAntigravitySensitiveWords([]));

  it("only obfuscates standalone words in part.text and leaves all other fields untouched", () => {
    const sig = "4PbNOfc+HEcLInegZMqNiMClJ";
    const contents = [
      {
        role: "user",
        parts: [
          { text: "Using cursor in /home/saren/projects/krouter to decline bugs" },
          { fileData: { fileUri: "gs://bucket/cursor", mimeType: "text/plain" } },
        ],
      },
      {
        role: "model",
        parts: [
          {
            text: "Checking cline",
            thoughtSignature: sig,
            unknownOpaqueField: "cursor cline aider",
          },
          {
            functionCall: { id: "call_cursor", name: "cursor", args: { path: "cline" } },
            thoughtSignature: sig,
          },
        ],
      },
    ];
    const out = obfuscateGeminiContents(contents);
    expect(out[0].parts[0].text).toBe(
      `Using c${ZWJ}ursor in /home/saren/projects/krouter to decline bugs`
    );
    expect(out[0].parts[1]).toBe(contents[0].parts[1]);
    expect(out[1].parts[0].text).toBe(`Checking c${ZWJ}line`);
    expect(out[1].parts[0].thoughtSignature).toBe(sig);
    expect(out[1].parts[0].unknownOpaqueField).toBe("cursor cline aider");
    expect(out[1].parts[1]).toBe(contents[1].parts[1]);
    // Never mutates input
    expect(contents[0].parts[0].text).toBe(
      "Using cursor in /home/saren/projects/krouter to decline bugs"
    );
  });
});
