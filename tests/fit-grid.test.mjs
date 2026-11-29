import assert from "node:assert/strict";
import { test } from "node:test";
import { bestFit } from "../app/fit-grid.ts";

test("two shares sit side by side in a wide area and stack in a tall one", () => {
  assert.equal(bestFit(2, 1600, 600).cols, 2);
  assert.equal(bestFit(2, 700, 900).cols, 1);
});

test("tiles keep 16:9 and never overflow the area", () => {
  for (const [n, w, h] of [[2, 1600, 600], [3, 1200, 800], [4, 1000, 1000], [5, 1920, 900], [7, 800, 1400]]) {
    const fit = bestFit(n, w, h);
    assert.ok(fit.cols * fit.width + (fit.cols - 1) * 8 <= w, "fits width");
    assert.ok(fit.rows * fit.height + (fit.rows - 1) * 8 <= h, "fits height");
    assert.ok(Math.abs(fit.width / fit.height - 16 / 9) < 0.02);
    assert.ok(fit.cols * fit.rows >= n);
  }
});

test("picks the largest tile among all layouts", () => {
  const fit = bestFit(4, 1600, 900);
  assert.equal(fit.cols, 2);
  assert.equal(fit.rows, 2);
  assert.equal(fit.width, 792); // height-bound: (900 - 8) / 2 × 16/9
});

test("empty or unmeasured areas give zero-size tiles", () => {
  assert.equal(bestFit(3, 0, 500).width, 0);
  assert.equal(bestFit(0, 500, 500).width, 0);
});
