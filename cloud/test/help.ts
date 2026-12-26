import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { WebSocket } from "ws";
import { CloudLink } from "../../src/cloud/connector.ts";
import { ConfigSchema } from "../../src/config.ts";
import { ensureSite } from "../../src/engine/bootstrap.ts";
import { startEngine } from "../../src/engine/index.ts";
import { GracenoteGuide } from "../../src/guide/gracenote.ts";
import { buildServer } from "../../src/server.ts";
import { StateStore } from "../../src/state.ts";
import { operatorLink } from "../src/accounts.ts";
import { loadConfig } from "../src/config.ts";
import { startCloud } from "../src/index.ts";

const ADMIN = process.env.TEST_DATABASE_URL ?? "postgres://postgres:test@127.0.0.1:55432/bluvu";
export const WEBHOOK_SECRET = "whsec_test";

export const until = async (what: () => unknown | Promise<unknown>, ms = 8000) => {
  const end = Date.now() + ms;
  while (!(await what())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

/** Stripe, pretending: remembers what it was asked and answers with subscriptions the test sets. */
export async function pretendStripe() {
  const s = { calls: [] as { path: string; form: URLSearchParams }[], subs: {} as Record<string, any>, url: "", close: () => server.close() };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    s.calls.push({ path: req.url!, form: new URLSearchParams(body) });
    const sub = /^\/v1\/subscriptions\/(\w+)$/.exec(req.url!)?.[1];
    const answer = sub ? s.subs[sub] : { url: `https://stripe.test${req.url}` };
    res.writeHead(answer ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(answer ?? { error: { message: "no such subscription" } }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  s.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return s;
}

let port = 21000 + (process.pid % 2000) * 4;

/** Several copies of the service on one fresh database. All answer for the same public address. */
export async function cloud(copies: number, extra: Record<string, string> = {}) {
  const name = `t_${process.pid}_${port}`;
  const admin = new pg.Client(ADMIN);
  await admin.connect();
  await admin.query(`create database ${name}`);
  const url = ADMIN.replace(/\/\w+$/, `/${name}`);
  const start = () => {
    const p = port;
    port += 2;
    return startCloud(loadConfig({ PUBLIC_URL: "http://remote.localhost", DATABASE_URL: url, INTERNAL_SECRET: "s".repeat(40), PORT: String(p), INTERNAL_PORT: String(p + 1), POD_ADDRESS: "127.0.0.1", ...extra }));
  };
  const pods = await Promise.all(Array.from({ length: copies }, start));
  return {
    pods, start, db: pods[0].db,
    async end() {
      await Promise.all(pods.map((p) => p.stop(0)));
      await admin.query(`drop database ${name} with (force)`);
      await admin.end();
    },
  };
}
export type Pod = Awaited<ReturnType<typeof startCloud>>;

/** A browser: keeps cookies per address, follows redirects between them, and talks to whichever copy it's told. */
export class Browser {
  jar: Record<string, Record<string, string>> = {};
  constructor(public pod: Pod) {}

  private cookies(host: string) {
    return Object.entries(this.jar[host] ?? {}).map(([k, v]) => `${k}=${v}`).join("; ");
  }

  async raw(method: string, url: string, form?: Record<string, string> | string, headers: Record<string, string> = {}) {
    const u = new URL(url, "http://remote.localhost");
    const body = form === undefined ? undefined : typeof form === "string" ? form : new URLSearchParams(form).toString();
    return new Promise<{ status: number; headers: Record<string, any>; text: string; body: Buffer; url: string }>((ok, bad) => {
      const r = request({
        host: "127.0.0.1", port: this.pod.cfg.port, method, path: u.pathname + u.search,
        headers: { host: u.host, cookie: this.cookies(u.host), ...(method === "POST" ? { origin: u.origin } : {}), ...(body !== undefined ? { "content-type": typeof form === "string" ? "application/json" : "application/x-www-form-urlencoded", "content-length": Buffer.byteLength(body) } : {}), ...headers },
      }, async (res) => {
        const parts: Buffer[] = [];
        for await (const p of res) parts.push(p);
        for (const c of res.headers["set-cookie"] ?? []) {
          const [k, v] = c.split(";")[0].split("=", 2);
          (this.jar[u.host] ??= {})[k] = v;
          if (/Max-Age=0/.test(c)) delete this.jar[u.host][k];
        }
        const all = Buffer.concat(parts);
        ok({ status: res.statusCode!, headers: res.headers, body: all, text: String(all), url: u.href });
      });
      r.on("error", bad);
      r.end(body);
    });
  }

  async go(method: string, url: string, form?: Record<string, string>) {
    let res = await this.raw(method, url, form);
    for (let i = 0; i < 8 && res.headers.location && !res.headers.location.startsWith("https://stripe"); i++) res = await this.raw("GET", new URL(res.headers.location, res.url).href);
    return res;
  }
  get = (url: string) => this.go("GET", url);
  post = (url: string, form: Record<string, string> = {}) => this.go("POST", url, form);

  /** A press on the panel. */
  press = (venue: string, path: string, body: unknown = {}, headers = {}) => this.raw("POST", `http://${venue}.remote.localhost${path}`, JSON.stringify(body), headers);

  live(venue: string, headers: Record<string, string> = {}) {
    const host = `${venue}.remote.localhost`;
    const ws = new WebSocket(`ws://127.0.0.1:${this.pod.cfg.port}/ws`, { headers: { host, origin: `http://${host}`, cookie: this.cookies(host), ...headers } });
    const l = { ws, states: [] as any[], code: 0, refused: 0 };
    ws.on("message", (d) => l.states.push(JSON.parse(String(d)).state));
    ws.on("close", (c) => (l.code = c));
    ws.on("unexpected-response", (_q, r) => { l.refused = r.statusCode!; ws.terminate(); });
    ws.on("error", () => {});
    return l;
  }
}

/** A real Bluvu Control with simulated devices. */
export async function venuePc(site?: (s: any) => void) {
  const dir = mkdtempSync(join(tmpdir(), "bv-cloud-"));
  const file = join(dir, "system.json");
  writeFileSync(file, JSON.stringify({ simulate: true, guide: { enabled: false } }));
  const cfg = { ...ConfigSchema.parse({ simulate: true, dataDir: join(dir, "data"), guide: { enabled: false } }), file };
  ensureSite(cfg.dataDir, cfg.file);
  const state = new StateStore();
  state.setMaxListeners(200);
  const engine = startEngine(cfg.dataDir, state, true);
  if (site) {
    const s = structuredClone(engine.site());
    site(s);
    const saved = engine.store.save(s);
    if (saved.errors.length) throw new Error(saved.errors.join());
    engine.apply(saved.site!);
  }
  const link = new CloudLink(engine, state, cfg.dataDir, { log: () => {}, maxWait: 300 });
  const app = await buildServer({ cfg, state, engine, guide: new GracenoteGuide(cfg, state, () => engine.site().channels), cloud: link });
  await app.ready();
  link.start(app);
  return {
    dir, engine, state, app, link,
    /** The panel's address is the public one; the test sends the venue to a copy of its choice. */
    pairAt: (pod: Pod, code: string) => link.pair(`http://127.0.0.1:${pod.cfg.port}`, code),
    async end() {
      link.stop();
      await app.close();
      engine.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export const linkIn = (text: string) => /http:\/\/remote\.localhost(\/(?:join|password)\/[\w-]+)/.exec(text)![1];
export const codeIn = (text: string) => /class="code">([A-Z0-9]{4}-[A-Z0-9]{4})</.exec(text)![1];
export const PASSWORD = "correct horse battery";

/** Blue Arc's account, a venue, and its owner, all made through the real pages. */
export async function setUp(c: Awaited<ReturnType<typeof cloud>>, slug = "pour-house") {
  const operator = new Browser(c.pods[0]);
  await operator.post(/(\/join\/\S+)/.exec(await operatorLink(c.pods[0].cfg, c.db, "vlad@example.com"))![1], { name: "Vlad", password: PASSWORD });
  const added = await operator.post("/operator", { name: "Pour House", slug, email: "owner@example.com" });
  const owner = new Browser(c.pods[0]);
  await owner.post(linkIn(added.text), { name: "Olive Owner", password: PASSWORD });
  await operator.post(`/operator/${slug}`, { do: "free" });
  return { operator, owner };
}

export function stripeMessage(type: string, object: unknown, at = Date.now(), secret = WEBHOOK_SECRET) {
  const body = JSON.stringify({ type, data: { object } });
  const t = Math.floor(at / 1000);
  return { body, headers: { "stripe-signature": `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}` } };
}
