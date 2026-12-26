// How many venues and people the cloud carries. Makes pretend venues in the database, connects
// them all, opens panels on them and presses buttons, then says how it went and cleans up.
//
//   DATABASE_URL=… CLOUD=http://remote.localhost:8088 VENUES=300 PANELS=2 SECONDS=60 npx tsx test/load.ts
//
// Only for a test cluster: it writes to that database.
import { randomUUID } from "node:crypto";
import { Agent, request } from "node:http";
import pg from "pg";
import { WebSocket } from "ws";
import { hashOf, newToken } from "../src/access.ts";

const cloud = new URL(process.env.CLOUD ?? "http://remote.localhost:8088");
const VENUES = Number(process.env.VENUES ?? 300), PANELS = Number(process.env.PANELS ?? 2), SECONDS = Number(process.env.SECONDS ?? 60);
const PRESSES = Number(process.env.PRESSES ?? 100); // a second, over everybody
const STATE = Number(process.env.STATE_KB ?? 30) * 1024;
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
const lookup = (_h: string, o: any, cb: any) => (o.all ? cb(null, [{ address: "127.0.0.1", family: 4 }]) : cb(null, "127.0.0.1", 4));
const local = cloud.hostname.endsWith("localhost") ? { lookup } : {};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const devices = Object.fromEntries(Array.from({ length: Math.ceil(STATE / 200) }, (_, i) => [`tv${i}`, { name: `TV ${i}`, profile: "tcl-roku-tv", location: "server", online: true, state: { power: "on", app: randomUUID(), input: `HDMI ${i % 4}` } }]));

const venues = Array.from({ length: VENUES }, (_, i) => ({ id: randomUUID(), slug: `load-${i}`, token: newToken(), session: newToken(), user: randomUUID() }));
const counts = { why: {} as Record<number, number>, drops: 0, panelDrops: 0, states: 0, ok: 0, failed: {} as Record<string, number> };
const times: number[] = [], lags: number[] = [];
let done = false;

async function venue(v: (typeof venues)[0]) {
  while (!done) {
    await new Promise<void>((gone) => {
      const ws = new WebSocket(`${cloud.origin.replace("http", "ws")}/connect`, { ...local, headers: { authorization: `Bearer ${v.token}` }, perMessageDeflate: { threshold: 1024, serverNoContextTakeover: true, clientNoContextTakeover: true } } as object);
      let timer: NodeJS.Timeout | undefined;
      const state = () => ws.send(JSON.stringify({ t: "state", state: { at: Date.now(), devices, agents: {}, busy: false } }));
      ws.on("message", (d) => {
        const m = JSON.parse(String(d));
        if (m.t === "live") {
          clearInterval(timer);
          if (m.on) { state(); timer = setInterval(state, 1000); }
        } else {
          ws.send(JSON.stringify({ t: "res", id: m.id, status: 200, type: "application/json", label: "Wall: power on", body: true }));
          const b = Buffer.concat([Buffer.alloc(4), Buffer.from('{"ok":true}')]);
          b.writeUInt32BE(m.id);
          ws.send(b);
        }
      });
      ws.on("error", () => {});
      ws.on("close", (code) => { clearInterval(timer); if (!done) { counts.drops++; counts.why[code] = (counts.why[code] ?? 0) + 1; } gone(); });
      sockets.push(ws);
    });
    await sleep(200 + Math.random() * 1300);
  }
}
async function panel(v: (typeof venues)[0]) {
  const host = `${v.slug}.${cloud.host}`;
  while (!done) {
    await new Promise<void>((gone) => {
      const ws = new WebSocket(`ws://${host}/ws`, { ...local, origin: `${cloud.protocol}//${host}`, headers: { cookie: `bluvu_venue=${v.session}` } } as object);
      ws.on("message", (d) => { counts.states++; lags.push(Date.now() - Number(/"at":(\d+)/.exec(String(d).slice(0, 80))![1])); });
      ws.on("error", () => {});
      ws.on("close", () => { if (!done) counts.panelDrops++; gone(); });
      sockets.push(ws);
    });
    await sleep(2000);
  }
}
const sockets: WebSocket[] = [];
const agent = new Agent({ keepAlive: true, maxSockets: 200 });
function press(v: (typeof venues)[0]) {
  const t = Date.now(), host = `${v.slug}.${cloud.host}`;
  const end = (what: string) => {
    if (what === "200") { counts.ok++; times.push(Date.now() - t); }
    else counts.failed[what] = (counts.failed[what] ?? 0) + 1;
  };
  const r = request({ ...local, agent, host: cloud.hostname, port: cloud.port, method: "POST", path: "/api/v2/walls/power/on", headers: { host, origin: `${cloud.protocol}//${host}`, cookie: `bluvu_venue=${v.session}`, "content-length": 2 } } as object, (res) => { res.resume(); res.on("end", () => end(String(res.statusCode))); });
  r.on("error", (e) => end((e as NodeJS.ErrnoException).code ?? "error"));
  r.end("{}");
}
const pct = (a: number[], p: number) => a.sort((x, y) => x - y)[Math.floor(a.length * p)];

await db.query("insert into users (id, email, name, password) select i, 'load-' || i || '@example.com', 'Load', 'x' from unnest($1::uuid[]) i", [venues.map((v) => v.user)]);
await db.query("insert into venues (id, slug, name, token, billing) select i, s, s, t, 'free' from unnest($1::uuid[], $2::text[], $3::bytea[]) x(i, s, t)", [venues.map((v) => v.id), venues.map((v) => v.slug), venues.map((v) => hashOf(v.token))]);
await db.query("insert into members select u, i, 'staff' from unnest($1::uuid[], $2::uuid[]) x(u, i)", [venues.map((v) => v.user), venues.map((v) => v.id)]);
await db.query("insert into sessions select s, u, null, i, now() + interval '1 day' from unnest($1::uuid[], $2::bytea[], $3::uuid[]) x(u, s, i)", [venues.map((v) => v.user), venues.map((v) => hashOf(v.session)), venues.map((v) => v.id)]);
try {
  const began = Date.now();
  for (const v of venues) void venue(v);
  for (;;) {
    const n = (await db.query("select count(*)::int n from venues where conn is not null and slug like 'load-%'")).rows[0].n;
    if (n >= VENUES) break;
    if (Date.now() - began > 60_000) throw new Error(`only ${n} of ${VENUES} venues connected`);
    await sleep(100);
  }
  console.log(`${VENUES} venues connected at once in ${((Date.now() - began) / 1000).toFixed(1)} s`);
  for (const v of venues) for (let i = 0; i < PANELS; i++) void panel(v);
  await sleep(5000);
  lags.length = 0;
  const end = Date.now() + SECONDS * 1000;
  while (Date.now() < end) {
    for (let i = 0; i < PRESSES / 10; i++) press(venues[Math.floor(Math.random() * VENUES)]);
    await sleep(100);
  }
  await sleep(2000);
  console.log(JSON.stringify({ venues: VENUES, panels: VENUES * PANELS, pressesOk: counts.ok, pressesFailed: counts.failed, pressMs: { median: pct(times, 0.5), p99: pct(times, 0.99) }, statesReceived: counts.states, stateMs: { median: pct(lags, 0.5), p99: pct(lags, 0.99) }, venueDrops: counts.drops, dropCodes: counts.why, panelDrops: counts.panelDrops }));
} finally {
  done = true;
  for (const s of sockets) s.terminate();
  await db.query("delete from venues where slug like 'load-%'");
  await db.query("delete from users where email like 'load-%'");
  await db.end();
  process.exit();
}
