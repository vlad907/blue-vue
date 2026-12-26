import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { gunzipSync } from "node:zlib";
import { allowedRemotely } from "../../src/cloud/protocol.ts";
import { paidUp } from "../src/access.ts";
import { signed } from "../src/billing.ts";
import { Browser, PASSWORD, WEBHOOK_SECRET, cloud, codeIn, linkIn, pretendStripe, setUp, stripeMessage, until, venuePc } from "./help.ts";

const V = "pour-house";
const at = (path: string) => `http://${V}.remote.localhost${path}`;
let c: Awaited<ReturnType<typeof cloud>>, pc: Awaited<ReturnType<typeof venuePc>>, stripe: Awaited<ReturnType<typeof pretendStripe>>;
let operator: Browser, owner: Browser;

before(async () => {
  stripe = await pretendStripe();
  c = await cloud(3, { STRIPE_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET, STRIPE_PRICE: "price_x", STRIPE_URL: stripe.url });
  ({ operator, owner } = await setUp(c));
  pc = await venuePc((s) => { s.devices[0].settings.apiKey = "TOP-SECRET-KEY"; });
  await pc.pairAt(c.pods[0], codeIn((await owner.post(`/venues/${V}/pair`)).text));
  await until(() => pc.link.status().connected);
});
after(async () => {
  await pc?.end();
  await c?.end();
  stripe?.close();
});

const json = (r: { headers: any; body: Buffer }) => JSON.parse(String(r.headers["content-encoding"] === "gzip" ? gunzipSync(r.body) : r.body));

/** A person with this role, signed in and with the panel open. */
async function person(role: string, name = `${role} person`) {
  const b = new Browser(c.pods[0]);
  await b.post(linkIn((await owner.post(`/venues/${V}/invite`, { email: `${name.replace(/ /g, ".")}@example.com`, role })).text), { name, password: PASSWORD });
  await b.get(`/open/${V}`);
  return b;
}

test("the panel opens from outside, through any copy, and its buttons work", async () => {
  await owner.get(`/open/${V}`);
  for (const pod of c.pods) {
    owner.pod = pod;
    const page = await owner.get(at("/"));
    assert.equal(page.status, 200);
    const ui = json(await owner.raw("GET", at("/api/ui")));
    assert.equal(ui.remote, true);
    const wall = ui.groups[0];
    for (const [action, want] of [["off", "off"], ["on", "on"]]) {
      assert.equal((await owner.press(V, `/api/v2/groups/${wall.id}/capabilities/power/${action}`)).status, 200);
      assert.ok(wall.devices.every((id: string) => pc.state.state.devices[id].state.power === want));
    }
    assert.equal((await owner.press(V, "/api/v2/devices/nope/commands/x")).status, 404, "the venue's own refusals come through");
  }
  owner.pod = c.pods[0];
  assert.match((await owner.get(`/venues/${V}`)).text, /Olive Owner<\/td><td>[^<]*: power on/);
});

test("live state reaches panels on every copy, and stops when nobody looks", async () => {
  await owner.get(`/open/${V}`);
  const panels = c.pods.map((pod) => { owner.pod = pod; return owner.live(V); });
  owner.pod = c.pods[0];
  await until(() => panels.every((p) => p.states.length));
  const id = Object.keys(panels[0].states[0].devices)[0];
  pc.state.update((s) => { s.devices[id].state.marker = "seen"; });
  await until(() => panels.every((p) => p.states.at(-1).devices[id].state.marker === "seen"));
  assert.ok(!JSON.stringify(panels[0].states[0].agents).includes('"host"'));
  assert.equal(pc.link.status().watching, true);
  for (const p of panels) p.ws.close();
  await until(() => !pc.link.status().watching, 15_000);
});

test("nothing but the panel can be reached, and its keys and addresses stay home", async () => {
  await owner.get(`/open/${V}`);
  const ui = await owner.raw("GET", at("/api/ui"));
  assert.ok(!JSON.stringify(json(ui)).includes("TOP-SECRET-KEY"));
  assert.ok(json(ui).devices.every((d: any) => !("host" in d.settings) && !("mac" in d.settings)));
  for (const path of ["/admin", "/api/admin/session", "/api/v2/site", "/api/v2/profiles", "/api/v2/devices/box1/log", "/agent", "/api/v2/devices", "/assets/../api/v2/site", "/assets/..%2fapi%2fv2%2fsite", "//api/v2/site", "/api/v2/devices/..%2f..%2fadmin/preview.jpg", "/api/v2/devices/%2e%2e/preview.jpg"]) {
    assert.equal((await owner.raw("GET", at(path))).status, 404, path);
  }
  for (const [m, path] of [["PUT", "/api/admin/alerts"], ["POST", "/api/admin/login"], ["POST", "/api/admin/setup"], ["DELETE", "/api/admin/cloud"], ["POST", "/api/guide/refresh"]]) {
    assert.equal((await owner.raw(m, at(path), "{}", { origin: `http://${V}.remote.localhost` })).status, 404, path);
    assert.ok(!allowedRemotely(m, path)); // the venue's own check, whatever the cloud lets through
  }
});

