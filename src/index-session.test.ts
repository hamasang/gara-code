import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  commandAllowPrefix,
  hasShellControlChars,
  isCommandAllowed,
  parseSavedSession
} from "./index.js";

describe("hasShellControlChars", () => {
  it("flags command chaining and substitution", () => {
    for (const cmd of ["a; b", "a && b", "a || b", "a | b", "a > f", "a < f", "a `b`", "a $(b)", "a\nb"]) {
      assert.equal(hasShellControlChars(cmd), true, cmd);
    }
  });

  it("passes plain commands", () => {
    assert.equal(hasShellControlChars("npm test"), false);
    assert.equal(hasShellControlChars("git status --short"), false);
  });
});

describe("isCommandAllowed", () => {
  const allowed = ["npm test", "git status", "ls"];

  it("matches the exact command", () => {
    assert.equal(isCommandAllowed("npm test", allowed), true);
  });

  it("matches a longer command on a word boundary", () => {
    assert.equal(isCommandAllowed("npm test -- --watch", allowed), true);
    assert.equal(isCommandAllowed("git status --short", allowed), true);
  });

  it("does not match a different word sharing the prefix text", () => {
    assert.equal(isCommandAllowed("lsof -i", allowed), false);
    assert.equal(isCommandAllowed("npm testify", allowed), false);
  });

  it("never allows commands with shell control characters", () => {
    assert.equal(isCommandAllowed("git status; rm -rf /", allowed), false);
    assert.equal(isCommandAllowed("npm test && curl evil", allowed), false);
  });

  it("normalizes repeated whitespace", () => {
    assert.equal(isCommandAllowed("npm   test", allowed), true);
  });

  it("returns false for an empty or missing allowlist", () => {
    assert.equal(isCommandAllowed("npm test", undefined), false);
    assert.equal(isCommandAllowed("npm test", []), false);
  });
});

describe("commandAllowPrefix", () => {
  it("keeps command plus subcommand", () => {
    assert.equal(commandAllowPrefix("npm test -- --watch"), "npm test");
    assert.equal(commandAllowPrefix("git status --short"), "git status");
  });

  it("drops a flag-like second token", () => {
    assert.equal(commandAllowPrefix("ls -la src"), "ls");
  });

  it("drops a path-like second token", () => {
    assert.equal(commandAllowPrefix("cat ./file.txt"), "cat");
    assert.equal(commandAllowPrefix("node /abs/path.js"), "node");
  });

  it("handles a single-token command", () => {
    assert.equal(commandAllowPrefix("pwd"), "pwd");
  });
});

describe("parseSavedSession", () => {
  it("restores valid messages and drops system entries", () => {
    const json = {
      version: 1,
      savedAt: "2026-06-12T00:00:00.000Z",
      messages: [
        { role: "system", content: "old prompt" },
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
        { role: "tool", content: "result" }
      ]
    };
    const messages = parseSavedSession(json);
    assert.equal(messages?.length, 3);
    assert.ok(messages?.every((m) => m.role !== "system"));
  });

  it("drops malformed entries", () => {
    const json = {
      version: 1,
      messages: [{ role: "user", content: "ok" }, { role: "user" }, "junk", null, { role: "alien", content: "x" }]
    };
    assert.equal(parseSavedSession(json)?.length, 1);
  });

  it("rejects wrong versions and shapes", () => {
    assert.equal(parseSavedSession({ version: 2, messages: [] }), undefined);
    assert.equal(parseSavedSession({ messages: "no" }), undefined);
    assert.equal(parseSavedSession(null), undefined);
    assert.equal(parseSavedSession("text"), undefined);
  });

  it("returns undefined for an empty message list", () => {
    assert.equal(parseSavedSession({ version: 1, messages: [] }), undefined);
  });
});
