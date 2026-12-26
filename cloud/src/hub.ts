import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { CLOSE, MAX_ANSWER, MAX_BODY, type ToCloud, type ToVenue } from "../../src/cloud/protocol.ts";
import { Problem, hashOf, same } from "./access.ts";
import type { Config } from "./config.ts";
import type { Db } from "./db.ts";

// Every venue keeps one connection open to one copy ("pod") of this service, whichever the load
// balancer picked. The venues table says which. A person's request can land on any other copy,
// which passes it on to the right one directly. So copies can be added and removed freely, and
// none of them holds anything that can't be rebuilt.

const PING = 20_000;
const SILENCE = 50_000;
const BEAT = 20_000;
export const STALE = "75 seconds"; // a copy that died without a word stops counting after this
const MOST_WAITING = 200; // unanswered requests for one venue
const MOVING = 6000;
const LINGER = 10_000; // keep the live state coming a moment after the last person leaves

export interface Ask { method: "GET" | "POST"; path: string; body?: string }
export interface Answer { status: number; type?: string; encoding?: string; signal?: string; label?: string; body: Buffer }
/** The way to a venue, whether its connection is here or on another copy. */
export interface Way {
  ask(req: Ask): Promise<Answer>;
  /** Live states as text, until `closed`. Returns the way to stop. */
  watch(state: (text: string) => void, closed: () => void): () => void;
}

/** A scene waits for TVs to come on, so it gets longer. */
const patience = (path: string) => (path.startsWith("/api/v2/scenes/") ? 180_000 : 45_000);
const notHere = () => new Problem(503, "The venue isn't connected right now");

class Tunnel extends EventEmitter implements Way {
  readonly conn = randomUUID();
  private next = 1;
  private waiting = new Map<number, { done: (a: Answer) => void; fail: (e: Error) => void; timer: NodeJS.Timeout; head?: Extract<ToCloud, { t: "res" }> }>();
  private lastState?: string;
  private live = false;
  private linger?: NodeJS.Timeout;
  private ping: NodeJS.Timeout;
  private heard = Date.now();

  constructor(readonly venue: string, readonly ws: WebSocket) {
    super();
    this.setMaxListeners(0);
    ws.on("message", (data, binary) => {
      this.heard = Date.now();
      try {
        binary ? this.body(data as Buffer) : this.message(JSON.parse(String(data)));
      } catch {
        ws.close(1003);
      }
    });
    ws.on("pong", () => (this.heard = Date.now()));
    ws.on("error", () => {});
    this.ping = setInterval(() => (Date.now() - this.heard > SILENCE ? ws.terminate() : ws.ping()), PING);
    ws.on("close", () => {
      clearInterval(this.ping);
      clearTimeout(this.linger);
      for (const w of this.waiting.values()) {
        clearTimeout(w.timer);
        w.fail(new Problem(502, "The venue's connection dropped. Check whether that worked before trying again."));
      }
      this.waiting.clear();
      this.emit("gone");
      this.removeAllListeners();
    });
  }

  get watching() {
    return this.listenerCount("state");
  }

  ask(req: Ask): Promise<Answer> {
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(notHere());
    if (this.waiting.size >= MOST_WAITING) return Promise.reject(new Problem(503, "The venue is busy. Try again in a moment."));
    const id = this.next;
    this.next = (this.next % 0xffffffff) + 1;
    return new Promise((done, fail) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        fail(new Problem(504, "The venue took too long to answer"));
      }, patience(req.path));
      this.waiting.set(id, { done, fail, timer });
      this.send({ t: "req", id, ...req });
    });
  }

  watch(state: (text: string) => void, closed: () => void) {
    this.on("state", state);
    this.on("gone", closed);
    clearTimeout(this.linger);
    if (!this.live) {
      this.live = true;
      this.send({ t: "live", on: true });
    } else if (this.lastState) state(this.lastState);
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      this.off("state", state);
      this.off("gone", closed);
      if (this.watching) return;
      clearTimeout(this.linger);
      this.linger = setTimeout(() => {
        this.live = false;
        this.lastState = undefined;
        this.send({ t: "live", on: false });
      }, LINGER);
    };
  }

  private send(msg: ToVenue) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private message(msg: ToCloud) {
    if (msg.t === "state") {
      if (!this.live) return;
      this.lastState = JSON.stringify({ type: "state", state: msg.state });
      this.emit("state", this.lastState);
    } else if (msg.t === "res") {
      const w = this.waiting.get(msg.id);
      if (!w) return; // it took too long and was given up on
      if (msg.body) w.head = msg;
      else this.finish(msg.id, msg, Buffer.alloc(0));
    }
  }

  private body(data: Buffer) {
    const id = data.readUInt32BE(0);
    const head = this.waiting.get(id)?.head;
    if (head) this.finish(id, head, data.subarray(4));
  }

  private finish(id: number, { status, type, encoding, signal, label }: Extract<ToCloud, { t: "res" }>, body: Buffer) {
    const w = this.waiting.get(id)!;
    clearTimeout(w.timer);
    this.waiting.delete(id);
    w.done({ status: Number.isInteger(status) && status >= 200 && status < 600 ? status : 502, type, encoding, signal, label, body });
  }
}

