import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cosineSimilarity } from "./index.js";

// 부동소수 비교용 근사 단언.
function approx(actual: number, expected: number, epsilon = 1e-9) {
  assert.ok(
    Math.abs(actual - expected) < epsilon,
    `expected ${actual} to be within ${epsilon} of ${expected}`
  );
}

describe("cosineSimilarity", () => {
  it("computes the similarity of two non-trivial vectors", () => {
    // [1,0]·[1,1] / (1 * sqrt(2)) = 1/sqrt(2)
    approx(cosineSimilarity([1, 0], [1, 1]), 1 / Math.sqrt(2));
  });

  it("returns 0 for orthogonal vectors", () => {
    assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  });

  it("returns 1 for identical vectors", () => {
    approx(cosineSimilarity([1, 2, 3], [1, 2, 3]), 1);
  });

  it("returns -1 for opposite vectors (handles negatives)", () => {
    approx(cosineSimilarity([1, 2], [-1, -2]), -1);
  });

  it("computes a finite similarity for mixed-sign vectors", () => {
    // [1,-2]·[-1,2] = -1-4 = -5 ; |a|=|b|=sqrt(5) ; -5/5 = -1
    approx(cosineSimilarity([1, -2], [-1, 2]), -1);
  });

  // 길이 불일치: 루프 경계가 a.length라 동작이 비대칭이다(현재 구현 문서화).
  it("returns NaN when the first vector is longer (undefined access)", () => {
    assert.ok(Number.isNaN(cosineSimilarity([1, 2, 3], [1, 2])));
  });

  it("ignores trailing elements when the second vector is longer", () => {
    // a.length=2까지만 순회 → [1,2] vs [1,2] 와 동일하게 계산되어 1.
    approx(cosineSimilarity([1, 2], [1, 2, 3]), 1);
  });

  it("returns 0 for two empty vectors", () => {
    assert.equal(cosineSimilarity([], []), 0);
  });

  it("returns 0 when one vector is all zeros", () => {
    assert.equal(cosineSimilarity([0, 0], [1, 2]), 0);
  });
});
