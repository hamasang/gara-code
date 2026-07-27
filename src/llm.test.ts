import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  authHeaders,
  buildApiUrl,
  buildOllamaChatBody,
  buildOpenAiChatBody,
  createOpenAiStreamAccumulator,
  openAiChatUrl,
  openAiModelsUrl,
  parseOpenAiChatResponse,
  parseOpenAiModelNames,
  parseSseLine,
  stripOllamaPath,
  toOpenAiMessages
} from "./llm.js";
import type { ChatRequest, Message } from "./protocol.js";

describe("buildApiUrl", () => {
  it("appends the api path to a bare host", () => {
    assert.equal(
      buildApiUrl("http://localhost:11434", "/api/chat").href,
      "http://localhost:11434/api/chat"
    );
  });

  it("ignores a trailing slash on the host", () => {
    assert.equal(
      buildApiUrl("http://localhost:11434/", "/api/chat").href,
      "http://localhost:11434/api/chat"
    );
  });

  it("preserves an Open WebUI base path", () => {
    assert.equal(
      buildApiUrl("http://host/ollama", "/api/chat").href,
      "http://host/ollama/api/chat"
    );
  });

  it("preserves a base path that has a trailing slash", () => {
    assert.equal(
      buildApiUrl("http://host/ollama/", "/api/chat").href,
      "http://host/ollama/api/chat"
    );
  });
});

describe("authHeaders", () => {
  it("always sets a json content-type", () => {
    assert.deepEqual(authHeaders({}), { "content-type": "application/json" });
  });

  it("adds a bearer token when an apiKey is present", () => {
    assert.deepEqual(authHeaders({ apiKey: "secret" }), {
      "content-type": "application/json",
      authorization: "Bearer secret"
    });
  });

  it("omits authorization for an empty apiKey", () => {
    assert.deepEqual(authHeaders({ apiKey: "" }), {
      "content-type": "application/json"
    });
  });
});

describe("stripOllamaPath", () => {
  it("removes a trailing /ollama segment", () => {
    assert.equal(stripOllamaPath("http://host/ollama"), "http://host/");
  });

  it("removes /ollama with a trailing slash", () => {
    assert.equal(stripOllamaPath("http://host/ollama/"), "http://host/");
  });

  it("leaves a host without /ollama unchanged", () => {
    assert.equal(stripOllamaPath("http://host"), "http://host/");
  });

  it("does not strip an unrelated path", () => {
    assert.equal(stripOllamaPath("http://host/other"), "http://host/other");
  });
});

describe("buildOllamaChatBody", () => {
  const base: ChatRequest = {
    model: "gemma4:latest",
    host: "http://localhost:11434",
    messages: [{ role: "user", content: "hi" }]
  };

  it("omits an empty tools array", () => {
    const body = buildOllamaChatBody({ ...base, tools: [] });
    assert.equal("tools" in body, false);
  });

  it("includes non-empty tools", () => {
    const tools = [
      { type: "function", function: { name: "search", description: "d", parameters: {} } }
    ];
    assert.deepEqual(buildOllamaChatBody({ ...base, tools }).tools, tools);
  });

  it("preserves json and Ollama options", () => {
    const body = buildOllamaChatBody({ ...base, forceJson: true, temperature: 0, numCtx: 8192 });
    assert.equal(body.format, "json");
    assert.deepEqual(body.options, { temperature: 0, num_ctx: 8192 });
  });
});

describe("openAiChatUrl", () => {
  it("appends /v1/chat/completions to a bare host", () => {
    assert.equal(
      openAiChatUrl("https://api.openai.com").href,
      "https://api.openai.com/v1/chat/completions"
    );
  });

  it("does not duplicate /v1 when the host already ends with it", () => {
    assert.equal(
      openAiChatUrl("https://api.openai.com/v1").href,
      "https://api.openai.com/v1/chat/completions"
    );
  });

  it("normalizes a trailing slash after /v1", () => {
    assert.equal(
      openAiChatUrl("https://api.openai.com/v1/").href,
      "https://api.openai.com/v1/chat/completions"
    );
  });

  it("preserves a proxy subpath", () => {
    assert.equal(
      openAiChatUrl("https://proxy.example/api").href,
      "https://proxy.example/api/v1/chat/completions"
    );
  });
});

describe("openAiModelsUrl", () => {
  it("appends /v1/models to a bare host", () => {
    assert.equal(
      openAiModelsUrl("https://api.openai.com").href,
      "https://api.openai.com/v1/models"
    );
  });

  it("does not duplicate /v1 when the host already ends with it", () => {
    assert.equal(
      openAiModelsUrl("https://api.openai.com/v1").href,
      "https://api.openai.com/v1/models"
    );
  });

  it("normalizes a trailing slash after /v1", () => {
    assert.equal(
      openAiModelsUrl("https://api.openai.com/v1/").href,
      "https://api.openai.com/v1/models"
    );
  });

  it("preserves a proxy subpath", () => {
    assert.equal(
      openAiModelsUrl("https://proxy.example/api").href,
      "https://proxy.example/api/v1/models"
    );
  });
});

