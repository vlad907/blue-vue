import { test } from "node:test";
import assert from "node:assert/strict";
import jpeg from "jpeg-js";
import { WrapJudge, WrapWatch } from "../../src/watch/wrap-watch.ts";
import { type Gray, decodeGray } from "../../src/watch/wrap.ts";

const W = 320, H = 180;

// Made-up pictures: smooth random shapes that differ with every seed, as a camera picture does.
function scene(seed: number): Gray {
  const rnd = (i: number) => { const v = Math.sin(seed * 91.7 + i * 47.3) * 43758.5453; return v - Math.floor(v); };
  const waves = Array.from({ length: 14 }, (_, i) => ({ fx: (rnd(i) - 0.5) * 0.35, fy: (rnd(i + 50) - 0.5) * 0.25, p: rnd(i + 100) * 6.28, a: 8 + rnd(i + 150) * 12 }));
  return paint((x, y) => waves.reduce((v, w) => v + w.a * Math.sin(w.fx * x + w.fy * y + w.p), 120));
}
function paint(at: (x: number, y: number) => number): Gray {
  const data = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) data[y * W + x] = Math.max(0, Math.min(255, at(x, y)));
  return { width: W, height: H, data };
}
const px = (g: Gray, x: number, y: number) => g.data[(((y % H) + H) % H) * W + (((x % W) + W) % W)];
const roll = (g: Gray, down: number) => paint((x, y) => px(g, x, y - down));
/** As it arrives: through JPEG. */
const file = (g: Gray, dark = false) => {
  if (dark) g = paint((x, y) => (y < 40 || y >= 140 ? 10 : px(g, x, y)));
  const rgba = Buffer.alloc(W * H * 4, 255);
  for (let i = 0; i < g.data.length; i++) rgba.fill(g.data[i], i * 4, i * 4 + 3);
  return Buffer.from(jpeg.encode({ width: W, height: H, data: rgba }, 75).data);
};
const judge = (pictures: Gray[]) => { const j = new WrapJudge(); for (const p of pictures) j.add(decodeGray(file(p))); return j.verdict; };
const seeds = Array.from({ length: 20 }, (_, i) => i + 1);

test("rolled pictures are wrapped, wherever the seam is", () => {
  for (const down of [12, 52, 90, 160]) assert.equal(judge(seeds.map((s) => roll(scene(s), down))), "wrapped", `rolled down ${down}`);
});

test("live pictures with a lot of grain, where neighbouring lines are not very alike, are still told apart", () => {
  const grain = (g: Gray, s: number) => paint((x, y) => px(g, x, y) + ((Math.sin(x * 12.9898 + y * 78.233 + s) * 43758.5453) % 1) * 9);
  assert.equal(judge(seeds.map((s) => grain(roll(scene(s), 52), s))), "wrapped");
  assert.equal(judge(seeds.map((s) => grain(scene(s), s))), "normal");
});

test("normal pictures, split screens, score bars, side bars and letterboxes are not wrapped", () => {
  assert.equal(judge(seeds.map(scene)), "normal");
  const kinds: Record<string, (s: number) => Gray> = {
    "four games": (s) => { const g = [scene(s), scene(s + 100), scene(s + 200), scene(s + 300)]; return paint((x, y) => px(g[(x >= W / 2 ? 1 : 0) + (y >= H / 2 ? 2 : 0)], (x * 2) % W, (y * 2) % H)); },
    "score bar": (s) => { const g = scene(s); return paint((x, y) => (y >= 140 && y < 165 ? (Math.floor(x / 9) % 2 ? 230 : 20) : px(g, x, y))); },
    "side bars": (s) => { const g = scene(s); return paint((x, y) => (x < 40 || x >= 280 ? 0 : px(g, x, y))); },
    letterbox: (s) => { const g = scene(s); return paint((x, y) => (y < 22 || y >= 158 ? 0 : px(g, x, y))); },
    "same strip on top and bottom": (s) => { const g = scene(s), strip = scene(999); return paint((x, y) => px(y < 20 ? strip : g, x, y)); },
  };
  for (const [name, make] of Object.entries(kinds)) assert.notEqual(judge(seeds.map(make)), "wrapped", name);
});

