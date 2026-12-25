import { useEffect, useRef, useState } from "react";
import { api, soundLinks, type Control, type Ui, type UiDevice, type UiProfile } from "../api.ts";
import { LEVEL_EVERY, LEVEL_WAIT, draggedLevel, nextLevel } from "../level.ts";
import { ICONS } from "../routes.ts";
import { Icon } from "./Icon.tsx";
import { Pick, TileGrid } from "./Tiles.tsx";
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
  const [all, setAll] = useState(false);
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

  // Every source is one tile of the same height. With more than four, the first four show (the
  // one that is on always among them) and "More" brings out the rest.
  const tiles = ordered.flatMap((s) => {
    const w = s.wired;
    // The zone's own wall: one tile per TV it can play, in place of a "TV sound" tile and a second choice.
    if (s.own && w?.cap && w.out !== undefined && w.streams.length) {
      return w.streams.map((n) => ({ key: `${s.value}|${n}`, name: streamLabel(n).short, note: undefined as string | undefined, on: current === s && w.playing === n, pick: () => choose(s, n) }));
    }
    return [{ key: String(s.value), name: s.label, note: s.hint ? (s.own ? `now ${s.hint}` : `playing ${s.hint}`) : undefined, on: current === s, pick: () => choose(s) }];
  });
  const LIMIT = 4;
  const folded = tiles.length > LIMIT && !all;
  const lead = folded ? [...tiles.filter((t) => t.on), ...tiles.filter((t) => !t.on)].slice(0, LIMIT - 1) : tiles;
  const shown = folded ? tiles.filter((t) => lead.includes(t)) : tiles;

  return (
    <div className="zone-source">
      <h4>Sound from</h4>
      <TileGrid cols={2}>
        {shown.map((t) => <Pick key={t.key} name={t.name} note={t.note} active={t.on} onClick={t.pick} />)}
        {tiles.length > LIMIT && <Pick name={all ? "Fewer" : "More"} note={all ? undefined : `${tiles.length - shown.length} more`} className="quiet" onClick={() => setAll(!all)} />}
      </TileGrid>
      {!same && list.length > 1 && list.some((z) => z.value !== undefined) && <p className="help">These zones are on different sources. Tap one to put them all on it.</p>}
    </div>
  );
}

/**
 * Runs `fn` once on press and again and again while the press is held, for the volume keys.
 * `fn` is told whether it is such a repeat. A keyboard's Enter or Space runs it once.
 */
export function useRepeat(fn: (held: boolean) => void) {
  const timers = useRef<{ wait?: number; every?: number }>({});
  const latest = useRef(fn);
  latest.current = fn;
  const stop = () => {
    clearTimeout(timers.current.wait);
    clearInterval(timers.current.every);
  };
  useEffect(() => stop, []);
  return {
    onPointerDown: (e: React.PointerEvent) => {
      if (e.button !== 0) return;
      stop();
      latest.current(false);
      timers.current.wait = window.setTimeout(() => {
        timers.current.every = window.setInterval(() => latest.current(true), LEVEL_EVERY);
      }, LEVEL_WAIT);
    },
    onPointerUp: stop,
    onPointerLeave: stop,
    onPointerCancel: stop,
    onContextMenu: (e: React.MouseEvent) => e.preventDefault(),
    onKeyDown: (e: React.KeyboardEvent) => {
      if ((e.key === "Enter" || e.key === " ") && !e.repeat) latest.current(false);
    },
  };
}

/**
 * A zone's volume as staff think of it: a thick bar that fills like a meter with a number from
 * 0 to 100 in it, a big minus and plus, and a mute button. The number is only how the level is
 * shown; what goes to the device is still its own value (dB on the Atlas), in whole steps.
 * A tap on the bar does nothing, so a stray touch can't jump the level; it can be dragged, at half pace.
 */
