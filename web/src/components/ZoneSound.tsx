import { api, soundLinks, type Control, type Ui, type UiDevice, type UiProfile } from "../api.ts";
import { useApp } from "../context.tsx";
import { render, renderParams } from "../template.ts";
import { Controls, optionsFor, resolve } from "./Controls.tsx";
import { streamLabel } from "./MosaicPanel.tsx";

// The sound of one zone (a set of speakers) in words staff use: where its sound
// comes from, as buttons ("Inside bar TV", "Music"), and how loud. A source
// that carries a video wall's sound is named after that wall. A zone tied to a
// wall gets one button per TV that wall can play: a tap sends that TV's sound
// through the wall's own output (its delay matches the zone's screens) and
// moves the zone to it.

export interface Zone { device: UiDevice; profile: UiProfile; control: Control; item: unknown; id: string; name: string; select?: Control }
interface SoundSource { select: string; param: string; outputParam: string; outputsFrom: string; state: string; optionsFrom: string }

/** The audio devices the panel has. */
export function audioDevices(ui: Ui) {
  return ui.devices.filter((d) => ui.profiles[d.profile]?.category === "audio");
}

/** Every zone of an audio device: the items of its device type's repeated control groups. */
export function zonesOf(ui: Ui, device: UiDevice, state: Record<string, unknown>): Zone[] {
  const profile = ui.profiles[device.profile];
  const ctx = { settings: device.settings, device, state };
  const command = (profile.capabilities.source as { select?: string } | undefined)?.select;
  return profile.controls.filter((c) => c.type === "group" && c.repeat).flatMap((control) => {
    const list = resolve(render(control.repeat, ctx), ctx);
    if (!Array.isArray(list)) return [];
    return list.map((item) => ({
      device, profile, control, item,
      id: String((item as { index?: unknown; id?: unknown } | null)?.index ?? (item as { id?: unknown } | null)?.id ?? ""),
      name: render(control.label, { ...ctx, item }),
      select: command ? control.controls?.find((c) => c.type === "select" && c.command === command && c.param) : undefined,
    }));
  });
}

/** Whether a zone is tied to a video wall (set in the admin): its TV sound comes from that wall's sound output. */
export const isSpeaker = (canvas: UiDevice, zone: Zone) => (canvas.speakers ?? []).some((s) => s.device === zone.device.id && String(s.zone) === zone.id);

/** The zones that are a canvas's speakers. */
export function speakersOf(ui: Ui, canvas: UiDevice, devices: Record<string, { state: Record<string, unknown> } | undefined>): Zone[] {
  return audioDevices(ui).flatMap((d) => zonesOf(ui, d, devices[d.id]?.state ?? {})).filter((z) => isSpeaker(canvas, z));
}

/** "Mosaic: outside tv" reads as "Outside TV": the name staff know a wall's sound by. */
export function tvName(canvas: UiDevice) {
  const bare = canvas.name.replace(/^mosaic:\s*/i, "").replace(/\s*tv$/i, "").trim() || canvas.name;
  return `${bare.charAt(0).toUpperCase()}${bare.slice(1)} TV`;
}

/** The sound output of a canvas that is wired to an audio device's source, and what it plays. */
function wiredSound(ui: Ui, devices: Record<string, { state: Record<string, unknown> } | undefined>, audioId: string, source: string | number) {
  const hit = ui.devices.flatMap((d) => soundLinks(d).map((link) => ({ canvas: d, link }))).find((x) => x.link.device === audioId && String(x.link.source) === String(source));
  if (!hit) return undefined;
  const cap = ui.profiles[hit.canvas.profile]?.capabilities.soundSource as SoundSource | undefined;
  const cs = devices[hit.canvas.id]?.state ?? {};
  const outputs = cap && Array.isArray(cs[cap.outputsFrom]) ? (cs[cap.outputsFrom] as { id: string }[]) : [];
  const out = hit.link.output ? outputs.find((x) => x.id === hit.link.output)?.id : outputs[0]?.id;
  const playing = cap && out !== undefined ? (cs[cap.state.replace("*", out)] as string | undefined) : undefined;
  const all = cap && Array.isArray(cs[cap.optionsFrom]) ? (cs[cap.optionsFrom] as string[]) : [];
  // The streams the admin ticked for this canvas, plus what it plays now so that shows as chosen.
  const offered = hit.canvas.streams ? all.filter((n) => hit.canvas.streams!.includes(n)) : all;
  return { canvas: hit.canvas, cap, out, playing, streams: playing && !offered.includes(playing) ? [...offered, playing] : offered };
}

