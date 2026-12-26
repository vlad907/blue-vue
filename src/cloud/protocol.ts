// What the venue's Bluvu Control and the Bluvu cloud say to each other, over one WebSocket that
// the venue opens (so the venue's router needs no open port). Shared by both sides.
//
// The cloud asks, the venue answers. A body follows its "res" as one binary message: the
// request's number (4 bytes, big-endian), then the bytes.

export type ToVenue =
  | { t: "req"; id: number; method: "GET" | "POST"; path: string; body?: string }
  /** Somebody is looking (or nobody is any more): send the live state, or stop. */
  | { t: "live"; on: boolean };

export type ToCloud =
  | { t: "res"; id: number; status: number; type?: string; encoding?: string; signal?: string; label?: string; body: boolean }
  | { t: "state"; state: unknown };

/** Close codes the cloud uses. */
export const CLOSE = {
  /** The cloud is moving this connection to another of its machines: come back at once. */
  moving: 1012,
  /** This venue's key isn't known (any more). */
  unknown: 4001,
  /** The same venue connected from somewhere else. */
  replaced: 4009,
} as const;

export const MAX_BODY = 64 * 1024; // a command
export const MAX_ANSWER = 8 * 1024 * 1024; // a picture, or the panel's script

const ID = "[A-Za-z0-9_.~%-]+";
const GET = [
  /^\/$/, /^\/index\.html$/, /^\/assets\/[A-Za-z0-9_.-]+$/,
  /^\/api\/(hello|ui|state|guide)$/,
  new RegExp(`^/api/v2/(devices|canvases)/${ID}/preview\\.jpg$`), /^\/api\/v2\/streams\/preview\.jpg$/,
];
const POST = [
  new RegExp(`^/api/v2/(devices|groups)/${ID}/commands/${ID}$`),
  new RegExp(`^/api/v2/(devices|groups)/${ID}/capabilities/${ID}/${ID}$`),
  /^\/api\/v2\/walls\/power\/(on|off)$/,
  new RegExp(`^/api/v2/scenes/${ID}$`),
  new RegExp(`^/api/v2/agents/${ID}/apps/${ID}/restart$`),
];

/**
 * What may be reached from outside: the touch panel and its buttons, and nothing else. The admin,
 * the site file, device logs and wall PC links stay inside the venue. Both ends check this, so
 * neither a mistake in the cloud nor somebody inside it can reach further.
 */
export function allowedRemotely(method: string, path: string): boolean {
  let p = path.split("?")[0];
  try {
    // An escaped slash or dot must not turn an allowed address into another one.
    for (const part of p.split("/")) if (/[/\\]|^\.{1,2}$/.test(decodeURIComponent(part))) return false;
  } catch {
    return false;
  }
  return (method === "GET" ? GET : method === "POST" ? POST : []).some((r) => r.test(p));
}
