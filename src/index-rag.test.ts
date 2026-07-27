import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildRetrievalQuery,
  diffIndexFiles,
  isSmallModel,
  isSmallParameterSize,
  limitContextForModel,
  shouldRetryWithoutForcedJson,
  toolRegistry,
  toolSpecsForModel
} from "./index.js";
import type { ContextItem } from "./context.js";
import type { Message } from "./protocol.js";

describe("diffIndexFiles", () => {
  const meta = (mtimeMs: number, size: number) => ({ mtimeMs, size });

  it("reports nothing for identical state", () => {
    const indexed = { "a.ts": meta(1, 10) };
    const current = new Map([["a.ts", meta(1, 10)]]);
    assert.deepEqual(diffIndexFiles(indexed, current), { changed: [], deleted: [] });
  });

  it("detects mtime and size changes", () => {
    const indexed = { "a.ts": meta(1, 10), "b.ts": meta(2, 20) };
    const current = new Map([
      ["a.ts", meta(5, 10)], // mtime 변경
      ["b.ts", meta(2, 25)]  // size 변경
    ]);
    assert.deepEqual(diffIndexFiles(indexed, current).changed.sort(), ["a.ts", "b.ts"]);
  });

  it("detects new and deleted files", () => {
    const indexed = { "old.ts": meta(1, 10) };
    const current = new Map([["new.ts", meta(1, 10)]]);
    const diff = diffIndexFiles(indexed, current);
    assert.deepEqual(diff.changed, ["new.ts"]);
    assert.deepEqual(diff.deleted, ["old.ts"]);
  });

  it("handles empty inputs", () => {
    assert.deepEqual(diffIndexFiles({}, new Map()), { changed: [], deleted: [] });
  });
});

describe("buildRetrievalQuery", () => {
  const user = (content: string): Message => ({ role: "user", content });
  const assistant = (content: string): Message => ({ role: "assistant", content });
  const system = (content: string): Message => ({ role: "system", content });

  it("returns just the prompt for a fresh conversation", () => {
    assert.equal(buildRetrievalQuery([system("sys")], "fix the login bug"), "fix the login bug");
  });

  it("prepends recent real user turns", () => {
    const messages = [
      system("sys"),
      user("Workspace: /x\n\nUser request:\nwhere is auth handled?"),
      assistant("in src/auth.ts")
    ];
    assert.equal(
      buildRetrievalQuery(messages, "add a timeout there"),
      "where is auth handled?\nadd a timeout there"
    );
  });

  it("skips tool results, corrections, and compaction summaries", () => {
    const messages = [
      system("sys"),
      user("Workspace: /x\n\nUser request:\nrename greet"),
      user("Tool result for search:\n..."),
      user("Automatic verification FAILED after your edits.\n..."),
      user("You finished without creating or editing any file...\n..."),
      user("Earlier conversation was compacted to save context. ...")
    ];
    assert.equal(buildRetrievalQuery(messages, "now update main.js"), "rename greet\nnow update main.js");
  });

  it("keeps at most two prior turns, most recent last", () => {
    const messages = [
      user("Workspace: /x\n\nUser request:\nfirst"),
      user("Workspace: /x\n\nUser request:\nsecond"),
      user("Workspace: /x\n\nUser request:\nthird")
    ];
    assert.equal(buildRetrievalQuery(messages, "current"), "second\nthird\ncurrent");
  });

  it("caps each prior turn at 400 chars", () => {
    const long = "x".repeat(2000);
    const query = buildRetrievalQuery([user(`Workspace: /x\n\nUser request:\n${long}`)], "the actual question");
    assert.equal(query.length, 400 + 1 + "the actual question".length);
    assert.ok(query.endsWith("the actual question"));
  });

  it("caps the combined query at 1200 chars keeping the tail", () => {
    const query = buildRetrievalQuery([], `${"y".repeat(2000)} final words`);
    assert.equal(query.length, 1200);
    assert.ok(query.endsWith("final words"));
  });
});

describe("small model mode", () => {
  it("detects explicit model sizes up to 8B without guessing unknown tags", () => {
    assert.equal(isSmallModel("gemma4:8B"), true);
    assert.equal(isSmallModel("qwen2.5-coder:7b-instruct"), true);
    assert.equal(isSmallModel("phi:3.8b-q4"), true);
    assert.equal(isSmallModel("qwen:14b"), false);
    assert.equal(isSmallModel("gemma4:latest"), false);
  });

  it("detects small models from server parameter metadata", () => {
    assert.equal(isSmallParameterSize("8.0B"), true);
    assert.equal(isSmallParameterSize(" 7B "), true);
    assert.equal(isSmallParameterSize("12B"), false);
    assert.equal(isSmallParameterSize(undefined), false);
  });

  it("dedupes paths and caps injected context to 3 items and 4000 chars", () => {
    const items: ContextItem[] = [
      { source: "git", path: "a.ts", content: "a".repeat(1800), score: 0.9 },
      { source: "rag", path: "a.ts", content: "duplicate", score: 0.8 },
      { source: "rag", path: "b.ts", content: "b".repeat(1800), score: 0.7 },
      { source: "symbol", path: "c.ts", content: "c".repeat(1800), score: 0.6 },
      { source: "rag", path: "d.ts", content: "d", score: 0.5 }
    ];
    const out = limitContextForModel(items, "gemma4:8b");
    assert.deepEqual(out.map((item) => item.path), ["a.ts", "b.ts", "c.ts"]);
    assert.equal(out.reduce((sum, item) => sum + item.content.length, 0), 4000);
  });

  it("keeps full context and tool schemas for larger models", () => {
    const items: ContextItem[] = [
      { source: "rag", path: "a.ts", content: "a", score: 0.9 },
      { source: "symbol", path: "a.ts", content: "b", score: 0.8 }
    ];
    assert.equal(limitContextForModel(items, "qwen:14b"), items);
    assert.equal(toolSpecsForModel(toolRegistry, "qwen:14b").length, toolRegistry.specs().length);
  });

  it("uses the JSON action fallback instead of native schemas for small models", () => {
    assert.deepEqual(toolSpecsForModel(toolRegistry, "gemma4:8b"), []);
  });

  it("retries an empty forced-JSON response without server format enforcement", () => {
    assert.equal(shouldRetryWithoutForcedJson(new Error("Ollama returned an empty response."), true), true);
    assert.equal(shouldRetryWithoutForcedJson(new Error("Ollama가 빈 응답을 반환했습니다."), true), true);
    assert.equal(shouldRetryWithoutForcedJson(new Error("other"), true), false);
    assert.equal(shouldRetryWithoutForcedJson(new Error("Ollama returned an empty response."), false), false);
  });
});