/** A venue whose connection is on another copy. */
class Elsewhere implements Way {
  private live?: WebSocket;
  private watchers = new Map<symbol, { state: (t: string) => void; closed: () => void }>();
  private lastState?: string;

  constructor(private hub: Hub, private venue: string, readonly pod: string) {}

  ask(req: Ask): Promise<Answer> {
    return new Promise((done, fail) => {
      const body = JSON.stringify(req);
      const r = httpRequest(`http://${this.pod}/venues/${this.venue}/ask`, {
        method: "POST",
        headers: { "x-internal": this.hub.cfg.secret, "content-length": Buffer.byteLength(body) },
        timeout: patience(req.path) + 5000,
      }, async (res) => {
        try {
          const data = await collect(res, MAX_ANSWER + 1024);
          if (res.statusCode !== 200) {
            // It moved since we last looked. The command never reached the venue.
            if (res.statusCode === 404) this.hub.lost(this.venue);
            const { error } = JSON.parse(String(data)) as { error: string };
            return fail(res.statusCode === 404 ? new Moved() : new Problem(res.statusCode ?? 502, error));
          }
          const head = JSON.parse(Buffer.from(String(res.headers["x-answer"]), "base64").toString());
          done({ ...head, body: data });
        } catch {
          fail(new Problem(502, "The venue's connection dropped. Check whether that worked before trying again."));
        }
      });
      const connecting = setTimeout(() => r.destroy(new Error("no answer")), 1500);
      let connected = false;
      r.on("socket", (s) => {
        const ok = () => {
          connected = true;
          clearTimeout(connecting);
        };
        s.connecting ? s.once("connect", ok) : ok();
      });
      r.on("timeout", () => r.destroy());
      r.on("error", () => {
        clearTimeout(connecting);
        this.hub.lost(this.venue);
        fail(connected ? new Problem(502, "The venue's connection dropped. Check whether that worked before trying again.") : new Moved());
      });
      r.end(body);
    });
  }

  watch(state: (t: string) => void, closed: () => void) {
    const key = Symbol();
    this.watchers.set(key, { state, closed });
    if (!this.live) this.open();
    else if (this.lastState) state(this.lastState);
    return () => {
      this.watchers.delete(key);
      if (!this.watchers.size) this.shut();
    };
  }

  private open() {
    const ws = new WebSocket(`ws://${this.pod}/venues/${this.venue}/live`, { headers: { "x-internal": this.hub.cfg.secret }, handshakeTimeout: 3000, perMessageDeflate: false });
    this.live = ws;
    let heard = Date.now();
    const check = setInterval(() => (Date.now() - heard > SILENCE ? ws.terminate() : ws.readyState === WebSocket.OPEN && ws.ping()), PING);
    ws.on("pong", () => (heard = Date.now()));
    ws.on("message", (data) => {
      this.lastState = String(data);
      for (const w of [...this.watchers.values()]) w.state(this.lastState);
    });
    ws.on("error", () => {});
    ws.on("close", () => {
      clearInterval(check);
      if (this.live !== ws) return;
      this.live = undefined;
      this.lastState = undefined;
      this.hub.lost(this.venue);
      const all = [...this.watchers.values()];
      this.watchers.clear();
      for (const w of all) w.closed();
    });
  }

