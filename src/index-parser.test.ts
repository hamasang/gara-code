import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  extractJson,
  normalizeToolArgs,
  parseAction,
  sanitizeSourceControlChars,
  resolveToolName,
  tryParseJson
} from "./index.js";

describe("extractJson", () => {
  it("extracts the body of a ```json fence", () => {
    assert.equal(extractJson('```json\n{"a":1}\n```'), '{"a":1}');
  });

  it("extracts the body of an untagged fence", () => {
    assert.equal(extractJson('```\n{"a":1}\n```'), '{"a":1}');
  });

  it("extracts the outermost braces from surrounding prose", () => {
    assert.equal(extractJson('sure, here: {"a":1} done'), '{"a":1}');
  });

  it("returns the content unchanged when there is no JSON", () => {
    assert.equal(extractJson("no json here"), "no json here");
  });

  it("extracts only the first object when two objects are emitted back to back", () => {
    assert.equal(extractJson('{"action":"final","message":"a"}\n{"action":"final","message":"b"}'), '{"action":"final","message":"a"}');
  });

  it("handles braces inside string values", () => {
    assert.equal(extractJson('{"message":"use {curly} braces"} trailing'), '{"message":"use {curly} braces"}');
  });

  it("handles escaped quotes inside string values", () => {
    assert.equal(extractJson('{"message":"say \\"hi\\""} extra'), '{"message":"say \\"hi\\""}');
  });

  it("falls back to the outermost braces for an unclosed object", () => {
    assert.equal(extractJson('{"a": {"b": 1}'), '{"a": {"b": 1}');
  });
});

describe("resolveToolName", () => {
  it("returns a registered name unchanged", () => {
    assert.equal(resolveToolName("read_file"), "read_file");
  });

  it("absorbs case differences", () => {
    assert.equal(resolveToolName("Read_File"), "read_file");
  });

  it("maps common hallucinated aliases", () => {
    assert.equal(resolveToolName("cat"), "read_file");
    assert.equal(resolveToolName("bash"), "shell");
    assert.equal(resolveToolName("grep"), "search");
    assert.equal(resolveToolName("ls"), "list_files");
    assert.equal(resolveToolName("str_replace"), "edit_file");
    assert.equal(resolveToolName("create_file"), "write_file");
  });

  it("returns undefined for a truly unknown name", () => {
    assert.equal(resolveToolName("teleport"), undefined);
  });
});

describe("tryParseJson", () => {
  it("parses a valid object", () => {
    assert.deepEqual(tryParseJson('{"a":1}'), { a: 1 });
  });

  it("recovers from a trailing comma", () => {
    assert.deepEqual(tryParseJson('{"a":1,}'), { a: 1 });
  });

  it("recovers from single quotes", () => {
    assert.deepEqual(tryParseJson("{'a':1}"), { a: 1 });
  });

  it("recovers invalid Windows path backslashes", () => {
    assert.deepEqual(tryParseJson('{"path":"C:\\Users\\x"}'), {
      path: "C:\\Users\\x"
    });
  });

  it("recovers a duplicated opening quote", () => {
    assert.deepEqual(tryParseJson('{""path":"x"}'), { path: "x" });
  });

  it("returns undefined for a top-level array", () => {
    assert.equal(tryParseJson("[1,2]"), undefined);
  });

  it("returns undefined for garbage", () => {
    assert.equal(tryParseJson("not json"), undefined);
  });
});

describe("normalizeToolArgs", () => {
  it("returns a plain object unchanged", () => {
    assert.deepEqual(normalizeToolArgs({ path: "x" }), { path: "x" });
  });

  it("parses a JSON string into an object", () => {
    assert.deepEqual(normalizeToolArgs('{"path":"x"}'), { path: "x" });
  });

  it("recovers backslashes in a JSON string", () => {
    assert.deepEqual(normalizeToolArgs('{"path":"C:\\Users\\x"}'), {
      path: "C:\\Users\\x"
    });
  });

  it("returns {} for an array", () => {
    assert.deepEqual(normalizeToolArgs([1, 2]), {});
  });

  it("returns {} for an empty string", () => {
    assert.deepEqual(normalizeToolArgs(""), {});
  });

  it("returns {} for a number", () => {
    assert.deepEqual(normalizeToolArgs(42), {});
  });
});

