import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AlertWatch } from "../../src/watch/alerts.ts";
import { type Ask, findProblems } from "../../src/watch/problems.ts";

const MIN = 60_000;
const screen = (index: number, more = {}) => ({ index, label: `TV ${index}`, enabled: true, blank: false, stream: `S${index}`, ok: true, ...more });

/** A pretend bar whose faults the test controls, a pretend phone, and a clock that jumps. */
function bar(dir = mkdtempSync(join(tmpdir(), "bv-alerts-"))) {
  const b = {
    down: false, still: false, error: "",
    pc: { host: "pc1", name: "RCV-1", online: true, pausedSecondsLeft: 0, displays: [screen(1), screen(2)] } as any,
    signal: "ok", soundOnline: true, picture: "Normal", internet: true,
    clock: new Date(2026, 11, 26, 18, 0).getTime(),
    sent: [] as { topic: string; title: string; message: string }[],
    visits: 0,
  };
  const devices = [
    { id: "m", name: "Inside", profile: "mosaic-engine", location: "server", enabled: true, settings: { host: "10.0.0.5" } },
    { id: "dsp", name: "Atlas", profile: "atlas", location: "server", enabled: true, settings: {} },
    { id: "box", name: "BOX3", profile: "zowiebox", location: "server", enabled: true, settings: {} },
    { id: "tv", name: "TV 9", profile: "tv", location: "server", enabled: true, settings: {} },
  ];
  const rt: Record<string, () => object> = {
    dsp: () => ({ online: b.soundOnline, state: {}, profile: { category: "audio", capabilities: {} } }),
    box: () => ({ online: true, state: { picture: b.picture }, profile: { category: "other", capabilities: { pictureFix: { fix: "x", state: "picture" } } } }),
    tv: () => ({ online: false, state: {}, profile: { category: "display", capabilities: {} } }),
  };
  const engine = { simulate: false, site: () => ({ devices }), devices: { find: (id: string) => rt[id]?.() } };
  const state = { state: { agents: {}, devices: { m: { state: { get groupList() { return [{ name: "Centre", on: true, showing: [{ name: "a", type: "ndi", ndiName: "APPLE1", signal: b.signal }] }]; } } } } } };
  const ask: Ask = async (url) => {
    if (b.down) throw new Error("fetch failed");
    if (url.endsWith("/api/health")) return b.still ? { status: 503, json: { stalled: "Inside has drawn nothing for 40 s" } } : { status: 200, json: { ok: true } };
    if (url.endsWith("/api/canvases")) return { status: 200, json: { canvases: [{ id: "canvas-1", name: "Inside", endpoints: 1, error: b.error }] } };
    return { status: 200, json: { endpoints: [b.pc] } };
  };
  const send = (async (url: string, init?: RequestInit) => {
    if (!b.internet) throw new Error("fetch failed");
    if (init?.method === "POST") b.sent.push(JSON.parse(String(init.body)));
    else b.visits++;
    return new Response("{}");
  }) as typeof fetch;
  const make = () => new AlertWatch(engine as never, state as never, dir, { server: "http://phone", now: () => b.clock, send, find: () => findProblems(engine as never, state as never, ask), log: () => {} });
  const w = { watch: make() };
  /** Lets time pass, looking every half minute as the real one does, and returns what the phone got. */
  const pass = async (minutes: number) => {
    const from = b.sent.length;
    for (let i = 0; i < minutes * 2; i++) { b.clock += MIN / 2; await w.watch.round(); }
    return b.sent.slice(from).map((m) => m.message);
  };
  return { b, w, pass, dir, restart: () => (w.watch = make()), done: () => rmSync(dir, { recursive: true, force: true }) };
}
const on = { enabled: true, quiet: null, checkIn: "" };

