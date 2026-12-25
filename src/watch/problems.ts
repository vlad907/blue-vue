import type { Engine } from "../engine/index.ts";
import type { StateStore } from "../state.ts";

// Everything at the venue that is broken right now and worth a message on somebody's phone.
// Only looks: the media server's own status pages (reading them needs no key) and what
// Control already knows about its devices. A TV that is off is not a problem.

export interface Problem {
  /** The same problem has the same key every time. Everything on one media server starts with its address. */
  key: string;
  text: string;
  /** What to say once it is over. */
  fixed: string;
  /** How long it has to last before anyone is told. */
  waitMs: number;
}

export interface Findings {
  problems: Problem[];
  /** Starts of keys nothing can be said about now, e.g. everything on a media server that isn't answering. */
  unknown: string[];
}

export type Ask = (url: string) => Promise<{ status: number; json: any }>;

const MIN = 60_000;

export const ask: Ask = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  return { status: res.status, json: await res.json().catch(() => undefined) };
};

export async function findProblems(engine: Engine, state: StateStore, get: Ask = ask): Promise<Findings> {
  const out: Findings = { problems: [], unknown: [] };
  const servers = new Map<string, string[]>(); // media server -> its canvases' device ids
  for (const d of engine.site().devices) {
    if (!d.enabled || d.profile !== "mosaic-engine" || !d.settings.host) continue;
    const at = `${d.settings.host}:${Number(d.settings.port ?? 8090)}`;
    servers.set(at, [...(servers.get(at) ?? []), d.id]);
  }
  await Promise.all([...servers].map(([at, ids]) => mediaServer(at, ids, state, get, out)));
  ownDevices(engine, state, out);
  return out;
}

async function mediaServer(at: string, ids: string[], state: StateStore, get: Ask, out: Findings) {
  const add = (key: string, waitMs: number, text: string, fixed: string) => out.problems.push({ key: `${at}|${key}`, waitMs, text, fixed });
  let canvases: any[];
  try {
    const got = await get(`http://${at}/api/canvases`);
    if (got.status !== 200 || !Array.isArray(got.json?.canvases)) throw new Error(`status ${got.status}`);
    canvases = got.json.canvases;
  } catch {
    out.unknown.push(`${at}|`);
    return add("server", 2 * MIN, "The media server isn't answering, so the video walls may be frozen or black.", "The media server is answering again.");
  }

  // 503: a canvas stands still. The media server starts itself again; this is for when that doesn't help.
  const health = await get(`http://${at}/api/health`).catch(() => undefined);
  if (health?.status === 503) add("still", 2 * MIN, `The video walls stand still: ${health.json?.stalled ?? "the media server stopped drawing"}.`, "The video walls are moving again.");

  let pcs = 0, lit = 0, unread = false;
  const seen = new Set<string>();
  for (const c of canvases) {
    if (c.error) add(`canvas|${c.id}`, 2 * MIN, `The ${c.name || c.id} wall isn't running: ${c.error}.`, `The ${c.name || c.id} wall is running again.`);
    if (!c.endpoints) continue;
    let list: any[];
    try {
      const got = await get(`http://${at}/api/endpoints?canvas=${encodeURIComponent(c.id)}`);
      if (got.status !== 200 || !Array.isArray(got.json?.endpoints)) throw new Error(`status ${got.status}`);
      list = got.json.endpoints;
    } catch {
      unread = true;
      continue;
    }
    for (const pc of list) {
      const host = String(pc.host ?? pc.id), name = pc.name || host;
      pcs++;
      const screens = ((pc.displays ?? []) as any[]).filter((d) => d.enabled !== false && !d.blank && d.stream);
      if (pc.online) lit += screens.length;
      // Stopped on purpose, for somebody working on it from afar.
      if (pc.pausedSecondsLeft > 0) {
        for (const kind of ["pc", "screens", "wrong"]) out.unknown.push(`${at}|${kind}|${host}|`);
        continue;
      }
      if (!pc.online) {
        for (const kind of ["screens", "wrong"]) out.unknown.push(`${at}|${kind}|${host}|`);
        // One PC can be set up on several canvases.
        if (!seen.has(host)) add(`pc|${host}|`, 3 * MIN, `The screen PC ${name} is offline, so its TVs have no picture.`, `The screen PC ${name} is back.`);
        seen.add(host);
        continue;
      }
      const named = (list: any[]) => list.map((d) => d.label || `screen ${d.index}`).join(", ");
      const wrong = screens.filter((d) => d.wrongStream), dark = screens.filter((d) => !d.ok && !d.wrongStream);
      if (dark.length) add(`screens|${host}|${c.id}`, 3 * MIN, `${name} isn't playing on: ${named(dark)}.`, `${name} is playing on all its screens again.`);
      if (wrong.length) add(`wrong|${host}|${c.id}`, 3 * MIN, `Wrong picture on: ${named(wrong)} (${name}).`, `${name} shows the right pictures again.`);
    }
  }
  if (unread) for (const kind of ["pc", "screens", "wrong"]) out.unknown.push(`${at}|${kind}|`);

  // After closing, boxes are switched off and every screen is blanked: no signal is normal then.
  if (unread || (pcs > 0 && lit === 0)) return void out.unknown.push(`${at}|input|`);
  const lost = new Map<string, string>();
  for (const id of ids) {
    const groups = state.state.devices[id]?.state.groupList;
    for (const g of Array.isArray(groups) ? groups : []) {
      if (g.on === false) continue;
      for (const s of g.showing ?? []) if (s.type === "ndi" && s.signal === "lost") lost.set(s.ndiName || s.name, g.name);
    }
  }
  for (const [input, wall] of lost) add(`input|${input}`, 5 * MIN, `No signal from ${input}, which is on the ${wall} wall.`, `${input} has its signal back.`);
}

function ownDevices(engine: Engine, state: StateStore, out: Findings) {
  for (const [id, a] of Object.entries(state.state.agents)) {
    if (a.paired && !a.online) out.problems.push({ key: `agent|${id}`, waitMs: 3 * MIN, text: `The wall PC ${a.name} is offline.`, fixed: `The wall PC ${a.name} is back.` });
  }
  for (const d of engine.site().devices) {
    const rt = engine.devices.find(d.id);
    if (!rt) continue;
    // The sound system is always on. TVs and players sleep, so not hearing from them says nothing.
    if (rt.profile.category === "audio" && !rt.online) {
      if (d.location !== "server" && !state.state.agents[d.location]?.online) out.unknown.push(`device|${d.id}`);
      else out.problems.push({ key: `device|${d.id}`, waitMs: 5 * MIN, text: `${d.name} (sound) isn't answering, so volume can't be changed from the panel.`, fixed: `${d.name} (sound) is answering again.` });
    }
    const picture = rt.profile.capabilities.pictureFix && String(rt.state[rt.profile.capabilities.pictureFix.state] ?? "");
    if (picture && picture.startsWith("Wrapped") && picture !== "Wrapped, fixing it") {
      out.problems.push({ key: `picture|${d.id}`, waitMs: 2 * MIN, text: `The picture from ${d.name} looks wrapped (shifted, with a seam). Press "Fix picture" on its card.`, fixed: `The picture from ${d.name} is normal again.` });
    }
  }
}
