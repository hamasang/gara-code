import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createContextManager,
  type ContextItem,
  type ContextProvider,
  type ContextRequest
} from "./context.js";

const request: ContextRequest = {
  query: "anything",
  config: { host: "http://localhost:11434" }
};

// 고정 결과(또는 실패)를 돌려주는 가짜 provider.
function fakeProvider(
  name: string,
  result: ContextItem[] | Error
): ContextProvider {
  return {
    name,
    async retrieve() {
      if (result instanceof Error) throw result;
      return result;
    }
  };
}

function item(source: string, content: string, score: number): ContextItem {
  return { source, content, score };
}

describe("createContextManager", () => {
  it("merges items from multiple providers", async () => {
    const manager = createContextManager(
      [
        fakeProvider("p1", [item("p1", "a", 0.5)]),
        fakeProvider("p2", [item("p2", "b", 0.6)])
      ],
      10
    );
    const out = await manager.retrieve(request);
    assert.deepEqual(
      out.map((i) => i.source).sort(),
      ["p1", "p2"]
    );
  });

  it("sorts merged items by score descending", async () => {
    const manager = createContextManager(
      [
        fakeProvider("low", [item("low", "a", 0.2)]),
        fakeProvider("high", [item("high", "b", 0.9)]),
        fakeProvider("mid", [item("mid", "c", 0.5)])
      ],
      10
    );
    const out = await manager.retrieve(request);
    assert.deepEqual(
      out.map((i) => i.score),
      [0.9, 0.5, 0.2]
    );
  });

  it("dedupes on trimmed content and keeps the highest score", async () => {
    const manager = createContextManager(
      [
        fakeProvider("low", [item("low", "  hello  ", 0.4)]),
        fakeProvider("high", [item("high", "hello", 0.9)])
      ],
      10
    );
    const out = await manager.retrieve(request);
    assert.equal(out.length, 1);
    assert.equal(out[0]!.source, "high");
    assert.equal(out[0]!.score, 0.9);
  });

  it("applies the cap after sorting and dedupe", async () => {
    const manager = createContextManager(
      [
        fakeProvider("p", [
          item("p", "a", 0.9),
          item("p", "b", 0.8),
          item("p", "c", 0.7)
        ])
      ],
      2
    );
    const out = await manager.retrieve(request);
    assert.deepEqual(out.map((i) => i.content), ["a", "b"]);
  });

  it("treats a failing provider as empty without affecting others", async () => {
    const manager = createContextManager(
      [
        fakeProvider("boom", new Error("provider exploded")),
        fakeProvider("ok", [item("ok", "survivor", 0.5)])
      ],
      10
    );
    const out = await manager.retrieve(request);
    assert.deepEqual(out, [item("ok", "survivor", 0.5)]);
  });

  it("returns [] when there are no providers", async () => {
    const manager = createContextManager([], 10);
    assert.deepEqual(await manager.retrieve(request), []);
  });

  it("returns [] when every provider yields nothing", async () => {
    const manager = createContextManager(
      [fakeProvider("a", []), fakeProvider("b", [])],
      10
    );
    assert.deepEqual(await manager.retrieve(request), []);
  });
});
