import { createHash, randomBytes, randomInt, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { promisify } from "node:util";
import type { Config } from "./config.ts";
import type { Db } from "./db.ts";

const scrypt = promisify(scryptCb) as (p: string, s: Buffer, n: number, o: object) => Promise<Buffer>;
const COST = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export class Problem extends Error {
  constructor(public statusCode: number, message: string) {
    super(message);
  }
}

export type Role = "owner" | "staff" | "viewer";
export interface User { id: string; email: string; name: string; operator: boolean }
export interface Venue {
  id: string; slug: string; name: string; disabled: boolean; billing: string; past_due_since: Date | null;
  stripe_customer: string | null; stripe_subscription: string | null; last_seen: Date | null; connected_at: Date | null; version: string | null; paired: boolean;
}
export const VENUE = "v.id, v.slug, v.name, v.disabled, v.billing, v.past_due_since, v.stripe_customer, v.stripe_subscription, v.last_seen, v.connected_at, v.version, v.token is not null as paired";

// --- Secrets: only their hashes are stored ------------------------------------

export const newToken = () => randomBytes(32).toString("base64url");
export const hashOf = (token: string) => createHash("sha256").update(token).digest();
export const same = (a: string, b: string) => timingSafeEqual(hashOf(a), hashOf(b));

/** A code short enough to type, without letters and digits that look alike. */
export function newCode() {
  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const c = Array.from({ length: 8 }, () => abc[randomInt(abc.length)]).join("");
  return `${c.slice(0, 4)}-${c.slice(4)}`;
}
export const plainCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");

export async function hashPassword(password: string) {
  if (password.length < 10) throw new Problem(400, "Use at least 10 characters for the password");
  if (password.length > 200) throw new Problem(400, "That password is too long");
  const salt = randomBytes(16);
  return `${salt.toString("base64")}.${(await scrypt(password, salt, 32, COST)).toString("base64")}`;
}

export async function checkPassword(password: string, stored: string | undefined) {
  // An unknown address takes as long as a wrong password, so neither gives away who has an account.
  const [salt, hash] = (stored ?? `${"A".repeat(22)}==.${"A".repeat(43)}=`).split(".").map((x) => Buffer.from(x, "base64"));
  return timingSafeEqual(await scrypt(password.slice(0, 200), salt, 32, COST), hash) && !!stored;
}

// --- Limits on guessing ----------------------------------------------------------

/** Counts a try; refuses when there were too many. Shared by all copies of the service. */
export async function limit(db: Db, key: string, most: number, minutes: number) {
  const { rows } = await db.query(
    `insert into throttle values ($1, 1, now() + $2 * interval '1 minute')
     on conflict (key) do update set
       count = case when throttle.resets_at < now() then 1 else throttle.count + 1 end,
       resets_at = case when throttle.resets_at < now() then excluded.resets_at else throttle.resets_at end
     returning count, ceil(extract(epoch from resets_at - now()) / 60)::int as wait`,
    [key, minutes],
  );
  if (rows[0].count > most) throw new Problem(429, `Too many tries. Try again in ${Math.max(1, rows[0].wait)} minutes.`);
}
export const unlimit = (db: Db, key: string) => db.query("delete from throttle where key = $1", [key]);

export function addressOf(req: IncomingMessage, cfg: Config) {
  const chain = String(req.headers["x-forwarded-for"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  // Only what our own load balancers added can be trusted: count from the end.
  return (cfg.proxyHops && chain[chain.length - cfg.proxyHops]) || req.socket.remoteAddress || "?";
}

// --- Cookies and sessions ----------------------------------------------------------

export function readCookie(req: IncomingMessage, name: string) {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
}

/** Kept to one exact address: a venue's page can neither read nor set another's, or the account's. */
export const cookieName = (cfg: Config, name: string) => (cfg.secure ? `__Host-${name}` : name);
export const setCookie = (cfg: Config, name: string, value: string, maxAge: number) =>
  `${cookieName(cfg, name)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${cfg.secure ? "; Secure" : ""}`;

export const SESSION_DAYS = 30;

export async function newSession(db: Db, user: string, venue?: { id: string; parent: Buffer }) {
  const token = newToken();
  await db.query(
    `insert into sessions values ($1, $2, $3, $4, now() + interval '${SESSION_DAYS} days')`,
    [hashOf(token), user, venue?.parent ?? null, venue?.id ?? null],
  );
  return token;
}

/** Who is signed in to the account pages. */
export async function accountOf(db: Db, req: IncomingMessage, cfg: Config): Promise<(User & { session: Buffer }) | undefined> {
  const token = readCookie(req, cookieName(cfg, "bluvu"));
  if (!token) return;
  const { rows } = await db.query(
    `select u.id, u.email, u.name, u.operator, s.id as session from sessions s join users u on u.id = s.user_id
     where s.id = $1 and s.venue_id is null and s.expires_at > now()`, [hashOf(token)]);
  return rows[0];
}

export interface Visitor { user: User; role: Role; venue: Venue }

/** Who is using a venue's panel, and what they may do there. Remembered for a few seconds: a panel asks a lot. */
export class Visitors {
  private known = new Map<string, { until: number; visitor: Promise<Visitor | undefined> }>();
  constructor(private db: Db, private cfg: Config, private keep = 5000) {}

  of(req: IncomingMessage, slug: string): Promise<Visitor | undefined> {
    const token = readCookie(req, cookieName(this.cfg, "bluvu_venue"));
    if (!token || token.length > 100) return Promise.resolve(undefined);
    const key = `${slug}|${token}`;
    const hit = this.known.get(key);
    if (hit && hit.until > Date.now()) return hit.visitor;
    if (this.known.size > 20_000) this.known.clear();
    const visitor = this.look(token, slug);
    this.known.set(key, { until: Date.now() + this.keep, visitor });
    visitor.catch(() => this.known.delete(key));
    return visitor;
  }

  private async look(token: string, slug: string): Promise<Visitor | undefined> {
    const { rows } = await this.db.query(
      `select ${VENUE}, m.role, u.id as uid, u.email, u.name as uname from sessions s
       join users u on u.id = s.user_id join venues v on v.id = s.venue_id
       join members m on m.user_id = u.id and m.venue_id = v.id
       where s.id = $1 and v.slug = $2 and s.expires_at > now()`, [hashOf(token), slug]);
    if (!rows[0]) return;
    const { role, uid, email, uname, ...venue } = rows[0];
    return { role, venue, user: { id: uid, email, name: uname, operator: false } };
  }
}

// --- What a subscription allows -------------------------------------------------------

export const GRACE_DAYS = 14;

/** Whether a venue may be used from outside. A late payment gets two weeks before it's cut off. */
export function paidUp(v: Pick<Venue, "billing" | "past_due_since" | "disabled">, now = Date.now()) {
  if (v.disabled) return false;
  if (["active", "trialing", "free"].includes(v.billing)) return true;
  return v.billing === "past_due" && !!v.past_due_since && now - v.past_due_since.getTime() < GRACE_DAYS * 86_400_000;
}

export const record = (db: Db, venue: string, who: string, what: string, ok = true) =>
  db.query("insert into activity (venue_id, who, what, ok) values ($1, $2, $3, $4)", [venue, who, what.slice(0, 200), ok]);