test("without signing in, or from another site, nothing works", async () => {
  const stranger = new Browser(c.pods[1]);
  assert.equal((await stranger.raw("GET", at("/api/ui"))).status, 401);
  assert.equal((await stranger.press(V, "/api/v2/walls/power/off")).status, 401);
  assert.match((await stranger.get(at("/"))).url, /\/login\?next=/);
  const l = stranger.live(V);
  await until(() => l.code === 4401);
  // Another venue's page counts as the same site to a browser, so its Origin is what gives it away.
  await owner.get(`/open/${V}`);
  for (const origin of ["http://evil.remote.localhost", "http://remote.localhost", "null", ""]) assert.equal((await owner.press(V, "/api/v2/walls/power/off", {}, { origin })).status, 403);
  const other = owner.live(V, { origin: "http://evil.remote.localhost" });
  await until(() => other.refused === 403);
  assert.equal((await owner.raw("POST", `/venues/${V}/unpair`, {}, { origin: `http://${V}.remote.localhost` })).status, 403);
  assert.equal((await owner.raw("POST", "/logout", {}, { origin: "" })).status, 403);
  // The venue's session is no use on the account pages.
  const venueOnly = new Browser(c.pods[0]);
  venueOnly.jar["remote.localhost"] = { bluvu: owner.jar[`${V}.remote.localhost`].bluvu_venue };
  assert.match((await venueOnly.get("/")).url, /\/login/);
});

test("a ticket works once, and only in the browser that asked", async () => {
  const b = await person("staff", "ticket tester");
  delete b.jar[`${V}.remote.localhost`];
  const first = await b.raw("GET", at("/"));
  const hop = await b.raw("GET", first.headers.location);
  const thief = new Browser(c.pods[0]);
  await thief.get(hop.headers.location);
  assert.ok(!thief.jar[`${V}.remote.localhost`]?.bluvu_venue);
  assert.equal((await b.get(hop.headers.location)).status, 200);
  const fresh = new Browser(c.pods[0]);
  fresh.jar[`${V}.remote.localhost`] = { bluvu_state: new URL(hop.headers.location).searchParams.get("state")! };
  assert.equal((await fresh.raw("GET", hop.headers.location)).status, 400);
});

test("a viewer looks and can't press; staff press and can't manage", async () => {
  const viewer = await person("viewer"), staff = await person("staff");
  assert.equal((await viewer.raw("GET", at("/api/state"))).status, 200);
  assert.equal((await viewer.press(V, "/api/v2/walls/power/off")).status, 403);
  assert.equal((await staff.press(V, "/api/v2/walls/power/on")).status, 200);
  for (const b of [viewer, staff]) {
    assert.equal((await b.get(`/venues/${V}`)).status, 403);
    assert.equal((await b.post(`/venues/${V}/invite`, { email: "x@example.com", role: "owner" })).status, 403);
    assert.equal((await b.get("/operator")).status, 404);
    assert.equal((await b.post("/operator-password", { email: "vlad@example.com" })).status, 404);
  }
  assert.equal((await owner.get("/operator")).status, 404);
});

test("somebody who's removed is out within seconds, open panel included", async () => {
  const b = await person("staff", "leaver");
  const l = b.live(V);
  await until(() => l.states.length);
  const { rows } = await c.db.query("select id from users where name = 'leaver'");
  await owner.post(`/venues/${V}/people/${rows[0].id}`, { role: "remove" });
  await until(async () => (await b.raw("GET", at("/api/state"))).status === 401, 7000);
  await until(() => l.code === 4401, 25_000);
  // Signing out on the account pages ends the venue's session too.
  const s = await person("staff", "signer");
  await s.post("/logout");
  await until(async () => (await s.raw("GET", at("/api/state"))).status === 401, 7000);
});

test("another venue's owner can't get in", async () => {
  const added = await operator.post("/operator", { name: "Other Bar", slug: "other-bar", email: "other@example.com" });
  const other = new Browser(c.pods[0]);
  await other.post(linkIn(added.text), { name: "Otto", password: PASSWORD });
  assert.equal((await other.get(`/open/${V}`)).status, 404);
  assert.equal((await other.get(`/venues/${V}`)).status, 404);
  // Its own venue's session, carried over to this one.
  await operator.post("/operator/other-bar", { do: "free" });
  await other.get("/open/other-bar");
  const stolen = other.jar["other-bar.remote.localhost"].bluvu_venue;
  assert.ok(stolen);
  other.jar[`${V}.remote.localhost`] = { bluvu_venue: stolen };
  assert.equal((await other.raw("GET", at("/api/state"))).status, 401);
  assert.equal((await other.raw("GET", "http://other-bar.remote.localhost/")).status, 503);
});