  private shut() {
    const ws = this.live;
    this.live = undefined;
    this.lastState = undefined;
    ws?.close();
  }
}

/** The other copy doesn't have the venue; nothing was sent, so it's safe to look again. */
class Moved extends Error {}

export class Hub {
  private here = new Map<string, Tunnel>();
  private elsewhere = new Map<string, { way: Elsewhere; until: number }>();
  private wss = new WebSocketServer({ noServer: true, maxPayload: MAX_ANSWER + 1024, perMessageDeflate: { threshold: 1024, serverNoContextTakeover: true, clientNoContextTakeover: true, concurrencyLimit: 10 } });
  private inside = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
  private beat?: NodeJS.Timeout;
  readonly address: string;
  draining = false;
  counts = { asked: 0, passedOn: 0 };

  constructor(readonly cfg: Config, private db: Db) {
    this.address = `${cfg.podAddress.includes(":") ? `[${cfg.podAddress}]` : cfg.podAddress}:${cfg.internalPort}`;
  }

  start() {
    this.beat = setInterval(() => void this.stillHere().catch((err) => console.error(`[hub] ${err.message}`)), BEAT);
  }

  get size() {
    return this.here.size;
  }
  get watching() {
    return [...this.here.values()].reduce((n, t) => n + t.watching, 0);
  }

  // --- Venues calling in ---------------------------------------------------------

  async connect(req: IncomingMessage, socket: import("node:stream").Duplex, head: Buffer) {
    const token = /^Bearer ([\w-]{20,100})$/.exec(req.headers.authorization ?? "")?.[1];
    if (this.draining) return refuse(socket, 503);
    let venue: { id: string } | undefined;
    try {
      if (token) venue = (await this.db.query("select id from venues where token = $1", [hashOf(token)])).rows[0];
    } catch {
      return refuse(socket, 503);
    }
    if (!venue) return refuse(socket, 401);
    const version = String(req.headers["x-bluvu-version"] ?? "").slice(0, 40);
    this.wss.handleUpgrade(req, socket, head, (ws) => void this.accept(venue.id, ws, version));
  }

  private async accept(id: string, ws: WebSocket, version: string) {
    const t = new Tunnel(id, ws);
    const old = this.here.get(id);
    this.here.set(id, t);
    old?.ws.close(CLOSE.replaced);
    t.once("gone", () => {
      if (this.here.get(id) === t) this.here.delete(id);
      // Only if it hasn't come back somewhere else in the meantime.
      this.db.query("update venues set pod = null, conn = null, last_seen = now() where id = $1 and conn = $2", [id, t.conn]).catch(() => {});
    });
    try {
      await this.db.query("update venues set pod = $2, conn = $3, connected_at = now(), last_seen = now(), version = $4 where id = $1", [id, this.address, t.conn, version]);
      if (ws.readyState !== WebSocket.OPEN) await this.db.query("update venues set pod = null, conn = null where id = $1 and conn = $2", [id, t.conn]);
    } catch {
      ws.close(1013); // the venue tries again
    }
  }

  /** Says these venues are still here, and lets go of any that connected elsewhere or were unpaired. */
  private async stillHere() {
    const mine = [...this.here.values()];
    if (!mine.length) return;
    const { rows } = await this.db.query("update venues set last_seen = now() where conn = any($1::uuid[]) returning conn", [mine.map((t) => t.conn)]);
    const ok = new Set(rows.map((r) => r.conn));
    const lost = mine.filter((t) => !ok.has(t.conn) && t.ws.readyState === WebSocket.OPEN);
    if (!lost.length) return;
    const { rows: known } = await this.db.query("select id, conn, token is not null as paired from venues where id = any($1::uuid[])", [lost.map((t) => t.venue)]);
    for (const t of lost) {
      const v = known.find((k) => k.id === t.venue);
      // Its row lost our name for no reason we know (a slow write): the venue just connects again.
      t.ws.close(!v?.paired ? CLOSE.unknown : v.conn ? CLOSE.replaced : CLOSE.moving);
    }
  }

  // --- People reaching a venue -----------------------------------------------------

  /** `lost` a venue's whereabouts: look them up again next time. */
  lost(id: string) {
    this.elsewhere.delete(id);
  }

