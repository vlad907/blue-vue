import { randomInt } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { FastifyInstance } from "fastify";
import WebSocket from "ws";
import { z } from "zod";
import type { Engine } from "../engine/index.ts";
import { VERSION } from "../paths.ts";
import type { StateStore, SystemState } from "../state.ts";
import { CLOSE, MAX_ANSWER, MAX_BODY, type ToCloud, type ToVenue, allowedRemotely } from "./protocol.ts";

// Remote control: this server calls the Bluvu cloud and keeps that one connection open, and people
// signed in there use the touch panel through it. Nothing is opened on the venue's router, and the
// panel inside the venue doesn't depend on any of this.
//
// The key the cloud gave this venue is in data/cloud.json, not in the site, because the site can be
// read without signing in and goes into backups.

const zip = promisify(gzip);
const STATE_EVERY = 250; // ms: a busy wall changes many times a second
const SILENCE = 50_000; // the cloud pings every 20 s
const FileSchema = z.object({ url: z.string(), token: z.string(), venue: z.string(), address: z.string() });
type Saved = z.infer<typeof FileSchema>;

export const DEFAULT_CLOUD = process.env.BLUEVUE_CLOUD_URL ?? "https://remote.bluvu.video";

export interface CloudOptions {
  log?: (text: string) => void;
  /** The longest wait between tries (tests shorten it). */
  maxWait?: number;
}

export class CloudLink {
  private file: string;
  private saved?: Saved;
  private ws?: WebSocket;
  private app?: FastifyInstance;
  private timer?: NodeJS.Timeout;
  private quiet?: NodeJS.Timeout;
  private stateTimer?: NodeJS.Timeout;
  private live = false;
  private tries = 0;
  private stopped = true;
  private connectedAt?: number;
  private error?: string;
  private onState = () => {
    this.stateTimer ??= setTimeout(() => this.sendState(), STATE_EVERY);
  };

