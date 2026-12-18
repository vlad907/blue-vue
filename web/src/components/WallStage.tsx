import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { api, type UiDevice, type UiProfile } from "../api.ts";
import { useApp } from "../context.tsx";
import { ICONS } from "../routes.ts";
import { isOn } from "../template.ts";
import { Preview } from "../views/Remote.tsx";
import { Icon } from "./Icon.tsx";
import { boxes, playing, streamLabel, type MosaicGroup, type Slot } from "./MosaicPanel.tsx";

// One video wall, the way staff see it from the floor: the wall itself, large,
// cut into the panes of its layout with the live picture in each. The steps run
// top to bottom: pick the layout, tap a pane, tap what goes on it from the strip
// along the bottom. Rarely used things (restart, the background, emptying a
// pane) are behind "More", and saved whole-wall arrangements behind "Saved
// looks". The installer's map of the whole canvas is the Map view beside this.

interface Output { id: string; group?: string; crop?: { x: number; y: number; w: number; h: number } }
type Target = { kind: "pane"; slot: number } | { kind: "background" };

/** The size of an element, so the wall can be drawn as large as its space allows. */
function useBox<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => setBox({ w: el.clientWidth, h: el.clientHeight });
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, box] as const;
}

/** A small menu that opens under its button and closes on a tap anywhere else. */
function Menu({ label, children }: { label: string; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    addEventListener("pointerdown", away);
    return () => removeEventListener("pointerdown", away);
  }, [open]);
  return (
    <div className="menu" ref={ref}>
      <button className="btn menu-button" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>{label}<Icon d={ICONS.chevron} size={18} /></button>
      {open && <div className="menu-list" role="menu">{children(() => setOpen(false))}</div>}
    </div>
  );
}