test("codes, links and passwords: once, and not by guessing", async () => {
  const code = codeIn((await owner.post("/venues/pour-house/pair")).text);
  const pair = (x: string, pod = c.pods[0]) => new Browser(pod).raw("POST", "/api/pair", JSON.stringify({ code: x }));
  const spare = codeIn((await owner.post("/venues/pour-house/pair")).text);
  assert.equal((await pair(code)).status, 400, "a newer code replaces the older one");
  for (let i = 0; i < 12; i++) await pair("AAAA-AAAA", c.pods[i % 3]);
  assert.equal((await pair(spare)).status, 429, "guessing is counted across copies");
  await c.db.query("delete from throttle");

  const invite = linkIn((await owner.post(`/venues/${V}/invite`, { email: "once@example.com", role: "viewer" })).text);
  assert.equal((await new Browser(c.pods[0]).post(invite, { name: "x", password: "short" })).status, 400);
  assert.match((await new Browser(c.pods[0]).post(invite, { name: "<script>alert(1)</script>", password: PASSWORD })).text, /Your venues/);
  assert.equal((await new Browser(c.pods[0]).post(invite, { name: "y", password: PASSWORD })).status, 404);
  assert.ok(!(await owner.get(`/venues/${V}`)).text.includes("<script>"));
  // An invitation to an address that has an account needs that account's password.
  const again = linkIn((await owner.post(`/venues/${V}/invite`, { email: "vlad@example.com", role: "viewer" })).text);
  assert.equal((await new Browser(c.pods[0]).post(again, { password: "not the password" })).status, 401);

  const guesser = new Browser(c.pods[0]);
  for (let i = 0; i < 9; i++) await guesser.post("/login", { email: "owner@example.com", password: `guess ${i} guess` });
  assert.equal((await guesser.post("/login", { email: "owner@example.com", password: PASSWORD })).status, 429);
  await c.db.query("delete from throttle");
  assert.equal((await guesser.raw("POST", "/login", { email: "owner@example.com", password: PASSWORD, next: "//evil.example" })).headers.location, "/");

  const reset = linkIn((await operator.post("/operator-password", { email: "owner@example.com" })).text);
  const old = owner.jar["remote.localhost"].bluvu;
  await owner.post(reset, { password: `${PASSWORD} 2` });
  const ghost = new Browser(c.pods[0]);
  ghost.jar["remote.localhost"] = { bluvu: old };
  assert.match((await ghost.get("/")).url, /login/);
  const { rows } = await c.db.query("select (select count(*) from users where password like '%horse%')::int n");
  assert.equal(rows[0].n, 0);
});