describe("parseOpenAiModelNames", () => {
  it("extracts and sorts model ids from the data array", () => {
    const json = { object: "list", data: [{ id: "gpt-b" }, { id: "gpt-a" }] };
    assert.deepEqual(parseOpenAiModelNames(json), ["gpt-a", "gpt-b"]);
  });

  it("returns [] for an empty data array", () => {
    assert.deepEqual(parseOpenAiModelNames({ data: [] }), []);
  });

  it("ignores entries without a string id", () => {
    const json = { data: [{ id: "ok" }, { id: 123 }, {}, { id: "  " }] };
    assert.deepEqual(parseOpenAiModelNames(json), ["ok"]);
  });

  it("throws when data is not an array", () => {
    assert.throws(() => parseOpenAiModelNames({ data: {} }), /data/);
  });

  it("throws when data is missing", () => {
    assert.throws(() => parseOpenAiModelNames({}), /data/);
  });
});

describe("toOpenAiMessages", () => {
  it("maps plain roles with content", () => {
    const messages: Message[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "hi" }
    ];
    assert.deepEqual(toOpenAiMessages(messages), [
      { role: "system", content: "sys" },
      { role: "user", content: "hi" }
    ]);
  });

  it("synthesizes tool_call ids and pairs the following tool result", () => {
    const messages: Message[] = [
      { role: "user", content: "read it" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ function: { name: "read_file", arguments: { path: "a.ts" } } }]
      },
      { role: "tool", content: "file body" }
    ];
    assert.deepEqual(toOpenAiMessages(messages), [
      { role: "user", content: "read it" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "call_1_0",
            type: "function",
            function: { name: "read_file", arguments: '{"path":"a.ts"}' }
          }
        ]
      },
      { role: "tool", content: "file body", tool_call_id: "call_1_0" }
    ]);
  });

  it("pairs multiple tool results to their calls in order", () => {
    const messages: Message[] = [
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { function: { name: "search", arguments: {} } },
          { function: { name: "list_files", arguments: {} } }
        ]
      },
      { role: "tool", content: "r1" },
      { role: "tool", content: "r2" }
    ];
    const out = toOpenAiMessages(messages);
    assert.equal(out[1]!.tool_call_id, "call_0_0");
    assert.equal(out[2]!.tool_call_id, "call_0_1");
  });
});

describe("buildOpenAiChatBody", () => {
  const base: ChatRequest = {
    model: "gpt-x",
    host: "https://api.openai.com",
    messages: [{ role: "user", content: "hi" }]
  };

  it("builds a non-streaming body with mapped messages", () => {
    assert.deepEqual(buildOpenAiChatBody(base), {
      model: "gpt-x",
      messages: [{ role: "user", content: "hi" }],
      stream: false
    });
  });

  it("passes tools through unchanged when present", () => {
    const tools = [
      { type: "function", function: { name: "search", description: "d", parameters: {} } }
    ];
    const body = buildOpenAiChatBody({ ...base, tools });
    assert.deepEqual(body.tools, tools);
  });

  it("maps forceJson to response_format json_object", () => {
    const body = buildOpenAiChatBody({ ...base, forceJson: true });
    assert.deepEqual(body.response_format, { type: "json_object" });
  });

  it("omits tools and response_format by default", () => {
    const body = buildOpenAiChatBody(base);
    assert.equal("tools" in body, false);
    assert.equal("response_format" in body, false);
  });

  it("sets stream and stream_options when streaming is requested", () => {
    const body = buildOpenAiChatBody(base, { stream: true });
    assert.equal(body.stream, true);
    assert.deepEqual(body.stream_options, { include_usage: true });
  });

  it("omits stream_options when not streaming", () => {
    const body = buildOpenAiChatBody(base);
    assert.equal(body.stream, false);
    assert.equal("stream_options" in body, false);
  });

  it("passes temperature through when set (including 0)", () => {
    assert.equal(buildOpenAiChatBody({ ...base, temperature: 0 }).temperature, 0);
    assert.equal(buildOpenAiChatBody({ ...base, temperature: 0.7 }).temperature, 0.7);
  });

  it("omits temperature when not set", () => {
    assert.equal("temperature" in buildOpenAiChatBody(base), false);
  });
});

describe("parseSseLine", () => {
  it("extracts the payload from a data line", () => {
    assert.equal(parseSseLine('data: {"a":1}'), '{"a":1}');
  });

  it("extracts the [DONE] sentinel", () => {
    assert.equal(parseSseLine("data: [DONE]"), "[DONE]");
  });

  it("returns null for empty lines", () => {
    assert.equal(parseSseLine(""), null);
    assert.equal(parseSseLine("   "), null);
  });

  it("returns null for comment and event lines", () => {
    assert.equal(parseSseLine(": keep-alive"), null);
    assert.equal(parseSseLine("event: message"), null);
  });

  it("tolerates a data line without a space after the colon", () => {
    assert.equal(parseSseLine("data:{}"), "{}");
  });
});

