import { test } from "node:test";
import assert from "node:assert/strict";
import { draggedLevel, nextLevel } from "../../web/src/level.ts";

test("volume: a tap is 1 dB, holding is only quicker while it's next to silent, and the ends hold", () => {
  assert.deepEqual([nextLevel(-20, -80, 0, 1), nextLevel(-20, -80, 0, -1), nextLevel(-60, -80, 0, 1)], [-19, -21, -59]);
  assert.deepEqual([nextLevel(-20, -80, 0, 1, true), nextLevel(-60, -80, 0, 1, true), nextLevel(-60, -80, 0, -1, true)], [-19, -57, -63]);
  assert.equal(nextLevel(-41, -80, 0, 1, true), -40, "slows down on the way into the audible half");
  assert.deepEqual([nextLevel(0, -80, 0, 1), nextLevel(-80, -80, 0, -1), nextLevel(-79, -80, 0, -1, true)], [0, -80, -80]);
  assert.equal(nextLevel(5, 0, 10, 1), 6, "a device with a small range still moves");
});

test("volume: dragging the bar moves the level at half the finger's pace", () => {
  assert.deepEqual([draggedLevel(-40, 20, 200, -80, 0), draggedLevel(-40, 200, 200, -80, 0), draggedLevel(-10, 200, 200, -80, 0), draggedLevel(-40, 0, 200, -80, 0)], [-36, 0, 0, -40]);
});