test("alerts: every kind of fault is told once, after it lasts, and again when it's over", async () => {
  const { b, w, pass, done } = bar();
  assert.deepEqual(await pass(10), [], "off until it's turned on");
  w.watch.configure(on);
  assert.deepEqual(await pass(10), [], "nothing broken: a TV that's off isn't a fault");
  const faults: [string, () => void, () => void, RegExp, RegExp][] = [
    ["media server down", () => (b.down = true), () => (b.down = false), /media server isn't answering/, /answering again/],
    ["standing still", () => (b.still = true), () => (b.still = false), /stand still: Inside/, /moving again/],
    ["canvas failed", () => (b.error = "device removed"), () => (b.error = ""), /Inside wall isn't running: device removed/, /running again/],
    ["PC offline", () => (b.pc.online = false), () => (b.pc.online = true), /RCV-1 is offline/, /RCV-1 is back/],
    ["screen not playing", () => (b.pc.displays[1].ok = false), () => (b.pc.displays[1].ok = true), /RCV-1 isn't playing on: TV 2/, /all its screens/],
    ["wrong picture", () => (b.pc.displays[0].wrongStream = "S2"), () => (b.pc.displays[0].wrongStream = ""), /Wrong picture on: TV 1/, /right pictures/],
    ["no signal", () => (b.signal = "lost"), () => (b.signal = "ok"), /No signal from APPLE1/, /signal back/],
    ["sound", () => (b.soundOnline = false), () => (b.soundOnline = true), /Atlas \(sound\)/, /answering again/],
    ["wrapped", () => (b.picture = "Wrapped (fixing it didn't help)"), () => (b.picture = "Normal"), /BOX3 looks wrapped/, /normal again/],
  ];
  for (const [name, breakIt, fixIt, broke, fixed] of faults) {
    breakIt();
    assert.deepEqual(await pass(1), [], `${name}: not at once`);
    const got = await pass(30);
    assert.equal(got.length, 1, `${name}: told once, got ${JSON.stringify(got)}`);
    assert.match(got[0], broke);
    fixIt();
    const after = await pass(5);
    assert.equal(after.length, 1, `${name}: fixed told once, got ${JSON.stringify(after)}`);
    assert.match(after[0], fixed);
  }
  assert.equal(new Set(b.sent.map((m) => m.topic)).size, 1);
  assert.match(b.sent[0].topic, /^bluvu-[0-9a-f]{24}$/);
  done();
});

test("alerts: short hiccups, closing time and remote support say nothing", async () => {
  const { b, w, pass, done } = bar();
  w.watch.configure(on);
  for (let i = 0; i < 10; i++) { b.down = !b.down; assert.deepEqual(await pass(1), []); }
  b.down = false;
  // Closed: every screen blank, the boxes off. Opening again: the boxes get their time to start.
  for (const d of b.pc.displays) Object.assign(d, { blank: true, ok: false });
  b.signal = "lost";
  assert.deepEqual(await pass(120), []);
  for (const d of b.pc.displays) Object.assign(d, { blank: false, ok: true });
  assert.deepEqual(await pass(3), []);
  b.signal = "ok";
  b.pc.pausedSecondsLeft = 900;
  for (const d of b.pc.displays) d.ok = false;
  assert.deepEqual(await pass(15), []);
  done();
});

test("alerts: something that comes and goes is told at most once an hour", async () => {
  const { b, w, pass, done } = bar();
  w.watch.configure(on);
  let broke = 0;
  for (let i = 0; i < 12; i++) {
    b.pc.online = false;
    broke += (await pass(5)).length;
    b.pc.online = true;
    await pass(5);
  }
  assert.equal(broke, 2, "two hours of it");
  done();
});

test("alerts: quiet hours hold messages, a restart neither repeats nor forgets, and no internet means trying again", async () => {
  const { b, w, pass, restart, dir, done } = bar();
  w.watch.configure({ ...on, quiet: { from: "23:00", to: "09:00" } });
  b.clock = new Date(2026, 11, 26, 23, 30).getTime();
  b.pc.online = false;
  assert.deepEqual(await pass(9 * 60), [], "held all night");
  assert.match((await pass(35))[0], /RCV-1 is offline/);
  restart();
  assert.deepEqual(await pass(10), [], "still broken after a restart: already told");
  b.internet = false;
  b.pc.online = true;
  assert.deepEqual(await pass(10), []);
  assert.match(w.watch.status().error ?? "", /internet/);
  b.internet = true;
  assert.deepEqual(await pass(5), ["The screen PC RCV-1 is back."]);
  assert.equal(w.watch.status().error, undefined);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "alerts.json"), "utf8")).told, {});
  done();
});

test("alerts: the check-in address is visited every minute, also with alerts off", async () => {
  const { b, w, pass, done } = bar();
  w.watch.configure({ enabled: false, quiet: null, checkIn: "https://check.example/abc" });
  await pass(10);
  assert.equal(b.visits, 10);
  assert.equal(b.sent.length, 0);
  done();
});

test("alerts: a real message over the network has what ntfy expects", async () => {
  const got: { url?: string; body: any }[] = [];
  const srv = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c)).on("end", () => { got.push({ url: req.url, body: JSON.parse(body) }); res.end("{}"); });
  }).listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  const dir = mkdtempSync(join(tmpdir(), "bv-alerts-"));
  const watch = new AlertWatch({ simulate: true } as never, {} as never, dir, { server: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/` });
  await assert.rejects(watch.test(), /Turn on/);
  watch.configure(on);
  await watch.test();
  assert.equal(got[0].url, "/");
  assert.deepEqual(Object.keys(got[0].body).sort(), ["message", "priority", "tags", "title", "topic"]);
  const topic = watch.status().topic;
  watch.configure(on, true);
  assert.notEqual(watch.status().topic, topic);
  srv.close();
  rmSync(dir, { recursive: true, force: true });
});
