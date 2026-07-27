import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  BUILTIN_ALLOWED_COMMANDS,
  detectInstalledTools,
  environmentSection,
  isCommandAllowed
} from "./index.js";

describe("detectInstalledTools", () => {
  it("detects tools that are certainly present (node, git)", async () => {
    const tools = await detectInstalledTools();
    assert.ok(Array.isArray(tools));
    assert.ok(tools.includes("node"), "node must be detected (we are running on it)");
    assert.ok(tools.includes("git"), "git must be detected (repo is git-managed)");
  });

  it("caches the result (same reference on second call)", async () => {
    const first = await detectInstalledTools();
    const second = await detectInstalledTools();
    assert.equal(first, second);
  });
});

describe("environmentSection", () => {
  it("includes platform, node version, and probe guidance", async () => {
    await detectInstalledTools();
    const section = environmentSection();
    assert.match(section, new RegExp(`Platform: ${process.platform}`));
    assert.ok(section.includes(`Node ${process.version}`));
    assert.match(section, /verify it exists first/);
  });

  it("lists detected tools", async () => {
    await detectInstalledTools();
    const section = environmentSection();
    assert.match(section, /Installed dev tools \(detected\):.*node/);
  });
});

describe("built-in probe allowlist", () => {
  it("allows which/where probes without extra config", () => {
    assert.equal(isCommandAllowed("which python3", BUILTIN_ALLOWED_COMMANDS), true);
    assert.equal(isCommandAllowed("where python", BUILTIN_ALLOWED_COMMANDS), true);
    assert.equal(isCommandAllowed("command -v go", BUILTIN_ALLOWED_COMMANDS), true);
  });

  it("still blocks control characters on probe commands", () => {
    assert.equal(isCommandAllowed("which python3; rm -rf /", BUILTIN_ALLOWED_COMMANDS), false);
    assert.equal(isCommandAllowed("which python3 && curl evil", BUILTIN_ALLOWED_COMMANDS), false);
  });

  it("does not allow unrelated commands", () => {
    assert.equal(isCommandAllowed("whichever", BUILTIN_ALLOWED_COMMANDS), false);
    assert.equal(isCommandAllowed("rm -rf /", BUILTIN_ALLOWED_COMMANDS), false);
  });
});
