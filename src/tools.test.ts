import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createToolRegistry,
  type AgentTool,
  type ToolProvider
} from "./tools.js";

function fakeTool(
  name: string,
  overrides: Partial<Pick<AgentTool, "description" | "inputSchema">> = {}
): AgentTool {
  return {
    name,
    description: overrides.description ?? `${name} description`,
    inputSchema: overrides.inputSchema ?? { type: "object", properties: {} },
    async execute() {
      return `${name} ran`;
    }
  };
}

function fakeProvider(name: string, tools: AgentTool[]): ToolProvider {
  return { name, loadTools: () => tools };
}

describe("createToolRegistry", () => {
  it("lists tools from a single provider in order", () => {
    const registry = createToolRegistry([
      fakeProvider("builtin", [fakeTool("read_file"), fakeTool("write_file")])
    ]);
    assert.deepEqual(
      registry.list().map((t) => t.name),
      ["read_file", "write_file"]
    );
  });

  it("merges tools across multiple providers", () => {
    const registry = createToolRegistry([
      fakeProvider("a", [fakeTool("read_file")]),
      fakeProvider("b", [fakeTool("shell")])
    ]);
    assert.deepEqual(
      registry.list().map((t) => t.name),
      ["read_file", "shell"]
    );
  });

  it("finds a tool by name and returns undefined for unknown names", () => {
    const registry = createToolRegistry([
      fakeProvider("builtin", [fakeTool("search")])
    ]);
    assert.equal(registry.find("search")?.name, "search");
    assert.equal(registry.find("nope"), undefined);
  });

  it("builds model-facing specs from each tool", () => {
    const schema = { type: "object", properties: { path: { type: "string" } } };
    const registry = createToolRegistry([
      fakeProvider("builtin", [
        fakeTool("read_file", { description: "Read a file", inputSchema: schema })
      ])
    ]);
    assert.deepEqual(registry.specs(), [
      {
        type: "function",
        function: {
          name: "read_file",
          description: "Read a file",
          parameters: schema
        }
      }
    ]);
  });

  it("throws on a duplicate tool name across providers", () => {
    assert.throws(
      () =>
        createToolRegistry([
          fakeProvider("a", [fakeTool("read_file")]),
          fakeProvider("b", [fakeTool("read_file")])
        ]),
      /Duplicate tool name: read_file/
    );
  });

  it("propagates a provider failure eagerly at construction (fail-fast)", () => {
    const failing: ToolProvider = {
      name: "boom",
      loadTools() {
        throw new Error("provider exploded");
      }
    };
    assert.throws(() => createToolRegistry([failing]), /provider exploded/);
  });

  it("returns empty list and specs when there are no providers", () => {
    const registry = createToolRegistry([]);
    assert.deepEqual(registry.list(), []);
    assert.deepEqual(registry.specs(), []);
  });
});