  async find(id: string): Promise<Way | undefined> {
    const here = this.here.get(id);
    if (here?.ws.readyState === WebSocket.OPEN) return here;
    const known = this.elsewhere.get(id);
    if (known && known.until > Date.now()) return known.way;
    const { rows } = await this.db.query(`select pod from venues where id = $1 and last_seen > now() - interval '${STALE}'`, [id]);
    const pod: string | null = rows[0]?.pod ?? null;
    if (!pod || pod === this.address) {
      this.lost(id);
      return undefined;
    }
    // Keep the same object while it's the same copy, so everyone here shares its one live feed.
    const way = known?.way.pod === pod ? known.way : new Elsewhere(this, id, pod);
    if (this.elsewhere.size > 50_000) this.elsewhere.clear();
    this.elsewhere.set(id, { way, until: Date.now() + 3000 });
    return way;
  }

  async ask(id: string, req: Ask): Promise<Answer> {
    this.counts.asked++;
    // A venue that was here a moment ago is most likely moving to another copy, which takes a second
    // or two. Nothing has been sent to it yet, so waiting for it beats telling somebody to press again.
    const until = Date.now() + MOVING;
    for (;;) {
      const way = await this.find(id);
      if (way) {
        if (way instanceof Elsewhere) this.counts.passedOn++;
        try {
          return await way.ask(req);
        } catch (err) {
          if (!(err instanceof Moved)) throw err;
        }
      } else if (!(await this.db.query("select 1 from venues where id = $1 and token is not null and last_seen > now() - interval '10 seconds'", [id])).rowCount) throw notHere();
      if (Date.now() > until) throw notHere();
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  // --- The other copies asking this one ----------------------------------------------

  async inner(req: IncomingMessage, res: ServerResponse) {
    const say = (status: number, error: string) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error }));
    const id = this.innerVenue(req, "ask");
    if (id === null) return say(403, "no");
    const t = id && this.here.get(id);
    if (!t || t.ws.readyState !== WebSocket.OPEN) {
      req.resume();
      return say(404, "not here");
    }
    try {
      const { body, ...head } = await t.ask(JSON.parse(String(await collect(req, MAX_BODY * 2))));
      res.writeHead(200, { "x-answer": Buffer.from(JSON.stringify(head)).toString("base64"), "content-length": body.length }).end(body);
    } catch (err) {
      say(err instanceof Problem ? err.statusCode : 502, err instanceof Error ? err.message : "failed");
    }
  }

  innerLive(req: IncomingMessage, socket: import("node:stream").Duplex, head: Buffer) {
    const id = this.innerVenue(req, "live");
    const t = id && this.here.get(id);
    if (!t) return refuse(socket, id === null ? 403 : 404);
    this.inside.handleUpgrade(req, socket, head, (ws) => {
      const stop = t.watch((text) => ws.bufferedAmount < 4 * 1024 * 1024 && ws.send(text), () => ws.close(1012));
      ws.on("close", stop);
      ws.on("error", () => {});
    });
  }

  private innerVenue(req: IncomingMessage, what: string): string | null | undefined {
    if (!same(String(req.headers["x-internal"] ?? ""), this.cfg.secret)) return null;
    return new RegExp(`^/venues/([0-9a-f-]{36})/${what}$`).exec(req.url ?? "")?.[1];
  }

  /** Sends the venues to the other copies, spread over a few seconds, before this one stops. */
  async drain(over = 5000) {
    this.draining = true;
    clearInterval(this.beat);
    const all = [...this.here.values()];
    await Promise.all(all.map(async (t, i) => {
      await new Promise((r) => setTimeout(r, (i / all.length) * over));
      t.ws.close(CLOSE.moving);
      await new Promise((r) => (t.ws.readyState === WebSocket.CLOSED ? r(0) : (t.ws.once("close", r), setTimeout(r, 2000))));
      t.ws.terminate();
    }));
  }
}

export async function collect(stream: IncomingMessage, most: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const p of stream) {
    size += p.length;
    if (size > most) throw new Problem(413, "That's too big");
    parts.push(p);
  }
  return Buffer.concat(parts);
}

const REASON: Record<number, string> = { 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 503: "Service Unavailable" };
export function refuse(socket: import("node:stream").Duplex, status: number) {
  socket.end(`HTTP/1.1 ${status} ${REASON[status] ?? "Error"}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}
