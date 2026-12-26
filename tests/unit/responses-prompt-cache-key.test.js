import { describe, expect, it, vi } from "vitest";

vi.mock("../../open-sse/utils/proxyFetch.js", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, proxyAwareFetch: vi.fn() };
});

import "../translator/registerAll.js";
import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";
import {
  openaiToOpenAIResponsesRequest,
  openaiResponsesToOpenAIRequest,
} from "../../open-sse/translator/request/openai-responses.js";
import { convertResponsesApiFormat } from "../../open-sse/translator/helpers/responsesApiHelper.js";
import { stripUnsupportedParams } from "../../open-sse/translator/helpers/paramSupport.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { CodexExecutor } from "../../open-sse/executors/codex.js";
import { GithubExecutor } from "../../open-sse/executors/github.js";
import {
  OpenCodeGoExecutor,
  OPENCODE_GO_SESSION_HEADER,
  openCodeGoSessionId,
  toOpenCodeGoResponsesBody,
} from "../../open-sse/executors/opencode-go.js";
import { OpenCodeExecutor } from "../../open-sse/executors/opencode.js";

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
  it("trims explicit non-empty prompt_cache_key within 256 chars", () => {
    const out = openaiToOpenAIResponsesRequest("gpt-5.4", chat({ prompt_cache_key: "  Exact-Key_123  " }), true);
    expect(out.prompt_cache_key).toBe("Exact-Key_123");
    const exact256 = "k".repeat(256);
    expect(openaiToOpenAIResponsesRequest("gpt-5.4", chat({ prompt_cache_key: ` ${exact256} ` }), true).prompt_cache_key).toBe(exact256);
  });

  it("trims explicit prompt_cache_key on the input[] pass-through path without mutating input body", () => {
    const body = responsesInput({ prompt_cache_key: "  resp-key-abc  " });
    const out = openaiToOpenAIResponsesRequest("gpt-5.4", body, true);
    expect(out.prompt_cache_key).toBe("resp-key-abc");
    expect(body.prompt_cache_key).toBe("  resp-key-abc  ");
  });

  it("falls through to fallback candidates when explicit prompt_cache_key exceeds 256 chars", () => {
    const overlong = "x".repeat(257);
    const out = openaiToOpenAIResponsesRequest("gpt-5.4", chat({
      prompt_cache_key: overlong,
      session_id: "fallback-sess-257",
    }), true);
    expect(out.prompt_cache_key).toBe("fallback-sess-257");

    const noFallback = openaiToOpenAIResponsesRequest("gpt-5.4", responsesInput({
      prompt_cache_key: overlong,
    }), true);
    expect(noFallback).not.toHaveProperty("prompt_cache_key");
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
  it("trims and preserves allowlisted prompt_cache_retention values on both messages and input[] paths", () => {
    expect(
      openaiToOpenAIResponsesRequest("gpt-5.4", chat({ prompt_cache_retention: "  24h  " }), true).prompt_cache_retention
    ).toBe("24h");
    expect(
      openaiToOpenAIResponsesRequest("gpt-5.4", responsesInput({ prompt_cache_retention: " in_memory " }), true).prompt_cache_retention
    ).toBe("in_memory");
  });

  it("omits absent, invalid, or non-allowlisted prompt_cache_retention on both paths", () => {
    expect(openaiToOpenAIResponsesRequest("gpt-5.4", chat(), true)).not.toHaveProperty("prompt_cache_retention");
    for (const invalid of ["", "   ", null, 42, "1h", "7d", "24H", "IN_MEMORY", "forever"]) {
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

  it("strips prompt_cache_key and prompt_cache_retention when converting Responses -> Chat Completions", () => {
    const body = responsesInput({ prompt_cache_key: "strip-me", prompt_cache_retention: "24h" });
    const translated = openaiResponsesToOpenAIRequest("gpt-4o", body, true);
    expect(translated).not.toHaveProperty("prompt_cache_key");
    expect(translated).not.toHaveProperty("prompt_cache_retention");
    const converted = convertResponsesApiFormat(body);
    expect(converted).not.toHaveProperty("prompt_cache_key");
    expect(converted).not.toHaveProperty("prompt_cache_retention");
  });

  it("GithubExecutor.executeWithResponsesEndpoint strips prompt_cache_retention while keeping prompt_cache_key", async () => {
    const exec = new GithubExecutor();
    let sentBody = null;
    proxyAwareFetch.mockReset();
    proxyAwareFetch.mockImplementation(async (_url, init) => {
      sentBody = JSON.parse(init.body);
      return new Response("{}", { status: 400, headers: { "Content-Type": "application/json" } });
    });
    const result = await exec.executeWithResponsesEndpoint({
      model: "gpt-5.4",
      body: chat({ prompt_cache_key: "gh-key-1", prompt_cache_retention: "24h" }),
      stream: true,
      credentials: { apiKey: "test-token" },
    });
    expect(sentBody.prompt_cache_key).toBe("gh-key-1");
    expect(sentBody).not.toHaveProperty("prompt_cache_retention");
    expect(result.transformedBody).not.toHaveProperty("prompt_cache_retention");
  });

  it("opencode-go and opencode Responses bodies strip prompt_cache_key and prompt_cache_retention", () => {
    const goWire = toOpenCodeGoResponsesBody(
      "gpt-5.4",
      chat({ prompt_cache_key: "go-key-1", session_id: "sess-1", prompt_cache_retention: "24h" }),
      true,
      {}
    );
    expect(goWire).not.toHaveProperty("prompt_cache_key");
    expect(goWire).not.toHaveProperty("prompt_cache_retention");

    const ocExec = new OpenCodeExecutor();
    const ocWire = ocExec.transformRequest(
      "muse-spark-1.2-contributor-free",
      chat({ prompt_cache_key: "oc-key-1", session_id: "sess-2", prompt_cache_retention: "in_memory" }),
      true,
      {}
    );
    expect(ocWire).not.toHaveProperty("prompt_cache_key");
    expect(ocWire).not.toHaveProperty("prompt_cache_retention");
  });

  it("paramSupport strips prompt_cache_key and prompt_cache_retention for perplexity-agent", () => {
    const body = {
      model: "sonar-pro",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      prompt_cache_key: "pplx-key",
      prompt_cache_retention: "24h",
    };
    stripUnsupportedParams("perplexity-agent", "sonar-pro", body);
    expect(body).not.toHaveProperty("prompt_cache_key");
    expect(body).not.toHaveProperty("prompt_cache_retention");
  });

  it("OpenCodeGoExecutor.prepareRequestCredentials seeds session from clientBody.prompt_cache_key when translated body lacks it", () => {
    const exec = new OpenCodeGoExecutor();
    const clientBody = responsesInput({ prompt_cache_key: "client-thread-42" });
    const translatedBody = openaiResponsesToOpenAIRequest("gpt-5.4", clientBody, true);
    expect(translatedBody).not.toHaveProperty("prompt_cache_key");

    const creds = exec.prepareRequestCredentials({
      body: translatedBody,
      clientBody,
      credentials: { connectionId: "conn-1" },
      clientTool: "codex",
    });
    const headers = exec.buildHeaders(creds, true, null, "gpt-5.4");
    const expected = openCodeGoSessionId({
      credentials: { connectionId: "conn-1" },
      body: clientBody,
      clientTool: "codex",
    });
    expect(headers[OPENCODE_GO_SESSION_HEADER]).toBe(expected);
  });

  it("OpenCodeExecutor.prepareRequestCredentials preserves prompt_cache_key session affinity from clientBody when translated body lacks it", () => {
    const exec = new OpenCodeExecutor();
    const clientBodyA = responsesInput({ prompt_cache_key: "oc-client-thread-a" });
    const clientBodyB = responsesInput({ prompt_cache_key: "oc-client-thread-b" });
    const translatedA = openaiResponsesToOpenAIRequest("muse-spark-1.2-contributor-free", clientBodyA, true);
    const translatedB = openaiResponsesToOpenAIRequest("muse-spark-1.2-contributor-free", clientBodyB, true);
    expect(translatedA).not.toHaveProperty("prompt_cache_key");
    expect(translatedB).not.toHaveProperty("prompt_cache_key");

    const credsA = exec.prepareRequestCredentials({
      body: translatedA,
      clientBody: clientBodyA,
      credentials: { connectionId: "conn-1" },
      clientTool: "codex",
    });
    const credsADirect = exec.prepareRequestCredentials({
      body: clientBodyA,
      credentials: { connectionId: "conn-1" },
      clientTool: "codex",
    });
    const credsB = exec.prepareRequestCredentials({
      body: translatedB,
      clientBody: clientBodyB,
      credentials: { connectionId: "conn-1" },
      clientTool: "codex",
    });
    const credsFallback = exec.prepareRequestCredentials({
      body: translatedA,
      credentials: { connectionId: "conn-1" },
      clientTool: "codex",
    });

    const headersA = exec.buildHeaders(credsA, true);
    const headersADirect = exec.buildHeaders(credsADirect, true);
    const headersB = exec.buildHeaders(credsB, true);
    const headersFallback = exec.buildHeaders(credsFallback, true);

    expect(headersA["x-opencode-session"]).toBe(headersADirect["x-opencode-session"]);
    expect(headersA["x-session-affinity"]).toBe(headersADirect["x-session-affinity"]);
    expect(headersA["x-opencode-session"]).not.toBe(headersB["x-opencode-session"]);
    expect(headersA["x-opencode-session"]).not.toBe(headersFallback["x-opencode-session"]);
  });
});