export function WallStage({ device, profile, group, head }: { device: UiDevice; profile: UiProfile; group: MosaicGroup; head?: ReactNode }) {
  const { state, act } = useApp();
  const st = state.devices[device.id]?.state ?? {};
  const [picked, setPicked] = useState<Target>();
  const [stageRef, box] = useBox<HTMLDivElement>();
  const run = (command: string, params: Record<string, unknown>, ok?: string) => act(() => api.command(device.id, command, params), ok);
  const g = group.id;

  const slots = (st[`groups.${g}.slots`] as Slot[] | undefined) ?? [];
  const arrangement = String(st[`groups.${g}.arrangement`] ?? "");
  const on = isOn(st[`groups.${g}.on`]);
  const canRestore = st[`groups.${g}.canRestore`] !== false;
  const activePreset = String(st[`groups.${g}.activePreset`] ?? "");
  const layout = boxes(arrangement, slots.length);
  // The admin may offer only some layouts on a wall; the one it is in now stays so it shows as chosen.
  const offered = device.touch?.walls?.[g]?.splits;
  const splits = (group.arrangements ?? []).filter((a) => !offered || offered.includes(a.id) || a.id === arrangement);

  const bg = { on: isOn(st["background.on"]), ndiName: String(st["background.ndiName"] ?? ""), playlist: String(st["background.playlist"] ?? ""), video: String(st["background.video"] ?? "") };
  const hasBackground = device.touch?.background !== false && st["background.signal"] !== undefined && !!profile.commands.background_stream;

  // A wall showing only the background has no panes yet: it is still picked, as its pane 1, and
  // giving that a source fills the whole wall.
  const target: Target = picked?.kind === "background" && hasBackground ? picked : picked?.kind === "pane" && slots.some((s) => s.slot === picked.slot) ? picked : { kind: "pane", slot: slots[0]?.slot ?? 1 };
  const pane = target.kind === "pane" ? slots.find((s) => s.slot === target.slot) : undefined;
  const paneName = pane && slots.length > 1 ? pane.name : group.name ?? g;
  const current = target.kind === "background" ? bg : pane;

  // The wall's shape comes from the screens it is made of; a wall the engine doesn't describe is drawn 16:9.
  const outputs = (Array.isArray(st.outputList) ? (st.outputList as Output[]) : []).filter((o) => o.group === g && o.crop && o.crop.w > 0 && o.crop.h > 0);
  const x0 = Math.min(...outputs.map((o) => o.crop!.x)), y0 = Math.min(...outputs.map((o) => o.crop!.y));
  const w0 = Math.max(...outputs.map((o) => o.crop!.x + o.crop!.w)) - x0, h0 = Math.max(...outputs.map((o) => o.crop!.y + o.crop!.h)) - y0;
  const ratio = outputs.length ? w0 / h0 : 16 / 9;
  const fit = box.w && box.h ? (box.w / box.h > ratio ? { width: box.h * ratio, height: box.h } : { width: box.w, height: box.w / ratio }) : undefined;

  // Sources: the streams the admin ticked for this canvas, plus what is on now so it shows as chosen.
  const every = (st.streams as string[] | undefined) ?? [];
  const streams = device.streams ? every.filter((n) => device.streams!.includes(n) || n === current?.ndiName) : every;
  const shorts = streams.map((n) => streamLabel(n).short);
  const playlists = (st.playlists as { id: string; name: string }[] | undefined) ?? [];
  const videos = target.kind === "background" && profile.commands.background_video ? ((st.videos as { name: string }[] | undefined) ?? []) : [];

  const put = (what: { ndiName?: string; playlist?: string; video?: string }, label: string) => {
    if (target.kind === "background") {
      if (what.ndiName) return run("background_stream", { ndiName: what.ndiName }, `Background: ${label}`);
      if (what.playlist) return run("background_playlist", { playlist: what.playlist }, `Background: ${label}`);
      return run("background_video", { video: what.video }, `Background: ${label}`);
    }
    const at = { group: g, slot: target.slot };
    if (what.ndiName) return run("slot_stream", { ...at, ndiName: what.ndiName }, `${paneName}: ${label}`);
    return run("slot_playlist", { ...at, playlist: what.playlist }, `${paneName}: ${label}`);
  };

  return (
    <div className="wall-stage">
      <div className="stage-row">
        {head}
        <h2>{group.name ?? g}</h2>
        {/* Off with nothing set aside: there is nothing to switch back on until a source is picked. */}
        <button className={`switch${on ? " on" : ""}`} aria-pressed={on} disabled={!on && !canRestore} title={!on && !canRestore ? "Pick a source to switch this wall on" : "Show or hide this wall's own content"} onClick={() => run("content", { group: g, on: !on })}>{on ? "On" : "Off"}</button>
        <span className="grow" />
        {(group.presets?.length ?? 0) > 0 && (
          <Menu label="Saved looks">
            {(close) => group.presets!.map((p) => (
              <button key={p.id} role="menuitem" className={p.id === activePreset ? "active" : ""} onClick={() => { close(); void run("recall_preset", { group: g, preset: p.id }, p.name); }}>
                {/* A saved look is a whole-wall arrangement, not a source: the little wall says so. */}
                <span className="split-icon" aria-hidden="true"><i style={{ left: 0, top: 0, width: "100%", height: "100%" }} /></span>
                {p.name}
              </button>
            ))}
          </Menu>
        )}
        <Menu label="More">
          {(close) => (
            <>
              <button role="menuitem" disabled={target.kind !== "pane" || !playing(pane ?? {})} onClick={() => { close(); void run("slot_empty", { group: g, slot: (target as { slot: number }).slot }, `${paneName}: background`); }}>Show the background in this pane</button>
              {!!profile.commands.restart_videos && <button role="menuitem" onClick={() => { close(); void run("restart_videos", { group: g }, "Videos restarted"); }}>Restart videos</button>}
              {hasBackground && <button role="menuitem" onClick={() => { close(); setPicked({ kind: "background" }); }}>Choose the background…</button>}
            </>
          )}
        </Menu>
      </div>

      {splits.length > 1 && (
        <div className="stage-row layouts" aria-label="Layout">
          <h4>Layout</h4>
          {splits.map((a) => (
            <button key={a.id} className={`split-btn${a.id === arrangement ? " active" : ""}`} aria-pressed={a.id === arrangement} onClick={() => run("arrange", { group: g, arrangement: a.id }, a.name)}>
              <span className="split-icon" aria-hidden="true">
                {boxes(a.id, a.slots).map(([l, t, w, h], i) => <i key={i} style={{ left: `${l}%`, top: `${t}%`, width: `${w}%`, height: `${h}%` }} />)}
              </span>
              {a.name}
            </button>
          ))}
        </div>
      )}

      <div className="stage" ref={stageRef}>
        <div className={`stage-wall${on ? "" : " off"}`} style={fit}>
          {slots.map((s, i) => {
            const [l, t, w, h] = layout[i] ?? [0, 0, 100, 100];
            const now = playing(s);
            const selected = target.kind === "pane" && target.slot === s.slot;
            return (
              <button key={s.slot} className={`pane${selected ? " selected" : ""}${s.signal === "lost" ? " lost" : ""}`} style={{ left: `${l}%`, top: `${t}%`, width: `${w}%`, height: `${h}%` }} aria-pressed={selected} onClick={() => setPicked({ kind: "pane", slot: s.slot })}>
                {s.ndiName && on && <Preview key={s.ndiName} url={`/api/v2/streams/preview.jpg?engine=${encodeURIComponent(device.id)}&name=${encodeURIComponent(s.ndiName)}`} everyMs={500} quiet />}
                <span className="pane-label">{slots.length > 1 && <small>{s.name}</small>}<b>{now?.text ?? "Background"}</b>{s.signal === "lost" && <em>No signal</em>}</span>
              </button>
            );
          })}
          {!slots.length && (
            <button className={`pane${target.kind === "pane" ? " selected" : ""}`} style={{ inset: 0 }} aria-pressed={target.kind === "pane"} onClick={() => setPicked({ kind: "pane", slot: 1 })}>
              <span className="pane-label"><b>Background</b><small>Tap a source below to put it on this wall</small></span>
            </button>
          )}
          {/* The edges of the wall's screens, so it reads as the screens it is made of. */}
          {outputs.length > 1 && outputs.map((o) => <i key={o.id} className="bezel" style={{ left: `${((o.crop!.x - x0) / w0) * 100}%`, top: `${((o.crop!.y - y0) / h0) * 100}%`, width: `${(o.crop!.w / w0) * 100}%`, height: `${(o.crop!.h / h0) * 100}%` }} />)}
        </div>
      </div>

      <div className="strip-head">
        <h4>{target.kind === "background" ? "Background, under every wall" : `Put on ${paneName}`}</h4>
        {target.kind === "background" && (
          <>
            <button className={`switch${bg.on ? " on" : ""}`} aria-pressed={bg.on} onClick={() => run("background_on", { on: !bg.on })}>{bg.on ? "On" : "Off"}</button>
            <button className="btn small-btn" onClick={() => setPicked(undefined)}>Done</button>
          </>
        )}
      </div>
      <div className="strip">
        {streams.map((n, i) => {
          const label = streamLabel(n);
          const twin = shorts.indexOf(label.short) !== shorts.lastIndexOf(label.short);
          return (
            <button key={n} className={`thumb${current?.ndiName === n ? " active" : ""}`} aria-pressed={current?.ndiName === n} onClick={() => put({ ndiName: n }, label.short)}>
              {/* The media server reads at most eight streams at once, so only the first eight get a picture. */}
              {i < 8 ? <Preview url={`/api/v2/streams/preview.jpg?engine=${encodeURIComponent(device.id)}&name=${encodeURIComponent(n)}`} everyMs={2500} quiet /> : <span className="preview" />}
              <b>{label.short}</b>
              {/* The encoder's name only where two sources would otherwise read the same. */}
              {twin && label.detail && <small>{label.detail}</small>}
            </button>
          );
        })}
        {playlists.map((p) => (
          <button key={p.id} className={`thumb plain${current?.playlist === p.id ? " active" : ""}`} aria-pressed={current?.playlist === p.id} onClick={() => put({ playlist: p.id }, p.name)}>
            <span className="preview"><small>Playlist</small></span>
            <b>{p.name}</b>
          </button>
        ))}
        {videos.map((v) => (
          <button key={v.name} className={`thumb plain${bg.video === v.name ? " active" : ""}`} aria-pressed={bg.video === v.name} onClick={() => put({ video: v.name }, v.name)}>
            <span className="preview"><small>Video</small></span>
            <b>{v.name}</b>
          </button>
        ))}
        {!streams.length && !playlists.length && !videos.length && <p className="muted">No sources on the network right now.</p>}
      </div>
    </div>
  );
}