  constructor(private engine: Engine, private state: StateStore, dataDir: string, private opts: CloudOptions = {}) {
    this.file = join(dataDir, "cloud.json");
    try {
      if (existsSync(this.file)) this.saved = FileSchema.parse(JSON.parse(readFileSync(this.file, "utf8").replace(/^\uFEFF/, "")));
    } catch (err) {
      console.error(`[cloud] couldn't read ${this.file}, so remote control is off: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** `app` is the server whose touch panel is offered. */
  start(app: FastifyInstance) {
    this.app = app;
    this.stopped = false;
    this.connect();
  }

  stop() {
    this.stopped = true;
    this.drop();
  }

  status() {
    return {
      paired: !!this.saved,
      connected: this.connectedAt !== undefined,
      since: this.connectedAt,
      cloud: this.saved?.url ?? DEFAULT_CLOUD,
      venue: this.saved?.venue,
      address: this.saved?.address,
      watching: this.live,
      error: this.error,
    };
  }

  /** Trades the code from the cloud's page for this venue's own key. */
  async pair(url: string, code: string) {
    const base = new URL(url);
    const home = base.hostname === "localhost" || base.hostname.endsWith(".localhost") || base.hostname === "127.0.0.1";
    if (base.protocol !== "https:" && !(base.protocol === "http:" && home)) throw new Error("The cloud address must start with https://");
    let res: Response;
    try {
      res = await fetch(new URL("/api/pair", base), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, version: VERSION }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new Error("The Bluvu cloud can't be reached. Is this PC on the internet?");
    }
    const answer = (await res.json().catch(() => ({}))) as Record<string, string>;
    if (!res.ok) throw new Error(answer.error ?? `The Bluvu cloud answered ${res.status}`);
    this.saved = FileSchema.parse({ ...answer, url: base.origin });
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.saved, null, 2) + "\n", { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
    this.error = undefined;
    this.tries = 0;
    this.drop();
    this.connect();
  }

  /** Turns remote control off here, whatever the cloud thinks. */
  forget() {
    this.saved = undefined;
    this.error = undefined;
    rmSync(this.file, { force: true });
    this.drop();
  }

  private log(text: string) {
    (this.opts.log ?? ((t: string) => console.log(`[cloud] ${t}`)))(text);
  }

  private drop() {
    clearTimeout(this.timer);
    clearTimeout(this.quiet);
    this.setLive(false);
    this.connectedAt = undefined;
    const ws = this.ws;
    this.ws = undefined;
    ws?.removeAllListeners();
    ws?.on("error", () => {});
    ws?.terminate();
  }

  private connect() {
    if (this.stopped || !this.saved || !this.app) return;
    const ws = new WebSocket(`${this.saved.url.replace(/^http/, "ws")}/connect`, {
      headers: { authorization: `Bearer ${this.saved.token}`, "x-bluvu-version": VERSION },
      handshakeTimeout: 15_000,
      maxPayload: 1024 * 1024,
      perMessageDeflate: { threshold: 1024, serverNoContextTakeover: true, clientNoContextTakeover: true },
    });
    this.ws = ws;
    const heard = () => {
      clearTimeout(this.quiet);
      this.quiet = setTimeout(() => ws.terminate(), SILENCE);
    };
    ws.on("open", () => {
      this.connectedAt = Date.now();
      this.error = undefined;
      heard();
      this.log(`connected to ${this.saved?.url}`);
    });
    ws.on("ping", heard);
    ws.on("message", (data, binary) => {
      heard();
      if (binary) return;
      let msg: ToVenue;
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }
      if (msg.t === "live") this.setLive(msg.on);
      else if (msg.t === "req") void this.answer(ws, msg);
    });
    ws.on("unexpected-response", (_req, res) => {
      res.resume();
      this.error = res.statusCode === 401 ? "The Bluvu cloud doesn't know this venue any more. Connect again with a new code." : `The Bluvu cloud answered ${res.statusCode}`;
      ws.terminate();
      if (this.ws === ws) this.again(res.statusCode === 401 ? CLOSE.unknown : 0);
    });
    ws.on("error", (err) => {
      if (!this.error || this.connectedAt) this.error = `The Bluvu cloud can't be reached (${err.message})`;
    });
    ws.on("close", (code) => {
      if (this.ws !== ws) return;
      if (code === CLOSE.unknown) this.error = "The Bluvu cloud doesn't know this venue any more. Connect again with a new code.";
      else if (code === CLOSE.replaced) this.error = "Another PC connected as this venue";
      this.again(code);
    });
  }

  private again(code: number) {
    // Being connected for a minute counts as a good connection; one that drops at once keeps backing off.
    if (this.connectedAt && Date.now() - this.connectedAt > 60_000) this.tries = 0;
    const was = this.connectedAt !== undefined;
    this.drop();
    if (this.stopped || !this.saved) return;
    const max = this.opts.maxWait ?? 60_000;
    // Spread out, so that hundreds of venues don't all call at once when the cloud restarts.
    const wait =
      code === CLOSE.moving ? randomInt(100, 1500)
      : code === CLOSE.unknown ? 5 * 60_000
      : code === CLOSE.replaced ? 60_000
      : randomInt(500, 1000 + Math.min(1000 * 2 ** Math.min(this.tries, 10), 60_000));
    this.tries++;
    if (was) this.log(`connection lost${code ? ` (${code})` : ""}, trying again`);
    this.timer = setTimeout(() => this.connect(), Math.min(wait, max));
  }

  private setLive(on: boolean) {
    if (on === this.live) {
      if (on) this.sendState();
      return;
    }
    this.live = on;
    if (on) {
      this.state.on("change", this.onState);
      this.sendState();
    } else {
      this.state.off("change", this.onState);
      clearTimeout(this.stateTimer);
      this.stateTimer = undefined;
    }
  }

  private sendState() {
    clearTimeout(this.stateTimer);
    this.stateTimer = undefined;
    const ws = this.ws;
    if (ws?.readyState !== WebSocket.OPEN) return;
    // A slow line: wait for it to catch up rather than queueing old states.
    if (ws.bufferedAmount > 512 * 1024) return void (this.stateTimer = setTimeout(() => this.sendState(), 1000));
    this.send(ws, { t: "state", state: outsideState(this.state.state) });
  }