test("one picture that doesn't change is not enough, and a few wrong ones change nothing", () => {
  assert.equal(judge(Array(30).fill(roll(scene(1), 52))), "unknown");
  assert.equal(judge(seeds.map((s) => roll(scene(s), s % 7 ? 0 : 52))), "normal");
});

/** A site with one box, whose picture and commands the test controls. */
function bar(watchPicture: string, fixWorks: boolean) {
  const box = { wrapped: true, fixes: 0, state: {} as Record<string, unknown>, n: 0, signal: "ok", dark: false };
  const rt = {
    ranAt: new Map<string, number>(),
    device: { id: "box", name: "BOX3", settings: { watchPicture } },
    profile: { capabilities: { pictureFix: { fix: "fix_picture", state: "picture" } } },
    execute: async () => { rt.ranAt.set("fix_picture", ++box.fixes); if (fixWorks) box.wrapped = false; },
    report: (u: object) => Object.assign(box.state, u),
  };
  const engine = { site: () => ({ devices: [{ id: "box", preview: { device: "m", stream: "S" } }] }), devices: { find: () => rt } };
  const watch = new WrapWatch(engine as never, 0, async () => ({ signal: box.signal, jpeg: file(roll(scene(++box.n), box.wrapped ? 52 : 0), box.dark) }), () => {});
  return { box, press: () => rt.execute(), rounds: async (n: number) => { for (let i = 0; i < n; i++) await watch.round(); } };
}

test("report only says so; fix clears the wrap once; a fix that doesn't help is tried twice; off looks at nothing", async () => {
  const report = bar("report", true);
  await report.rounds(20);
  assert.deepEqual([report.box.state.picture, report.box.fixes], ["Wrapped", 0]);
  const fix = bar("fix", true);
  await fix.rounds(30);
  assert.deepEqual([fix.box.state.picture, fix.box.fixes], ["Normal", 1]);
  const stuck = bar("fix", false);
  await stuck.rounds(60);
  assert.deepEqual([stuck.box.state.picture, stuck.box.fixes], ["Wrapped (fixing it didn't help)", 2]);
  const off = bar("off", true);
  await off.rounds(10);
  assert.equal(off.box.n, 0);
});

test("after a wrap is cleared by hand, or the signal drops, the old verdict goes away", async () => {
  const pressed = bar("report", true);
  await pressed.rounds(12);
  await pressed.press();
  await pressed.rounds(1);
  assert.equal(pressed.box.state.picture, "Fix sent, checking");
  await pressed.rounds(12);
  assert.equal(pressed.box.state.picture, "Normal");
  const dropped = bar("report", true);
  await dropped.rounds(12);
  dropped.box.signal = "lost";
  await dropped.rounds(1);
  assert.equal(dropped.box.state.picture, "");
});

test("a headline bar that never changes at the bottom doesn't keep a cleared wrap on the panel", () => {
  const bar = scene(777);
  const channel = (s: number) => { const g = scene(s); return paint((x, y) => px(y >= 158 ? bar : g, x, y)); };
  const j = new WrapJudge();
  for (const s of seeds) j.add(roll(channel(s), 52));
  assert.equal(j.verdict, "wrapped");
  for (const s of seeds) j.add(channel(s + 50));
  assert.equal(j.verdict, "normal");
});

test("on a dark show, where nothing can be told, a cleared wrap isn't called wrapped or normal", async () => {
  const pressed = bar("report", true);
  await pressed.rounds(12);
  await pressed.press();
  pressed.box.dark = true;
  await pressed.rounds(17);
  assert.equal(pressed.box.state.picture, "Fix sent, checking");
  await pressed.rounds(3);
  assert.equal(pressed.box.state.picture, "Fix sent, no wrap seen");
  // Cleared at the box itself: Bluvu isn't told.
  const report = bar("report", true);
  await report.rounds(12);
  assert.equal(report.box.state.picture, "Wrapped");
  report.box.wrapped = false;
  report.box.dark = true;
  await report.rounds(12);
  assert.equal(report.box.state.picture, "");
});
