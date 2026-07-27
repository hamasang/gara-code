import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizePlanStatus, normalizePlanSteps, renderPlan } from "./index.js";

describe("normalizePlanStatus", () => {
  it("normalizes done synonyms", () => {
    for (const s of ["done", "DONE", "completed", "finished", "x"]) {
      assert.equal(normalizePlanStatus(s), "done");
    }
  });

  it("normalizes in_progress synonyms", () => {
    for (const s of ["in_progress", "in-progress", "doing", "current", "wip", "active"]) {
      assert.equal(normalizePlanStatus(s), "in_progress");
    }
  });

  it("defaults everything else to pending", () => {
    assert.equal(normalizePlanStatus("pending"), "pending");
    assert.equal(normalizePlanStatus(undefined), "pending");
    assert.equal(normalizePlanStatus(42), "pending");
    assert.equal(normalizePlanStatus("weird"), "pending");
  });
});

describe("normalizePlanSteps", () => {
  it("normalizes an array of step objects", () => {
    const steps = normalizePlanSteps([
      { title: "read code", status: "done" },
      { title: "fix bug", status: "doing" },
      { title: "run tests" }
    ]);
    assert.deepEqual(steps, [
      { title: "read code", status: "done" },
      { title: "fix bug", status: "in_progress" },
      { title: "run tests", status: "pending" }
    ]);
  });

  it("accepts an array of plain strings as pending steps", () => {
    assert.deepEqual(normalizePlanSteps(["a", "b"]), [
      { title: "a", status: "pending" },
      { title: "b", status: "pending" }
    ]);
  });

  it("accepts a newline-separated string and strips bullets/numbering", () => {
    assert.deepEqual(normalizePlanSteps("1. first\n- second\n* third"), [
      { title: "first", status: "pending" },
      { title: "second", status: "pending" },
      { title: "third", status: "pending" }
    ]);
  });

  it("absorbs alternative title keys", () => {
    const steps = normalizePlanSteps([{ step: "a" }, { task: "b" }, { name: "c" }, { description: "d" }]);
    assert.deepEqual(steps.map((s) => s.title), ["a", "b", "c", "d"]);
  });

  it("skips items without a usable title", () => {
    assert.deepEqual(normalizePlanSteps([{ status: "done" }, { title: "  " }, null, 7]), []);
  });

  it("returns [] for non-list input", () => {
    assert.deepEqual(normalizePlanSteps(undefined), []);
    assert.deepEqual(normalizePlanSteps({ title: "x" }), []);
  });

  it("caps the plan at 20 steps", () => {
    const many = Array.from({ length: 30 }, (_, i) => `s${i}`);
    assert.equal(normalizePlanSteps(many).length, 20);
  });
});

describe("renderPlan", () => {
  it("renders checkbox markers per status", () => {
    const text = renderPlan([
      { title: "a", status: "done" },
      { title: "b", status: "in_progress" },
      { title: "c", status: "pending" }
    ]);
    assert.equal(text, "[x] a\n[>] b\n[ ] c");
  });
});
