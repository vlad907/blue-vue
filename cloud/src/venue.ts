import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import { MAX_BODY, allowedRemotely } from "../../src/cloud/protocol.ts";
import { Problem, SESSION_DAYS, Visitors, type Visitor, cookieName, hashOf, newSession, newToken, paidUp, readCookie, record, same, setCookie } from "./access.ts";
import type { Config } from "./config.ts";
import type { Db } from "./db.ts";
import { html, page } from "./html.ts";
import { type Hub, collect, refuse } from "./hub.ts";

// A venue's own address (<venue>.remote…): signs people in, checks what they may do, and hands the
// rest to the venue. The pages come from the venue's own PC, so each venue has an address, a cookie
// and a session to itself: one venue's PC can't act on another, or on the account pages.

const CHECK_AGAIN = 15_000; // how soon an open panel notices that its user was removed
const SIGN_IN = 4401; // the panel reloads on this, which leads to signing in

export class VenueSite {
  readonly visitors: Visitors;
  private wss = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: { threshold: 1024, serverNoContextTakeover: true, clientNoContextTakeover: true, concurrencyLimit: 10 } });
  private recent = new Map<string, { n: number; at: number }>();

  constructor(private cfg: Config, private db: Db, private hub: Hub) {
    this.visitors = new Visitors(db, cfg);
  }

  /** The venue an address belongs to, or undefined for the account pages. */
  slugOf(host: string | undefined) {
    const end = `.${this.cfg.host}`;
    return host?.toLowerCase().endsWith(end) ? host.toLowerCase().slice(0, -end.length) : undefined;
  }

  get open() {
    return this.wss.clients.size;
  }

  async handle(req: IncomingMessage, res: ServerResponse, slug: string) {
    if (!/^[a-z0-9-]{3,40}$/.test(slug)) return void res.writeHead(404).end();
    const url = req.url ?? "/";
    const path = url.split("?")[0];
    const wantsPage = req.method === "GET" && !path.startsWith("/api/") && !path.startsWith("/assets/");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("x-frame-options", "DENY");
    res.setHeader("referrer-policy", "same-origin");
    if (this.cfg.secure) res.setHeader("strict-transport-security", "max-age=31536000");
    const fail = (status: number, message: string, title = "Not available") => {
      if (res.headersSent) return res.destroy();
      res.setHeader("cache-control", "no-store");
      if (!wantsPage) return void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: message }));
      const away = status === 503;
      res.writeHead(status, { "content-type": "text/html; charset=utf-8" }).end(page(title, html`<section><p>${message}</p>${away && html`<p class="muted">This page tries again by itself.</p>`}<a class="btn" href="${this.cfg.origin}/">Your venues</a></section>`, { small: true, refresh: away ? 10 : undefined }));
    };
    try {
      if (path === "/_cloud/venues") return void res.writeHead(302, { location: `${this.cfg.origin}/` }).end();
      if (path === "/_cloud/enter") return await this.enter(req, res, slug, fail);
      const v = await this.visitors.of(req, slug);
      if (!v) {
        if (!wantsPage) return void res.writeHead(401, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({ error: "Sign in again", signIn: true }));
        // The state comes back with the ticket, so a ticket only works in the browser that asked for it.
        const state = newToken();
        return void res.writeHead(302, { "set-cookie": setCookie(this.cfg, "bluvu_state", state, 600), "cache-control": "no-store", location: `${this.cfg.origin}/open/${slug}?state=${state}` }).end();
      }
      if (!paidUp(v.venue)) return fail(402, v.role === "owner" ? "Remote control is paused for this venue because its subscription isn't active. You can restart it from Your venues." : "Remote control is paused for this venue. Its owner can turn it back on.", "Paused");
      if (!v.venue.paired) return fail(503, "This venue's PC isn't connected to Bluvu.", "Venue not connected");
      const method = req.method === "HEAD" ? "GET" : req.method ?? "";
      if (!allowedRemotely(method, url)) return fail(404, path.startsWith("/admin") ? "The admin can only be opened inside the venue." : "This isn't available outside the venue.");
      let body: string | undefined;
      if (method === "POST") {
        if (req.headers.origin !== this.cfg.venueOrigin(slug)) return fail(403, "That came from another site");
        if (v.role === "viewer") return fail(403, "You can look, but not change anything. The venue's owner can change that.");
        if (!this.pace(v.user.id)) return fail(429, "That's a lot at once. Wait a moment.");
        body = String(await collect(req, MAX_BODY));
      }
      const a = await this.hub.ask(v.venue.id, { method: method as "GET" | "POST", path: url, body }).catch((err) => {
        // A press that may or may not have arrived belongs in the record as well.
        if (method === "POST") this.note(v, url, false);
        throw err;
      });
      if (method === "POST") this.note(v, a.label ?? url, a.status < 400);
      // The panel names its script and styles by content, so those never change; everything else is fresh.
      const asset = path.startsWith("/assets/") && a.status === 200;
      const headers: Record<string, string | number> = {
        "content-type": a.type || "application/octet-stream",
        "content-length": a.body.length,
        "cache-control": asset ? "private, max-age=31536000, immutable" : "no-store",
      };
      if (a.encoding === "gzip") headers["content-encoding"] = "gzip";
      if (a.signal && /^[\w -]{1,40}$/.test(a.signal)) headers["x-signal"] = a.signal;
      res.writeHead(a.status, headers).end(req.method === "HEAD" ? undefined : a.body);
    } catch (err) {
      if (err instanceof Problem) return fail(err.statusCode, err.message, err.statusCode === 503 ? "Venue not connected" : undefined);
      console.error("[venue]", err);
      fail(500, "Something went wrong. Try again in a moment.");
    }
  }

  /** Coming from the account pages with a ticket: becomes a session for this venue only. */
  private async enter(req: IncomingMessage, res: ServerResponse, slug: string, fail: (s: number, m: string, t?: string) => void) {
    const q = new URL(req.url!, this.cfg.origin).searchParams;
    const state = readCookie(req, cookieName(this.cfg, "bluvu_state"));
    const again = () => void res.writeHead(302, { location: "/", "cache-control": "no-store" }).end();
    if (!state || !same(state, q.get("state") ?? "")) return again();
    const { rows } = await this.db.query(
      `delete from links l using venues v where l.id = $1 and l.kind = 'ticket' and v.id = l.venue_id and v.slug = $2 and l.expires_at > now()
       returning l.user_id, l.session, v.id`, [hashOf(q.get("ticket") ?? ""), slug]);
    if (!rows[0]) return fail(400, "That link was used already or is too old. Open the venue again from Your venues.");
    const token = await newSession(this.db, rows[0].user_id, { id: rows[0].id, parent: rows[0].session });
    res.writeHead(302, { "set-cookie": [setCookie(this.cfg, "bluvu_venue", token, SESSION_DAYS * 86400), setCookie(this.cfg, "bluvu_state", "", 0)], location: "/", "cache-control": "no-store" }).end();
  }

  /** The panel's live connection. */
  async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, slug: string) {
    if (req.url !== "/ws") return refuse(socket, 404);
    if (req.headers.origin !== this.cfg.venueOrigin(slug)) return refuse(socket, 403);
    let v: Visitor | undefined, way;
    try {
      v = await this.visitors.of(req, slug);
      way = v && paidUp(v.venue) && v.venue.paired ? await this.hub.find(v.venue.id) : undefined;
    } catch {
      return refuse(socket, 503);
    }
    const allowed = v && paidUp(v.venue);
    if (allowed && !way) return refuse(socket, 503);
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      if (!allowed || !way) return ws.close(SIGN_IN);
      let alive = true;
      ws.on("pong", () => (alive = true));
      ws.on("error", () => {});
      // Somebody on a slow phone gets the newest state when the line is free, not every one in between.
      let late: string | undefined;
      let timer: NodeJS.Timeout | undefined;
      const send = (text: string) => {
        if (ws.bufferedAmount < 256 * 1024) return ws.send(text);
        late = text;
        timer ??= setInterval(() => {
          if (ws.bufferedAmount > 64 * 1024 || !late) return;
          ws.send(late);
          late = undefined;
          clearInterval(timer);
          timer = undefined;
        }, 500);
      };
      const stop = way.watch(send, () => ws.close(1012));
      const check = setInterval(async () => {
        if (!alive) return ws.terminate();
        alive = false;
        ws.ping();
        const now = await this.visitors.of(req, slug).catch(() => v);
        if (!now || !paidUp(now.venue)) ws.close(SIGN_IN);
      }, CHECK_AGAIN);
      ws.on("close", () => {
        clearInterval(check);
        clearInterval(timer);
        stop();
      });
    });
  }

  /** Lets go of open panels; they come back through another copy. */
  close() {
    for (const ws of this.wss.clients) ws.close(1012);
  }

  private pace(user: string) {
    const now = Date.now();
    const r = this.recent.get(user);
    if (!r || now - r.at > 5000) {
      if (this.recent.size > 10_000) this.recent.clear();
      this.recent.set(user, { n: 1, at: now });
      return true;
    }
    return ++r.n <= 100;
  }

  private note(v: Visitor, what: string, ok: boolean) {
    record(this.db, v.venue.id, v.user.name, what, ok).catch((err) => console.error(`[venue] activity: ${err.message}`));
  }
}
