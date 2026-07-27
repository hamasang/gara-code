import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  applyCompaction,
  buildCompactTranscript,
  compactCutIndex,
  estimateTokens
} from "./index.js";
import type { Message } from "./protocol.js";

function msg(role: Message["role"], content: string): Message {
  return { role, content };
}

// 길이 n짜리 대화(system + user/assistant 교대)를 만든다.
function conversation(length: number): Message[] {
  const out: Message[] = [msg("system", "sys")];
  for (let i = 1; i < length; i++) {
    out.push(msg(i % 2 === 1 ? "user" : "assistant", `m${i}`));
  }
  return out;
}

describe("estimateTokens", () => {
  it("estimates roughly chars/3 over message contents", () => {
    const messages = [msg("user", "a".repeat(30)), msg("assistant", "b".repeat(30))];
    assert.equal(estimateTokens(messages), 20);
  });

  it("counts tool_calls payload as context weight", () => {
    const withCalls: Message = {
      role: "assistant",
      content: "",
      tool_calls: [{ function: { name: "read_file", arguments: { path: "a.ts" } } }]
    };
    assert.ok(estimateTokens([withCalls]) > 0);
  });

  it("returns 0 for an empty conversation", () => {
    assert.equal(estimateTokens([]), 0);
  });
});

describe("compactCutIndex", () => {
  it("returns -1 for conversations shorter than the minimum", () => {
    assert.equal(compactCutIndex(conversation(7)), -1);
  });

  it("keeps the last 4 messages for a long conversation", () => {
    const messages = conversation(12);
    assert.equal(compactCutIndex(messages), 8);
  });

  it("walks back over tool messages so native pairs stay intact", () => {
    const messages: Message[] = [
      msg("system", "sys"),
      msg("user", "u1"),
      msg("assistant", "a1"),
      msg("user", "u2"),
      msg("assistant", "a2"),
      { role: "assistant", content: "", tool_calls: [{ function: { name: "search", arguments: {} } }] },
      msg("tool", "r1"),
      msg("tool", "r2"),
      msg("user", "u3"),
      msg("assistant", "a3")
    ];
    // 기본 cut(length-4 = 6)은 tool 위 → assistant(tool_calls)인 5까지 후퇴해야 한다.
    assert.equal(compactCutIndex(messages), 5);
  });

  it("returns -1 when walking back leaves no middle to compact", () => {
    const messages: Message[] = [
      msg("system", "sys"),
      { role: "assistant", content: "", tool_calls: [{ function: { name: "search", arguments: {} } }] },
      msg("tool", "r1"),
      msg("tool", "r2"),
      msg("tool", "r3"),
      msg("tool", "r4"),
      msg("tool", "r5"),
      msg("tool", "r6")
    ];
    assert.equal(compactCutIndex(messages), -1);
  });
});

describe("buildCompactTranscript", () => {
  it("labels roles and renders content", () => {
    const transcript = buildCompactTranscript([
      msg("user", "fix the bug"),
      msg("assistant", "done"),
      msg("tool", "ok")
    ]);
    assert.equal(transcript, "User: fix the bug\n\nAssistant: done\n\nTool: ok");
  });

  it("renders tool calls as name plus arguments", () => {
    const transcript = buildCompactTranscript([
      {
        role: "assistant",
        content: "",
        tool_calls: [{ function: { name: "read_file", arguments: { path: "a.ts" } } }]
      }
    ]);
    assert.equal(transcript, 'Assistant: [called read_file {"path":"a.ts"}]');
  });

  it("separates tool calls and content with a space when both exist", () => {
    const transcript = buildCompactTranscript([
      {
        role: "assistant",
        content: "looking",
        tool_calls: [{ function: { name: "search", arguments: {} } }]
      }
    ]);
    assert.equal(transcript, "Assistant: [called search {}] looking");
  });
});

describe("applyCompaction", () => {
  it("replaces the middle with a single summary message in place", () => {
    const messages = conversation(12);
    const tail = messages.slice(8).map((m) => m.content);
    const removed = applyCompaction(messages, 8, "the summary");

    assert.equal(removed, 7);
    assert.equal(messages.length, 6); // system + summary + tail 4
    assert.equal(messages[0].role, "system");
    assert.equal(messages[1].role, "user");
    assert.match(messages[1].content, /compacted to save context/);
    assert.match(messages[1].content, /the summary/);
    assert.deepEqual(messages.slice(2).map((m) => m.content), tail);
  });

  it("mutates the original array reference", () => {
    const messages = conversation(12);
    const ref = messages;
    applyCompaction(messages, 8, "s");
    assert.equal(ref.length, 6);
  });
});
