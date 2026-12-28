import { useState } from "react";
import type { UiDevice, UiProfile } from "../api.ts";
import { useApp } from "../context.tsx";
import { Preview } from "../views/Remote.tsx";
import { MosaicPanel, boxes, playing, type MapApi, type MosaicGroup } from "./MosaicPanel.tsx";

// A whole canvas as one layout: the live picture the media server is sending
// out, with every screen drawn where it sits and each wall cut into the pieces
// of its split. Tap a piece, then tap what it shows in the list beside the
// picture. The picked wall's own settings (on, split, presets) sit under it.
// A canvas whose engine doesn't report its screens keeps the walls one under
// the other, as before.

interface Output { id: string; name?: string; group?: string; source?: string; enabled?: boolean; angle?: number; crop?: { x: number; y: number; w: number; h: number } }

export function CanvasMap({ device, profile, groups }: { device: UiDevice; profile: UiProfile; groups: MosaicGroup[] }) {
  const { state } = useApp();
  const st = state.devices[device.id]?.state ?? {};
  const [loose, setLoose] = useState<string>();

  const width = Number(st["canvas.width"]);
  const height = Number(st["canvas.height"]);
  // Screens that show a part of the canvas. One fed straight from a source isn't on the picture.
  // A switched-off screen still marks its wall's area (a wall laid over a screen has one of its own, off).
  const every = (Array.isArray(st.outputList) ? (st.outputList as Output[]) : []).filter((o) => o.crop && (o.source ?? "canvas") === "canvas" && o.crop.w > 0 && o.crop.h > 0);
  const outputs = every.filter((o) => o.enabled !== false);
  if (!(width > 0 && height > 0) || !outputs.length) return <MosaicPanel device={device} profile={profile} groups={groups} background />;

  const pct = (x: number, y: number, w: number, h: number) => ({ left: `${(x / width) * 100}%`, top: `${(y / height) * 100}%`, width: `${(w / width) * 100}%`, height: `${(h / height) * 100}%` });
  // A wall's area is the box around its screens.
  const areas = groups.flatMap((g) => {
    const own = every.filter((o) => o.group === g.id);
    const mine = own.map((o) => o.crop!);
    if (!mine.length) return [];
    // A wall of one tilted screen is drawn at the screen's tilt.
    const angle = own.length === 1 ? own[0].angle || 0 : 0;
    const x = Math.min(...mine.map((c) => c.x)), y = Math.min(...mine.map((c) => c.y));
    return [{ group: g, angle, x, y, w: Math.max(...mine.map((c) => c.x + c.w)) - x, h: Math.max(...mine.map((c) => c.y + c.h)) - y }];
  });
  const undrawn = groups.filter((g) => !areas.some((a) => a.group === g));

  const map = (m: MapApi) => (
    <div className="canvas-map">
      <div className="canvas-frame" style={{ aspectRatio: `${width} / ${height}` }}>
        <Preview url={`/api/v2/canvases/${encodeURIComponent(device.id)}/preview.jpg`} everyMs={500} />
        {/* Screens outside any wall can be tapped for a note; a wall's screens are only its bezel lines. */}
        {outputs.map((o) => {
          // In a wall, or under one laid over it (its middle is inside that wall's area).
          const mid = { x: o.crop!.x + o.crop!.w / 2, y: o.crop!.y + o.crop!.h / 2 };
          const inWall = groups.some((g) => g.id === o.group) || (!o.group && !o.angle && areas.some((a) => a.group.id.startsWith("bv-") && mid.x >= a.x && mid.x <= a.x + a.w && mid.y >= a.y && mid.y <= a.y + a.h));
          const style = { ...pct(o.crop!.x, o.crop!.y, o.crop!.w, o.crop!.h), transform: o.angle ? `rotate(${o.angle}deg)` : undefined };
          return inWall
            ? <i key={o.id} className="canvas-bezel" style={style} />
            : <button
                key={o.id}
                className={`canvas-screen loose${!groups.length && m.backgroundPicked ? " selected" : ""}`}
                style={style}
                title={groups.length ? `${o.name ?? o.id}: not part of a wall` : o.name ?? o.id}
                // A canvas without walls has one thing to choose, its background: any screen picks it.
                onClick={() => (!groups.length && m.pickBackground ? m.pickBackground() : setLoose(o.name ?? o.id))}
              >
                <span>{o.name ?? o.id}</span>
              </button>;
        })}
        {areas.map((a) => {
          const slots = m.slotsOf(a.group.id);
          const layout = boxes(m.arrangementOf(a.group.id), slots.length);
          const on = m.onOf(a.group.id);
          return (
            <div key={a.group.id} className={`canvas-wall${m.group === a.group.id ? " current" : ""}${on ? "" : " off"}`} style={{ ...pct(a.x, a.y, a.w, a.h), transform: a.angle ? `rotate(${a.angle}deg)` : undefined }}>
              {slots.map((s, i) => {
                const [l, t, w, h] = layout[i] ?? [0, 0, 100, 100];
                const selected = m.selected(a.group.id, s.slot);
                return (
                  <button
                    key={s.slot}
                    className={`canvas-piece${selected ? " selected" : ""}${s.signal === "lost" ? " lost" : ""}`}
                    style={{ left: `${l}%`, top: `${t}%`, width: `${w}%`, height: `${h}%` }}
                    aria-pressed={selected}
                    title={`${a.group.name ?? a.group.id}: ${s.name}`}
                    onClick={() => { m.pickSlot(a.group.id, s.slot); setLoose(undefined); }}
                  >
                    <span>{slots.length > 1 ? s.name : a.group.name ?? a.group.id}</span>
                    <b>{playing(s, st)?.text ?? "Background"}</b>
                    {s.signal === "lost" && <em>No signal</em>}
                  </button>
                );
              })}
              {!slots.length && (
                <button className={`canvas-piece${m.selected(a.group.id, 1) ? " selected" : ""}`} style={{ inset: 0 }} aria-pressed={m.selected(a.group.id, 1)} title={`${a.group.name ?? a.group.id}: showing the background`} onClick={() => { m.pickGroup(a.group.id); setLoose(undefined); }}>
                  <span>{a.group.name ?? a.group.id}</span>
                  <b>Background</b>
                </button>
              )}
            </div>
          );
        })}
      </div>
      {undrawn.length > 0 && (
        <nav className="seg canvas-walls" aria-label="Walls not drawn on the picture">
          {undrawn.map((g) => (
            <button key={g.id} className={m.group === g.id ? "active" : ""} onClick={() => { m.pickGroup(g.id); setLoose(undefined); }}>{g.name ?? g.id}</button>
          ))}
        </nav>
      )}
      {loose && <p className="help">{loose} isn't a wall, so it shows whatever lies under it (the background, or a wall it overlaps). To choose what it plays, give it its own wall in Admin → Touch panel.</p>}
    </div>
  );
  return <MosaicPanel device={device} profile={profile} groups={groups} background top={map} />;
}
