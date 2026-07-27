import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  loadProjectInstructions,
  projectInstructionsReminder,
  projectInstructionsSection
} from "./index.js";

describe("loadProjectInstructions", () => {
  it("returns undefined when this workspace has no GARA.md/AGENTS.md", () => {
    // 이 레포에는 CLAUDE.md만 있고 GARA.md/AGENTS.md는 없다 — 미존재 경로 검증
    assert.equal(loadProjectInstructions(), undefined);
  });
});

describe("projectInstructionsSection", () => {
  it("returns empty string when nothing is loaded", () => {
    assert.equal(projectInstructionsSection(undefined), "");
  });

  it("renders the file name, precedence note, and content", () => {
    const section = projectInstructionsSection({ file: "AGENTS.md", content: "- always run lint" });
    assert.match(section, /Project instructions \(from AGENTS\.md/);
    assert.match(section, /project instructions win/);
    assert.match(section, /- always run lint/);
  });

  it("truncates oversized content with a pointer to the file", () => {
    const section = projectInstructionsSection({ file: "GARA.md", content: "x".repeat(10000) });
    assert.ok(section.length < 4600);
    assert.match(section, /truncated — read GARA\.md/);
  });
});

describe("projectInstructionsReminder", () => {
  it("returns empty string when no instructions exist", () => {
    assert.equal(projectInstructionsReminder(undefined), "");
    assert.equal(projectInstructionsReminder(), ""); // 이 레포에는 지침 파일이 없다
  });

  it("names the instruction file in a one-line reminder", () => {
    const reminder = projectInstructionsReminder({ file: "AGENTS.md", content: "rules" });
    assert.match(reminder, /follow the project instructions from AGENTS\.md/);
    assert.ok(reminder.length < 120); // 근접 리마인더는 짧아야 한다(토큰 비용)
  });
});