  private send(ws: WebSocket, msg: ToCloud) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  private async answer(ws: WebSocket, req: Extract<ToVenue, { t: "req" }>) {
    const refuse = (status: number, error: string) => this.reply(ws, req.id, { status, type: "application/json" }, Buffer.from(JSON.stringify({ error })));
    if (!allowedRemotely(req.method, req.path) || (req.body?.length ?? 0) > MAX_BODY) return refuse(404, "This isn't available outside the venue");
    try {
      const res = await this.app!.inject({
        method: req.method,
        url: req.path,
        ...(req.method === "POST" ? { headers: { "content-type": "application/json" }, payload: req.body || "{}" } : {}),
      });
      let body = res.rawPayload;
      if (req.path === "/api/ui" && res.statusCode === 200) body = Buffer.from(JSON.stringify(outsideUi(JSON.parse(res.payload))));
      if (body.length > MAX_ANSWER) return refuse(502, "The answer was too big to send");
      const type = String(res.headers["content-type"] ?? "");
      const encoding = body.length > 1024 && /json|javascript|css|html|svg/.test(type) ? "gzip" : undefined;
      if (encoding) body = await zip(body);
      const signal = res.headers["x-signal"];
      await this.reply(ws, req.id, { status: res.statusCode, type, encoding, signal: signal ? String(signal) : undefined, label: req.method === "POST" ? this.describe(req.path, req.body) : undefined }, body);
    } catch (err) {
      refuse(502, err instanceof Error ? err.message : String(err));
    }
  }

  private reply(ws: WebSocket, id: number, head: Omit<Extract<ToCloud, { t: "res" }>, "t" | "id" | "body">, body: Buffer) {
    this.send(ws, { t: "res", id, ...head, body: body.length > 0 });
    if (!body.length || ws.readyState !== WebSocket.OPEN) return;
    const frame = Buffer.allocUnsafe(4 + body.length);
    frame.writeUInt32BE(id, 0);
    body.copy(frame, 4);
    ws.send(frame, { compress: false });
  }

  /** What a press did, in the venue's own names, for the cloud's record of who changed what. */
  private describe(path: string, body?: string): string {
    const [, , , kind, id = "", ...rest] = path.split("?")[0].split("/").map(decodeURIComponent);
    const site = this.engine.site();
    let detail = "";
    try {
      const b = JSON.parse(body || "{}");
      const values = b.value !== undefined ? [b.value] : Object.values(b.params ?? {});
      detail = values.filter((v) => ["string", "number", "boolean"].includes(typeof v)).join(", ").slice(0, 80);
    } catch {}
    const text = (name: string, what: string) => `${name}: ${what.replace(/_/g, " ")}${detail ? ` (${detail})` : ""}`;
    switch (kind) {
      case "walls": return `All TVs: ${rest[0] ?? id}`;
      case "scenes": return `Scene: ${site.scenes.find((s) => s.id === id)?.name ?? id}`;
      case "agents": return `${site.agents.find((a) => a.id === id)?.name ?? id}: restart ${rest[1]}`;
      case "groups": return text(site.groups.find((g) => g.id === id)?.name ?? id, rest.slice(1).join(" "));
      default: {
        const device = site.devices.find((d) => d.id === id);
        const command = rest[0] === "commands" ? device && this.engine.profiles.get(device.profile)?.commands[rest[1]]?.label : undefined;
        return text(device?.name ?? id, command ?? rest.slice(1).join(" "));
      }
    }
  }
}

const PRIVATE = /^(host|port|mac|ir[A-Z].*)$|key|pass|token|secret|pin$/i;

/** The panel's layout without the venue's addresses and keys, which the panel doesn't use. */
export function outsideUi(ui: { devices: { settings?: Record<string, unknown> }[] } & Record<string, unknown>) {
  return {
    ...ui,
    remote: true,
    devices: ui.devices.map((d) => ({ ...d, settings: Object.fromEntries(Object.entries(d.settings ?? {}).filter(([k]) => !PRIVATE.test(k))) })),
  };
}

function outsideState(state: SystemState) {
  return { ...state, agents: Object.fromEntries(Object.entries(state.agents).map(([id, { host: _host, ...a }]) => [id, a])) };
}
