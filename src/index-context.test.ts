import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  chunkFileContent,
  extractSymbols,
  tokenizeQuery
} from "./index.js";

const symbols = (content: string) => [...extractSymbols(content)].sort();

describe("tokenizeQuery", () => {
  it("splits camelCase into separate tokens", () => {
    assert.deepEqual(tokenizeQuery("quickPanel"), ["quick", "panel"]);
  });

  it("splits PascalCase into separate tokens", () => {
    assert.deepEqual(tokenizeQuery("QuickPanel"), ["quick", "panel"]);
  });

  it("splits at acronym boundaries (HTTPServer)", () => {
    assert.deepEqual(tokenizeQuery("HTTPServer"), ["http", "server"]);
  });

  it("drops tokens shorter than 4, lowercases, and dedupes", () => {
    assert.deepEqual(tokenizeQuery("Open the README readme files"), [
      "open",
      "readme",
      "files"
    ]);
  });

  it("splits on non-alphanumeric separators", () => {
    assert.deepEqual(tokenizeQuery("config/index.test"), [
      "config",
      "index",
      "test"
    ]);
  });

  it("returns [] when nothing qualifies", () => {
    assert.deepEqual(tokenizeQuery("a b cat"), []);
  });

  it("returns [] for an empty string", () => {
    assert.deepEqual(tokenizeQuery(""), []);
  });
});

describe("extractSymbols", () => {
  it("extracts function declarations including export/async", () => {
    assert.deepEqual(
      symbols("function foo() {}\nexport async function barBaz() {}"),
      ["barbaz", "foo"]
    );
  });

  it("extracts class/interface/type/enum declarations", () => {
    const content =
      "export class MyClass {}\n" +
      "interface Shape {}\n" +
      "export type MyType = string;\n" +
      "enum Color {}";
    assert.deepEqual(symbols(content), ["color", "myclass", "mytype", "shape"]);
  });

  it("extracts const/let/var bindings", () => {
    assert.deepEqual(
      symbols("const alpha = 1;\nlet beta = 2;\nvar gamma = 3;"),
      ["alpha", "beta", "gamma"]
    );
  });

  it("ignores keywords in comments and string literals", () => {
    const names = extractSymbols(
      '// function commented() {}\nconst real = "function fake";'
    );
    assert.ok(names.has("real"));
    assert.ok(!names.has("commented"));
    assert.ok(!names.has("fake"));
    assert.ok(!names.has("function"));
  });

  it("returns an empty set when there are no declarations", () => {
    assert.equal(extractSymbols("just prose here\nx + y === z").size, 0);
  });
});

describe("chunkFileContent", () => {
  it("produces a single prefixed chunk for short content", () => {
    const chunks = chunkFileContent("const greeting = 'hello world';", "a.ts");
    assert.equal(chunks.length, 1);
    assert.ok(chunks[0]!.startsWith("// a.ts\n"));
    assert.ok(chunks[0]!.includes("const greeting = 'hello world';"));
  });

  it("drops a chunk whose rendered text is 20 chars or fewer", () => {
    // "// a.ts\nhi" => 10 chars (<= 20) → filtered out.
    assert.deepEqual(chunkFileContent("hi", "a.ts"), []);
  });

  it("keeps an oversized single line as one chunk (always advances)", () => {
    const big = "x".repeat(1000);
    const chunks = chunkFileContent(big, "big.ts");
    assert.equal(chunks.length, 1);
    assert.ok(chunks[0]!.startsWith("// big.ts\n"));
    assert.ok(chunks[0]!.includes(big));
  });

  it("splits long content with a 3-line overlap, every chunk prefixed", () => {
    // 46-char lines (+1 newline = 47): 19 lines fit per ~900-char chunk.
    const line = (n: number) => `line${String(n).padStart(2, "0")}` + "-".repeat(40);
    const content = Array.from({ length: 30 }, (_, n) => line(n)).join("\n");

    const chunks = chunkFileContent(content, "test.ts");
    assert.ok(chunks.length >= 2, "expected multiple chunks");
    assert.ok(chunks.every((c) => c.startsWith("// test.ts\n")));

    // body = lines after the "// test.ts" prefix line.
    const body0 = chunks[0]!.split("\n").slice(1);
    const body1 = chunks[1]!.split("\n").slice(1);
    assert.equal(body0.length, 19);
    assert.equal(body0[0], line(0));
    // last 3 lines of chunk0 reappear as the first 3 lines of chunk1.
    assert.deepEqual(body0.slice(-3), body1.slice(0, 3));
  });
});
