import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  clearModelInfoCache,
  fetchModelParamSize,
  parseModelInfo,
  resolveSmallModelMode,
  selectProvider
} from "./index.js";

describe("selectProvider", () => {
  it("defaults to ollama when provider is unset", () => {
    assert.equal(selectProvider({}).name, "ollama");
  });

  it("selects ollama explicitly", () => {
    assert.equal(selectProvider({ provider: "ollama" }).name, "ollama");
  });

  it("selects the openai-compatible provider", () => {
    assert.equal(
      selectProvider({ provider: "openai-compatible" }).name,
      "openai-compatible"
    );
  });
});

describe("parseModelInfo", () => {
  it("extracts parameter size, quantization, and context length", () => {
    const json = {
      details: { parameter_size: "8.0B", quantization_level: "Q4_K_M" },
      model_info: { "llama.context_length": 8192, "llama.block_count": 32 }
    };
    assert.deepEqual(parseModelInfo(json), { params: "8.0B", quant: "Q4_K_M", ctx: 8192 });
  });

  it("returns partial info when some fields are missing", () => {
    assert.deepEqual(parseModelInfo({ details: { parameter_size: "4.3B" } }), {
      params: "4.3B",
      quant: undefined,
      ctx: undefined
    });
  });

  it("returns undefined when nothing useful is present", () => {
    assert.equal(parseModelInfo({}), undefined);
    assert.equal(parseModelInfo(null), undefined);
  });
});

describe("fetchModelParamSize", () => {
  it("falls back from Ollama model to Open WebUI name and caches the result", async () => {
    clearModelInfoCache();
    const bodies: Record<string, unknown>[] = [];
    const fakeFetch = async (_url: URL | RequestInfo, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      return "name" in body
        ? new Response(JSON.stringify({ details: { parameter_size: "8.0B" } }), { status: 200 })
        : new Response("missing name", { status: 422 });
    };
    const options = { host: "http://model-cache.test", model: "gemma4:latest" };
    assert.deepEqual(await fetchModelParamSize(options, fakeFetch as typeof fetch), {
      params: "8.0B", quant: undefined, ctx: undefined
    });
    assert.deepEqual(bodies, [{ model: "gemma4:latest" }, { name: "gemma4:latest" }]);

    await fetchModelParamSize(options, fakeFetch as typeof fetch);
    assert.equal(bodies.length, 2, "second lookup should use the model-info cache");
  });

  it("remembers the accepted field for another model on the same host", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fakeFetch = async (_url: URL | RequestInfo, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      return new Response(JSON.stringify({ details: { parameter_size: "7B" } }), { status: 200 });
    };
    await fetchModelParamSize(
      { host: "http://model-cache.test", model: "another:latest" },
      fakeFetch as typeof fetch
    );
    assert.deepEqual(bodies, [{ name: "another:latest" }]);
  });
});

describe("resolveSmallModelMode", () => {
  it("supports forced on/off and automatic metadata detection", () => {
    assert.equal(resolveSmallModelMode("on", "huge:70b", "70B"), true);
    assert.equal(resolveSmallModelMode("off", "tiny:4b", "4B"), false);
    assert.equal(resolveSmallModelMode(undefined, "gemma4:latest", "8.0B"), true);
    assert.equal(resolveSmallModelMode(undefined, "unknown:latest", undefined), false);
  });
});