test("the venue keeps its key in a private file, and unpairing cuts it off", async () => {
  await owner.get(`/open/${V}`);
  const file = join(pc.dir, "data", "cloud.json");
  assert.equal(statSync(file).mode & 0o077, 0);
  const { token } = JSON.parse(readFileSync(file, "utf8"));
  assert.ok(!JSON.stringify((await c.db.query("select * from venues")).rows).includes(token));
  await owner.post(`/venues/${V}/unpair`);
  await until(async () => (await owner.raw("GET", at("/api/state"))).status === 503, 7000);
  await until(() => /doesn't know this venue/.test(pc.link.status().error ?? ""), 25_000);
  await pc.pairAt(c.pods[2], codeIn((await owner.post(`/venues/${V}/pair`)).text));
  await until(async () => (await owner.raw("GET", at("/api/state"))).status === 200, 7000);
  pc.link.forget();
  assert.ok(!existsSync(file));
  await until(async () => (await owner.raw("GET", at("/api/state"))).status === 503, 7000);
  await pc.pairAt(c.pods[0], codeIn((await owner.post(`/venues/${V}/pair`)).text));
  await until(async () => (await owner.raw("GET", at("/api/state"))).status === 200, 7000);
});

test("the subscription decides, and a venue that hasn't paid is paused, not lost", async () => {
  await owner.get(`/open/${V}`);
  const id = (await c.db.query("select id from venues where slug = $1", [V])).rows[0].id;
  const state = async () => (await owner.raw("GET", at("/api/state"))).status;
  const tell = async (type: string, object: unknown, o: { at?: number; secret?: string } = {}) => {
    const m = stripeMessage(type, object, o.at, o.secret);
    return (await owner.raw("POST", "/stripe/webhook", m.body, { ...m.headers, origin: "" })).status;
  };
  await operator.post(`/operator/${V}`, { do: "charge" });
  await until(async () => (await state()) === 402, 7000);
  assert.equal((await owner.press(V, "/api/v2/walls/power/off")).status, 402);
  assert.equal(pc.link.status().connected, true, "it stays connected, so paying brings it back at once");

  assert.match((await owner.raw("POST", `/venues/${V}/subscribe`, {})).headers.location, /^https:\/\/stripe\.test/);
  const asked = stripe.calls.at(-1)!.form;
  assert.equal(asked.get("mode"), "subscription");
  assert.equal(asked.get("line_items[0][price]"), "price_x");
  assert.equal(asked.get("subscription_data[metadata][venue]"), id);

  const sub = (stripe.subs.sub_1 = { id: "sub_1", customer: "cus_1", status: "active", metadata: { venue: id } });
  assert.equal(await tell("checkout.session.completed", { subscription: "sub_1" }, { secret: "wrong" }), 400);
  assert.equal(await tell("checkout.session.completed", { subscription: "sub_1" }, { at: Date.now() - 3_600_000 }), 400);
  assert.equal(await state(), 402);
  assert.equal(await tell("checkout.session.completed", { subscription: "sub_1" }), 200);
  await until(async () => (await state()) === 200, 7000);
  assert.equal((await owner.raw("POST", `/venues/${V}/subscribe`, {})).status, 409, "never charged twice");
  assert.match((await owner.raw("POST", `/venues/${V}/billing`, {})).headers.location, /^https:\/\/stripe\.test/);

  // A late message saying "deleted" loses to what Stripe says now.
  await tell("customer.subscription.deleted", { id: "sub_1", status: "canceled" });
  assert.equal(await state(), 200);
  sub.status = "past_due";
  await tell("customer.subscription.updated", { id: "sub_1" });
  assert.equal(await state(), 200);
  const day = 86_400_000, since = (n: number) => ({ billing: "past_due", disabled: false, past_due_since: new Date(Date.now() - n * day) });
  assert.ok(paidUp(since(13)) && !paidUp(since(15)));
  sub.status = "canceled";
  await tell("customer.subscription.updated", { id: "sub_1" });
  await until(async () => (await state()) === 402, 7000);
  // Starting again: the ended subscription's leftovers don't matter.
  stripe.subs.sub_2 = { id: "sub_2", customer: "cus_1", status: "active", metadata: { venue: id } };
  await tell("customer.subscription.created", { id: "sub_2" });
  await tell("customer.subscription.deleted", { id: "sub_1" });
  await until(async () => (await state()) === 200, 7000);
  assert.ok(!signed("x", Buffer.from("a"), undefined) && !signed("x", Buffer.from("a"), "t=1,v1=zz"));
  await operator.post(`/operator/${V}`, { do: "off" });
  await until(async () => (await state()) === 402, 7000);
  await operator.post(`/operator/${V}`, { do: "on" });
  await until(async () => (await state()) === 200, 7000);
});

test("a copy that stops, or dies, hands its venues to another", async () => {
  await owner.get(`/open/${V}`);
  const holder = c.pods.find((p) => p.hub.size)!;
  const others = c.pods.filter((p) => p !== holder);
  // One public address: whichever copies are up answer. The venue's address points at a live one.
  (pc.link as any).saved.url = `http://127.0.0.1:${others[0].cfg.port}`;
  owner.pod = others[1];
  const panel = owner.live(V);
  await until(() => panel.states.length);
  const started = Date.now();
  await holder.hub.drain(0);
  await until(async () => (await owner.raw("GET", at("/api/state"))).status === 200);
  assert.ok(Date.now() - started < 5000);
  await until(() => panel.code === 1012); // the panel comes back by itself after this
  // Dying without a word: its connections break, and its name stays in the table.
  const id = (await c.db.query("select id from venues where slug = $1", [V])).rows[0].id;
  await until(() => others[0].hub.size === 1);
  await c.db.query("update venues set pod = '127.0.0.1:1', last_seen = now() where id = $1", [id]);
  assert.equal((await owner.raw("GET", at("/api/state"))).status, 200, "known a moment ago, still right");
  await new Promise((r) => setTimeout(r, 3100));
  const wait = async () => {
    const t = Date.now();
    assert.equal((await owner.raw("GET", at("/api/state"))).status, 503);
    return Date.now() - t;
  };
  assert.ok((await wait()) < 8000, "waits a moment, since it may be moving");
  await c.db.query("update venues set pod = null, conn = null, last_seen = now() - interval '1 minute' where id = $1", [id]);
  await new Promise((r) => setTimeout(r, 3100));
  assert.ok((await wait()) < 500, "a venue that has been gone for a while is said to be gone at once");
});

test("the copies' own door needs the shared secret", async () => {
  const id = "00000000-0000-0000-0000-000000000000";
  const res = await fetch(`http://127.0.0.1:${c.pods[0].cfg.internalPort}/venues/${id}/ask`, { method: "POST", body: "{}" });
  assert.equal(res.status, 403);
});
