import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { editMissMessage, findFlexibleMatch, reindentReplacement } from "./index.js";

describe("findFlexibleMatch", () => {
  const content = [
    "function greet() {",
    "    console.log('hi');",
    "    return 1;",
    "}"
  ].join("\n");

  it("matches a block whose indentation differs from the file", () => {
    const find = "console.log('hi');\nreturn 1;";
    assert.equal(findFlexibleMatch(content, find), "    console.log('hi');\n    return 1;");
  });

  it("ignores leading and trailing empty lines in find", () => {
    const find = "\n  console.log('hi');\n\n";
    assert.equal(findFlexibleMatch(content, find), "    console.log('hi');");
  });

  it("returns undefined when the text is not in the file", () => {
    assert.equal(findFlexibleMatch(content, "missing();"), undefined);
  });

  it("returns undefined when the block is ambiguous (matches twice)", () => {
    const repeated = "a();\nb();\na();\nb();";
    assert.equal(findFlexibleMatch(repeated, "a();\nb();"), undefined);
  });

  it("returns undefined for an empty find", () => {
    assert.equal(findFlexibleMatch(content, "\n  \n"), undefined);
  });
});

describe("reindentReplacement", () => {
  it("returns replace unchanged when indentation already matches", () => {
    assert.equal(reindentReplacement("    a();", "    a();", "    b();"), "    b();");
  });

  it("re-indents replace lines to the file block's indentation", () => {
    const fileBlock = "    a();\n    b();";
    const find = "a();\nb();";
    const replace = "x();\ny();";
    assert.equal(reindentReplacement(fileBlock, find, replace), "    x();\n    y();");
  });

  it("shifts an existing indent prefix instead of stacking it", () => {
    const fileBlock = "        a();";
    const find = "  a();";
    const replace = "  b();\n    c();";
    assert.equal(reindentReplacement(fileBlock, find, replace), "        b();\n          c();");
  });

  it("leaves blank lines alone", () => {
    const fileBlock = "    a();";
    const find = "a();";
    assert.equal(reindentReplacement(fileBlock, find, "x();\n\ny();"), "    x();\n\n    y();");
  });
});

describe("editMissMessage", () => {
  const content = ["const a = 1;", "const b = 2;", "const c = 3;", "const d = 4;", "const e = 5;"].join("\n");

  it("shows the closest region with line numbers when the first find line appears", () => {
    const message = editMissMessage("x.ts", content, "const c = 99;\nconst d = 4;".replace("const c = 99;", "const c = 3;"));
    assert.match(message, /Closest region:/);
    assert.match(message, /L3: const c = 3;/);
    assert.match(message, /read_file_range/);
  });

  it("advises reading the file when nothing similar exists", () => {
    const message = editMissMessage("x.ts", content, "does_not_exist();");
    assert.match(message, /does not appear in the file/);
    assert.match(message, /copy the exact text/);
  });
});