/**
 * Where one zone, or several together, takes its sound from. `wall` is the canvas these zones are
 * the speakers of: its own sound comes first as "TV sound", and while the zones listen to it,
 * which stream is heard can be chosen too.
 */
export function ZoneSource({ zones, toast, wall }: { zones: Zone[]; toast: string; wall?: UiDevice }) {
  const { ui, state, act } = useApp();
  const first = zones[0];
  const c = first?.select;
  if (!first || !c) return null;
  const { device, profile } = first;
  const base = { settings: device.settings, device, state: state.devices[device.id]?.state ?? {} };
  const param = profile.commands[c.command!]?.params[c.param!];
  const coerce = (v: string | number) => (param?.type === "integer" || param?.type === "number" ? Number(v) : v);

  const sources = optionsFor(c, param, base, ui.channels).map((o) => {
    const wired = wiredSound(ui, state.devices, device.id, o.value);
    const own = !!wall && wired?.canvas.id === wall.id;
    return { value: o.value, wired, own, label: own ? "TV sound" : wired ? tvName(wired.canvas) : o.label, hint: wired?.playing ? streamLabel(wired.playing).short : "" };
  });
  // A zone tied to a wall hears TV sound through that wall's output only (its delay matches the
  // zone's screens), so the other walls' outputs aren't offered. Its own comes first, then the
  // rest (music). A zone with no wall can take any of them.
  const hasOwn = sources.some((s) => s.own);
  const ordered = [...sources.filter((s) => s.own), ...sources.filter((s) => !s.own && s.wired && !hasOwn), ...sources.filter((s) => !s.wired)];

  const list = zones.map((z) => {
    const ctx = { ...base, item: z.item };
    return { name: z.name, params: renderParams(c.params, ctx), value: c.state ? resolve(render(c.state, ctx), ctx) : undefined };
  });
  const same = list.every((z) => z.value !== undefined && String(z.value) === String(list[0].value));
  const current = same ? sources.find((s) => String(s.value) === String(list[0].value)) : undefined;

  // One tap does the lot: every zone moves to the source, and for a TV of the zone's own wall the
  // wall's sound output is told to play that TV.
  const choose = (s: (typeof sources)[number], stream?: string) => {
    const w = s.wired;
    const label = stream ? streamLabel(stream).short : s.label;
    return act(async () => {
      const jobs = list.map((z) => ({ name: z.name, run: api.command(device.id, c.command!, { ...z.params, [c.param!]: coerce(s.value) }) }));
      if (stream && w?.cap && w.out !== undefined) jobs.push({ name: label, run: api.command(w.canvas.id, w.cap.select, { [w.cap.outputParam]: w.out, [w.cap.param]: stream }) });
      const results = await Promise.allSettled(jobs.map((j) => j.run));
      const failed = results.flatMap((r, i) => (r.status === "rejected" ? [`${jobs[i].name}: ${(r.reason as Error).message}`] : []));
      if (failed.length) throw new Error(failed.join("; "));
    }, `${toast}: ${label}`);
  };

  return (
    <div className="zone-source">
      <h4>Sound from</h4>
      <div className="tiles">
        {ordered.flatMap((s) => {
          const w = s.wired;
          // The zone's own wall: one button per TV it can play, in place of a "TV sound" button and a second choice.
          if (s.own && w?.cap && w.out !== undefined && w.streams.length) {
            return w.streams.map((n) => {
              const on = current === s && w.playing === n;
              return (
                <button key={`${s.value}|${n}`} className={`tile${on ? " active" : ""}`} aria-pressed={on} onClick={() => choose(s, n)}>
                  {streamLabel(n).short}
                </button>
              );
            });
          }
          return [(
            <button key={String(s.value)} className={`tile${current === s ? " active" : ""}`} aria-pressed={current === s} onClick={() => choose(s)}>
              {s.label}
              {s.hint && <small>{s.own ? `now: ${s.hint}` : `playing ${s.hint}`}</small>}
            </button>
          )];
        })}
      </div>
      {!same && list.length > 1 && list.some((z) => z.value !== undefined) && <p className="help">These zones are on different sources. Tap one to put them all on it.</p>}
    </div>
  );
}

/** A zone's volume, mute and anything else its device type offers besides the source. */
export function ZoneLevel({ zone }: { zone: Zone }) {
  return <Controls device={zone.device} profile={zone.profile} controls={(zone.control.controls ?? []).filter((c) => c !== zone.select)} item={zone.item} />;
}
