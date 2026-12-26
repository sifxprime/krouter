import { describe, expect, it } from "vitest";
import "../translator/registerAll.js";
import {
  openaiToOpenAIResponsesRequest,
  openaiResponsesToOpenAIRequest,
} from "../../open-sse/translator/request/openai-responses.js";
import { convertResponsesApiFormat } from "../../open-sse/translator/helpers/responsesApiHelper.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { CodexExecutor } from "../../open-sse/executors/codex.js";

const chat = (extra = {}) => ({
  model: "gpt-5.4",
  messages: [{ role: "user", content: "hello" }],
  ...extra,
});

const responsesInput = (extra = {}) => ({
  model: "gpt-5.4",
  input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }],
  ...extra,
});

describe("OpenAI Chat -> Responses prompt_cache_key", () => {
  it("preserves explicit non-empty prompt_cache_key verbatim", () => {
    const out = openaiToOpenAIResponsesRequest("gpt-5.4", chat({ prompt_cache_key: "  Exact-Key_123  " }), true);
    expect(out.prompt_cache_key).toBe("  Exact-Key_123  ");
  });

  it("preserves explicit prompt_cache_key verbatim on the input[] pass-through path", () => {
    const body = responsesInput({ prompt_cache_key: "resp-key-abc" });
    const out = openaiToOpenAIResponsesRequest("gpt-5.4", body, true);
    expect(out.prompt_cache_key).toBe("resp-key-abc");
    expect(body.prompt_cache_key).toBe("resp-key-abc");
  });

  it("prefers explicit prompt_cache_key over session_id and conversation_id", () => {
    const out = openaiToOpenAIResponsesRequest("gpt-5.4", chat({
      prompt_cache_key: "explicit-key",
      session_id: "sess-1",
      conversation_id: "conv-1",
      metadata: { session_id: "meta-sess-1" },
    }), true);
    expect(out.prompt_cache_key).toBe("explicit-key");
  });

  it("falls back to session_id, conversation_id, and metadata session ids in priority order", () => {
    expect(
      openaiToOpenAIResponsesRequest("gpt-5.4", chat({ session_id: " sess-1 ", conversation_id: "conv-1" }), true).prompt_cache_key
    ).toBe("sess-1");

    expect(
      openaiToOpenAIResponsesRequest("gpt-5.4", chat({ conversation_id: "conv-2", metadata: { session_id: "meta-1" } }), true).prompt_cache_key
    ).toBe("conv-2");

    expect(
      openaiToOpenAIResponsesRequest("gpt-5.4", chat({ metadata: { session_id: "meta-sess-3", conversation_id: "meta-conv-3" } }), true).prompt_cache_key
    ).toBe("meta-sess-3");

    expect(
      openaiToOpenAIResponsesRequest("gpt-5.4", chat({ metadata: { conversation_id: "meta-conv-4" } }), true).prompt_cache_key
    ).toBe("meta-conv-4");
  });

  it("falls back to session_id when prompt_cache_key is empty or invalid", () => {
    const out = openaiToOpenAIResponsesRequest("gpt-5.4", chat({
      prompt_cache_key: "   ",
      session_id: "fallback-sess",
    }), true);
    expect(out.prompt_cache_key).toBe("fallback-sess");
  });

  it("ignores overlong (>256 chars) fallback session ids", () => {
    const out = openaiToOpenAIResponsesRequest("gpt-5.4", chat({
      session_id: "a".repeat(257),
    }), true);
    expect(out).not.toHaveProperty("prompt_cache_key");
  });

  it("omits prompt_cache_key when absent or invalid on messages path", () => {
    expect(openaiToOpenAIResponsesRequest("gpt-5.4", chat(), true)).not.toHaveProperty("prompt_cache_key");
    for (const invalid of ["", "   ", null, 123, {}, []]) {
      const out = openaiToOpenAIResponsesRequest("gpt-5.4", chat({ prompt_cache_key: invalid }), true);
      expect(out).not.toHaveProperty("prompt_cache_key");
    }
  });

  it("omits invalid prompt_cache_key on input[] pass-through path without mutating input body", () => {
    for (const invalid of ["", "   ", null, 123]) {
      const body = responsesInput({ prompt_cache_key: invalid });
      const out = openaiToOpenAIResponsesRequest("gpt-5.4", body, true);
      expect(out).not.toHaveProperty("prompt_cache_key");
      expect(body.prompt_cache_key).toBe(invalid);
    }
  });
});

describe("OpenAI Chat -> Responses prompt_cache_retention", () => {
  it("preserves non-empty prompt_cache_retention on both messages and input[] paths", () => {
    expect(
      openaiToOpenAIResponsesRequest("gpt-5.4", chat({ prompt_cache_retention: "24h" }), true).prompt_cache_retention
    ).toBe("24h");
    expect(
      openaiToOpenAIResponsesRequest("gpt-5.4", responsesInput({ prompt_cache_retention: "in_memory" }), true).prompt_cache_retention
    ).toBe("in_memory");
  });

  it("omits absent or invalid prompt_cache_retention on both paths", () => {
    expect(openaiToOpenAIResponsesRequest("gpt-5.4", chat(), true)).not.toHaveProperty("prompt_cache_retention");
    for (const invalid of ["", "   ", null, 42]) {
      expect(
        openaiToOpenAIResponsesRequest("gpt-5.4", chat({ prompt_cache_retention: invalid }), true)
      ).not.toHaveProperty("prompt_cache_retention");
      expect(
        openaiToOpenAIResponsesRequest("gpt-5.4", responsesInput({ prompt_cache_retention: invalid }), true)
      ).not.toHaveProperty("prompt_cache_retention");
    }
  });
});

describe("Pipeline integration and non-OpenAI safety", () => {
  it("forwards prompt_cache_key and prompt_cache_retention through translateRequest", () => {
    const out = translateRequest(
      FORMATS.OPENAI,
      FORMATS.OPENAI_RESPONSES,
      "gpt-5.4",
      chat({ prompt_cache_key: "pipe-key-1", prompt_cache_retention: "24h" }),
      true,
      {},
      "openai-compatible-responses-test"
    );
    expect(out.prompt_cache_key).toBe("pipe-key-1");
    expect(out.prompt_cache_retention).toBe("24h");
  });

  it("CodexExecutor preserves explicit prompt_cache_key and strips unsupported prompt_cache_retention", () => {
    const translated = openaiToOpenAIResponsesRequest(
      "gpt-5.4",
      chat({ prompt_cache_key: "codex-key-1", prompt_cache_retention: "24h" }),
      true
    );
    const executor = new CodexExecutor();
    const wire = executor.transformRequest("gpt-5.4", translated, true, {});
    expect(wire.prompt_cache_key).toBe("codex-key-1");
    expect(wire).not.toHaveProperty("prompt_cache_retention");
  });

  it("still strips prompt_cache_key when converting Responses -> Chat Completions", () => {
    const body = responsesInput({ prompt_cache_key: "strip-me" });
    expect(openaiResponsesToOpenAIRequest("gpt-4o", body, true)).not.toHaveProperty("prompt_cache_key");
    expect(convertResponsesApiFormat(body)).not.toHaveProperty("prompt_cache_key");
  });
});
