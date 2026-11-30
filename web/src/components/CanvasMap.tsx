import { useState } from "react";
import type { UiDevice, UiProfile } from "../api.ts";
import { useApp } from "../context.tsx";
import { Preview } from "../views/Remote.tsx";
import { MosaicPanel, type MosaicGroup } from "./MosaicPanel.tsx";

// A whole canvas at a glance: the live picture the media server is sending
// out, with every screen drawn where it sits on it. Tap a screen to pick its
// wall; the wall's split, pieces and sources then show underneath, where a
// piece is given a stream or emptied so the background shows through.
// A canvas whose engine doesn't report its screens keeps the walls one under
// the other, as before.

interface Output { id: string; name?: string; group?: string; source?: string; enabled?: boolean; angle?: number; crop?: { x: number; y: number; w: number; h: number } }

export function CanvasMap({ device, profile, groups }: { device: UiDevice; profile: UiProfile; groups: MosaicGroup[] }) {
  const { state } = useApp();
  const st = state.devices[device.id]?.state ?? {};
  const [picked, setPicked] = useState<string>();
  const [loose, setLoose] = useState<string>();

  const width = Number(st["canvas.width"]);
  const height = Number(st["canvas.height"]);
  // Screens that show a part of the canvas. One fed straight from a source isn't on the picture.
  const outputs = (Array.isArray(st.outputList) ? (st.outputList as Output[]) : []).filter((o) => o.crop && o.enabled !== false && (o.source ?? "canvas") === "canvas" && o.crop.w > 0 && o.crop.h > 0);
  if (!(width > 0 && height > 0) || !outputs.length) return <MosaicPanel device={device} profile={profile} groups={groups} background />;

  const current = groups.find((g) => g.id === picked) ?? groups[0];
  const pick = (o: Output) => {
    if (o.group && groups.some((g) => g.id === o.group)) {
      setPicked(o.group);
      setLoose(undefined);
    } else setLoose(o.name ?? o.id);
  };

  return (
    <div className="canvas-map">
      <div className="canvas-frame" style={{ aspectRatio: `${width} / ${height}` }}>
        <Preview url={`/api/v2/canvases/${encodeURIComponent(device.id)}/preview.jpg`} everyMs={500} />
        {outputs.map((o) => {
          const c = o.crop!;
          const wall = groups.find((g) => g.id === o.group);
          return (
            <button
              key={o.id}
              className={`canvas-screen${wall && wall === current ? " selected" : ""}${wall ? "" : " loose"}`}
              style={{ left: `${(c.x / width) * 100}%`, top: `${(c.y / height) * 100}%`, width: `${(c.w / width) * 100}%`, height: `${(c.h / height) * 100}%`, transform: o.angle ? `rotate(${o.angle}deg)` : undefined }}
              title={wall ? `${o.name ?? o.id}: part of ${wall.name ?? wall.id}` : `${o.name ?? o.id}: not part of a wall`}
              aria-pressed={!!wall && wall === current}
              onClick={() => pick(o)}
            >
              <span>{o.name ?? o.id}</span>
            </button>
          );
        })}
      </div>
      {loose && <p className="help">{loose} isn't part of a wall, so it shows whatever lies under it: the background, or a wall it overlaps. To switch it on its own, make it a 1 × 1 group in the mosaic editor.</p>}
      {groups.length > 1 && (
        <nav className="seg canvas-walls" aria-label="Walls of this canvas">
          {groups.map((g) => (
            <button key={g.id} className={g === current ? "active" : ""} aria-current={g === current ? "true" : undefined} onClick={() => { setPicked(g.id); setLoose(undefined); }}>
              {g.name ?? g.id}
            </button>
          ))}
        </nav>
      )}
      <MosaicPanel key={current?.id ?? "none"} device={device} profile={profile} groups={current ? [current] : []} background />
    </div>
  );
}