function LevelBar({ zone }: { zone: Zone }) {
  const { state, act } = useApp();
  const level = zoneLevel(zone, state.devices[zone.device.id]?.state ?? {});
  const [target, setTarget] = useState<number>();
  const pending = useRef<number>();
  const drag = useRef<{ x: number; from: number; moved: boolean; sent: number }>();
  const span = level.max - level.min || 1;
  const value = target ?? level.gain;
  const shown = value === undefined ? undefined : Math.round(((value - level.min) / span) * 100);

  // What was asked for shows at once; the device's own report takes over when it arrives.
  useEffect(() => {
    if (target === undefined) return;
    const t = window.setTimeout(() => setTarget(undefined), 1500);
    return () => clearTimeout(t);
  }, [target, level.gain]);

  const send = (v: number) => {
    const next = Math.min(level.max, Math.max(level.min, Math.round(v)));
    pending.current = next;
    setTarget(next);
    void act(() => level.setGain(next));
  };
  const nudge = (dir: number, held: boolean) => send(nextLevel(pending.current !== undefined && target !== undefined ? pending.current : level.gain ?? level.min, level.min, level.max, dir, held));
  const down = useRepeat((held) => nudge(-1, held));
  const up = useRepeat((held) => nudge(1, held));

  const bar = {
    onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => {
      if (!level.canGain) return;
      drag.current = { x: e.clientX, from: value ?? level.min, moved: false, sent: 0 };
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    onPointerMove: (e: React.PointerEvent<HTMLDivElement>) => {
      const d = drag.current;
      if (!d) return;
      let dx = e.clientX - d.x;
      // Only a real drag counts: a tap, or a finger that wobbles, leaves the level where it is.
      if (!d.moved && Math.abs(dx) < 10) return;
      // It starts from where the drag began to count, so it doesn't open with a jump.
      if (!d.moved) { d.moved = true; d.x = e.clientX; dx = 0; }
      const next = draggedLevel(d.from, dx, e.currentTarget.clientWidth, level.min, level.max);
      pending.current = next;
      setTarget(next);
      if (Date.now() - d.sent > 200) {
        d.sent = Date.now();
        void act(() => level.setGain(next));
      }
    },
    onPointerUp: () => {
      const d = drag.current;
      drag.current = undefined;
      if (d?.moved && pending.current !== undefined) void act(() => level.setGain(pending.current!));
    },
    onPointerCancel: () => { drag.current = undefined; },
  };

  return (
    <div className={`level${level.muted ? " muted" : ""}${shown === undefined ? " unknown" : ""}`}>
      {level.canGain && (
        <div className="level-row">
          <button className="level-key" aria-label={`${zone.name} volume down`} {...down}><Icon d={ICONS.minus} size={28} /></button>
          <div className="level-bar" role="meter" aria-label={`${zone.name} volume`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={shown ?? 0} {...bar}>
            <i className="level-fill" style={{ width: `${shown ?? 0}%` }} />
            <span className="level-num">{shown === undefined ? "No reading" : shown}</span>
          </div>
          <button className="level-key" aria-label={`${zone.name} volume up`} {...up}><Icon d={ICONS.plus} size={28} /></button>
        </div>
      )}
      {level.canMute && (
        <button className={`mute-key${level.muted ? " on" : ""}`} aria-pressed={level.muted} onClick={() => act(() => level.setMute(!level.muted))}>
          <Icon d={level.muted ? ICONS.muted : ICONS.speaker} />
          <span>{level.muted ? "Muted" : "Mute"}</span>
        </button>
      )}
    </div>
  );
}

/** A zone's volume and mute, and anything else its device type offers besides the source. */
export function ZoneLevel({ zone }: { zone: Zone }) {
  const rest = (zone.control.controls ?? []).filter((c) => c !== zone.select && c.type !== "slider" && c.type !== "toggle");
  return (
    <>
      <LevelBar zone={zone} />
      {rest.length > 0 && <Controls device={zone.device} profile={zone.profile} controls={rest} item={zone.item} />}
    </>
  );
}

/** What a zone is listening to, in the words on its buttons: a TV's name, or the input's own. */
export function zoneNow(ui: Ui, devices: Record<string, { state: Record<string, unknown> } | undefined>, zone: Zone): string {
  const c = zone.select;
  if (!c) return "";
  const base = { settings: zone.device.settings, device: zone.device, state: devices[zone.device.id]?.state ?? {}, item: zone.item };
  const value = c.state ? resolve(render(c.state, base), base) : undefined;
  if (value === undefined || value === null || value === "") return "";
  const param = zone.profile.commands[c.command!]?.params[c.param!];
  const option = optionsFor(c, param, base, ui.channels).find((o) => String(o.value) === String(value));
  const wired = wiredSound(ui, devices, zone.device.id, value as string | number);
  if (wired?.playing) return streamLabel(wired.playing).short;
  return wired ? tvName(wired.canvas) : option?.label ?? "";
}

/**
 * A zone's volume and mute, read and set through its device type's own controls: the slider and
 * the switch of its group. For the keys on the bar along the bottom of every screen.
 */
export function zoneLevel(zone: Zone, state: Record<string, unknown>) {
  const ctx = { settings: zone.device.settings, device: zone.device, state, item: zone.item };
  const slider = zone.control.controls?.find((c) => c.type === "slider" && c.command && c.param);
  const toggle = zone.control.controls?.find((c) => c.type === "toggle" && c.command && c.param);
  const range = slider ? zone.profile.commands[slider.command!]?.params[slider.param!] : undefined;
  const raw = slider?.state ? resolve(render(slider.state, ctx), ctx) : undefined;
  const mutedRaw = toggle?.state ? resolve(render(toggle.state, ctx), ctx) : undefined;
  return {
    gain: typeof raw === "number" ? raw : undefined,
    min: range?.min ?? -80,
    max: range?.max ?? 0,
    muted: mutedRaw === true || mutedRaw === 1 || mutedRaw === "1" || mutedRaw === "true",
    canGain: !!slider,
    canMute: !!toggle,
    setGain: (v: number) => api.command(zone.device.id, slider!.command!, { ...renderParams(slider!.params, ctx), [slider!.param!]: v }),
    setMute: (on: boolean) => api.command(zone.device.id, toggle!.command!, { ...renderParams(toggle!.params, ctx), [toggle!.param!]: on }),
  };
}