describe("sanitizeSourceControlChars", () => {
  it("repairs decoded newlines and tabs inside JavaScript strings", () => {
    const broken = "const x = 'a\nb';\nconst t = \"a\tb\";\n";
    assert.equal(
      sanitizeSourceControlChars("x.js", broken),
      "const x = 'a\\nb';\nconst t = \"a\\tb\";\n"
    );
  });

  it("preserves comments, templates, and non-JavaScript files", () => {
    const source = "// user's note\nconst x = `a\nb`;\n";
    assert.equal(sanitizeSourceControlChars("x.ts", source), source);
    assert.equal(sanitizeSourceControlChars("x.py", "x = 'a\nb'"), "x = 'a\nb'");
  });
});

describe("parseAction", () => {
  it("parses a final action", () => {
    const result = parseAction('{"action":"final","message":"done"}');
    assert.deepEqual(result, { action: "final", message: "done" });
  });

  it("parses a tool action from the tool field", () => {
    const result = parseAction(
      '{"action":"tool","tool":"read_file","args":{"path":"x"}}'
    );
    assert.deepEqual(result, {
      action: "tool",
      tool: "read_file",
      args: { path: "x" }
    });
  });

  it("absorbs top-level tool arguments when a small model omits args", () => {
    assert.deepEqual(parseAction('{"action":"shell","command":"node test.js"}'), {
      action: "tool",
      tool: "shell",
      args: { command: "node test.js" }
    });
  });

  it("prefers explicit args over duplicate top-level values", () => {
    assert.deepEqual(
      parseAction('{"action":"shell","command":"wrong","args":{"command":"right"}}'),
      { action: "tool", tool: "shell", args: { command: "right" } }
    );
  });

  it("resolves a known tool given as the action shorthand", () => {
    const result = parseAction('{"action":"read_file","args":{"path":"x"}}');
    assert.deepEqual(result, {
      action: "tool",
      tool: "read_file",
      args: { path: "x" }
    });
  });

  for (const tool of ["apply_patch", "git_diff", "read_file_range"]) {
    it(`resolves recently added tool "${tool}" via the action shorthand`, () => {
      const result = parseAction(`{"action":"${tool}","args":{}}`);
      assert.deepEqual(result, { action: "tool", tool, args: {} });
    });
  }

  it("falls back to final when an unknown tool carries a message", () => {
    const result = parseAction('{"tool":"bogus","message":"hello"}');
    assert.deepEqual(result, { action: "final", message: "hello" });
  });

  it("resolves an aliased tool name via the action shorthand", () => {
    const result = parseAction('{"action":"cat","args":{"path":"x"}}');
    assert.deepEqual(result, { action: "tool", tool: "read_file", args: { path: "x" } });
  });

  it("passes an unknown tool attempt through instead of swallowing it as final", () => {
    const result = parseAction('{"action":"teleport","args":{"to":"x"}}');
    assert.deepEqual(result, { action: "tool", tool: "teleport", args: { to: "x" } });
  });

  it("passes an unknown tool-field attempt with args through as a tool call", () => {
    const result = parseAction('{"tool":"bogus","args":{"path":"x"}}');
    assert.deepEqual(result, { action: "tool", tool: "bogus", args: { path: "x" } });
  });

  it("returns parse_error for non-JSON content", () => {
    const result = parseAction("totally not json");
    assert.deepEqual(result, { action: "parse_error", raw: "totally not json" });
  });

  it("treats valid JSON without action/message as final using raw content", () => {
    const content = '{"foo":1}';
    const result = parseAction(content);
    assert.deepEqual(result, { action: "final", message: content });
  });

  it("parses an action wrapped in a json fence", () => {
    const result = parseAction('```json\n{"action":"final","message":"hi"}\n```');
    assert.deepEqual(result, { action: "final", message: "hi" });
  });
});
