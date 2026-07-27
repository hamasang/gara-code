import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  looksLikeJsonAction,
  resolveToolName,
  subagentToolRegistry,
  toolRegistry
} from "./index.js";

describe("looksLikeJsonAction", () => {
  it("detects a bare JSON object", () => {
    assert.equal(looksLikeJsonAction('{"action":"final","message":"x"}'), true);
  });

  it("detects a fenced JSON object", () => {
    assert.equal(looksLikeJsonAction('```json\n{"action":"final"}\n```'), true);
    assert.equal(looksLikeJsonAction('```\n{"a":1}\n```'), true);
  });

  it("treats prose as a natural-language report", () => {
    assert.equal(looksLikeJsonAction("Found 3 usages of foo in src/index.ts"), false);
  });

  it("treats prose containing a non-JSON code fence as natural language", () => {
    assert.equal(looksLikeJsonAction("Report:\n```ts\nconst a = 1;\n```"), false);
  });
});

describe("subagent tool registry", () => {
  it("main registry includes the task tool", () => {
    assert.ok(toolRegistry.find("task"));
  });

  it("subagent registry excludes task (no recursive delegation)", () => {
    assert.equal(subagentToolRegistry.find("task"), undefined);
  });

  it("subagent registry keeps all other tools", () => {
    assert.equal(subagentToolRegistry.list().length, toolRegistry.list().length - 1);
    for (const tool of ["read_file", "search", "shell", "edit_file", "update_plan"]) {
      assert.ok(subagentToolRegistry.find(tool), `missing ${tool}`);
    }
  });

  it("every knownTools-resolvable name is registered in the main registry", () => {
    for (const tool of toolRegistry.list()) {
      assert.equal(resolveToolName(tool.name), tool.name);
    }
  });

  it("task aliases resolve to task", () => {
    for (const alias of ["subagent", "agent", "delegate", "spawn_agent", "subtask"]) {
      assert.equal(resolveToolName(alias), "task");
    }
  });
});