describe("createOpenAiStreamAccumulator", () => {
  it("accumulates content deltas and returns each delta", () => {
    const acc = createOpenAiStreamAccumulator();
    assert.equal(acc.handleChunk({ choices: [{ delta: { content: "hel" } }] }), "hel");
    assert.equal(acc.handleChunk({ choices: [{ delta: { content: "lo" } }] }), "lo");
    const result = acc.finish();
    assert.equal(result.content, "hello");
    assert.equal(result.tool_calls, undefined);
  });

  it("assembles tool_call argument fragments across chunks", () => {
    const acc = createOpenAiStreamAccumulator();
    acc.handleChunk({
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, function: { name: "read_file", arguments: '{"pa' } }
            ]
          }
        }
      ]
    });
    acc.handleChunk({
      choices: [
        { delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.ts"}' } }] } }
      ]
    });
    const result = acc.finish();
    assert.deepEqual(result.tool_calls, [
      { function: { name: "read_file", arguments: { path: "a.ts" } } }
    ]);
  });

  it("keeps multiple tool calls separated by index", () => {
    const acc = createOpenAiStreamAccumulator();
    acc.handleChunk({
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, function: { name: "search", arguments: "{}" } },
              { index: 1, function: { name: "list_files", arguments: "{}" } }
            ]
          }
        }
      ]
    });
    const result = acc.finish();
    assert.equal(result.tool_calls?.length, 2);
    assert.equal(result.tool_calls?.[0]?.function.name, "search");
    assert.equal(result.tool_calls?.[1]?.function.name, "list_files");
  });

  it("captures usage from a trailing usage-only chunk", () => {
    const acc = createOpenAiStreamAccumulator();
    acc.handleChunk({ choices: [{ delta: { content: "hi" } }] });
    acc.handleChunk({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 3 } });
    const result = acc.finish();
    assert.equal(result.promptTokens, 7);
    assert.equal(result.completionTokens, 3);
  });

  it("falls back to {} for malformed streamed arguments", () => {
    const acc = createOpenAiStreamAccumulator();
    acc.handleChunk({
      choices: [
        { delta: { tool_calls: [{ index: 0, function: { name: "x", arguments: "{bad" } }] } }
      ]
    });
    const result = acc.finish();
    assert.deepEqual(result.tool_calls?.[0]?.function.arguments, {});
  });

  it("trims the final content", () => {
    const acc = createOpenAiStreamAccumulator();
    acc.handleChunk({ choices: [{ delta: { content: "  hello  " } }] });
    assert.equal(acc.finish().content, "hello");
  });

  it("throws when there is neither content nor tool calls", () => {
    const acc = createOpenAiStreamAccumulator();
    assert.throws(() => acc.finish(), /no content or tool calls/);
  });
});

describe("parseOpenAiChatResponse", () => {
  it("extracts content and usage tokens", () => {
    const json = {
      choices: [{ message: { content: "  hello  " } }],
      usage: { prompt_tokens: 7, completion_tokens: 3 }
    };
    assert.deepEqual(parseOpenAiChatResponse(json), {
      content: "hello",
      tool_calls: undefined,
      promptTokens: 7,
      completionTokens: 3
    });
  });

  it("parses tool_call arguments from a JSON string", () => {
    const json = {
      choices: [
        {
          message: {
            content: "",
            tool_calls: [
              { function: { name: "read_file", arguments: '{"path":"a.ts"}' } }
            ]
          }
        }
      ]
    };
    const result = parseOpenAiChatResponse(json);
    assert.deepEqual(result.tool_calls, [
      { function: { name: "read_file", arguments: { path: "a.ts" } } }
    ]);
  });

  it("falls back to {} for malformed tool_call arguments", () => {
    const json = {
      choices: [
        {
          message: {
            content: "",
            tool_calls: [{ function: { name: "x", arguments: "{not json" } }]
          }
        }
      ]
    };
    const result = parseOpenAiChatResponse(json);
    assert.deepEqual(result.tool_calls?.[0]?.function.arguments, {});
  });

  it("accepts tool_call arguments already given as an object", () => {
    const json = {
      choices: [
        {
          message: {
            content: "",
            tool_calls: [{ function: { name: "x", arguments: { a: 1 } } }]
          }
        }
      ]
    };
    const result = parseOpenAiChatResponse(json);
    assert.deepEqual(result.tool_calls?.[0]?.function.arguments, { a: 1 });
  });

  it("defaults usage tokens to 0 when missing", () => {
    const json = { choices: [{ message: { content: "hi" } }] };
    const result = parseOpenAiChatResponse(json);
    assert.equal(result.promptTokens, 0);
    assert.equal(result.completionTokens, 0);
  });

  it("throws when there is neither content nor tool calls", () => {
    assert.throws(
      () => parseOpenAiChatResponse({ choices: [{ message: { content: "" } }] }),
      /no content or tool calls/
    );
  });
});
