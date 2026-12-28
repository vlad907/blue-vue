import { useState, type ReactNode } from "react";
import { api, type UiDevice, type UiProfile } from "../api.ts";
import { useApp } from "../context.tsx";
import { isOn } from "../template.ts";
import { AnimationTiles, animationsOf, lookName, lookOf, playBackground, playSlot, type Look } from "./Animations.tsx";
import { Preview } from "../views/Remote.tsx";

// Mosaic walls the way staff think of them: a picture of each wall, cut into
// the pieces it's split into. Tap a piece (or the background), then tap what
// it should show in the list beside it. Used for mosaic engines that report
// splits; older ones keep the plain controls.

export interface Slot { slot: number; name: string; ndiName: string; playlist: string; video: string; effect?: Look | ""; signal?: string }
interface Arrangement { id: string; name: string; slots: number }
export interface MosaicGroup { id: string; name?: string; presets?: { id: string; name: string }[]; arrangements?: Arrangement[] }
type Target = { kind: "slot"; group: string; slot: number } | { kind: "background" };

/** Whether this device's walls can be drawn: the engine reports splits and the device type has the commands. */
export function canDraw(profile: UiProfile, group: MosaicGroup) {
  return Array.isArray(group.arrangements) && group.arrangements.length > 0 && !!profile.commands.arrange && !!profile.commands.slot_stream;
}

/** Whether the admin has left this wall of a canvas on the touch panel. */
export function wallShown(device: UiDevice, group: string) {
  return !device.touch?.hidden && !device.touch?.walls?.[group]?.hidden;
}

/** "BOX1 (ZowieBoxPro-54506)" reads as BOX1, with the encoder's name kept as the small print. */
export function streamLabel(ndi: string) {
  const m = /^(.*?)\s*\((.*)\)\s*$/.exec(ndi);
  return m ? { short: m[1], detail: m[2] } : { short: ndi, detail: "" };
}

/** `st` is the canvas's state, for the animations' names. */
export function playing(c: { ndiName?: string; playlist?: string; video?: string; effect?: Look | "" }, st: Record<string, unknown>) {
  const look = lookOf(c.effect);
  if (look) return { text: lookName(st, look), kind: "Animation" };
  if (c.ndiName) return { text: streamLabel(c.ndiName).short, kind: "Stream" };
  if (c.playlist) return { text: c.playlist, kind: "Playlist" };
  if (c.video) return { text: c.video, kind: "Video" };
  return undefined;
}

/** A live picture of an NDI stream, read off the network by the control server. */
function streamUrl(device: UiDevice, ndiName: string) {
  return `/api/v2/streams/preview.jpg?engine=${encodeURIComponent(device.id)}&name=${encodeURIComponent(ndiName)}`;
}

/** Where each piece of a split sits, in percent of the wall: [left, top, width, height]. */
export function boxes(arrangement: string, count: number): [number, number, number, number][] {
  if (arrangement === "five" && count === 5) return [[25, 0, 50, 100], [0, 0, 25, 50], [0, 50, 25, 50], [75, 0, 25, 50], [75, 50, 25, 50]];
  const cols = arrangement === "two" ? 2 : arrangement === "quad" ? 2 : Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / cols);
  return Array.from({ length: count }, (_, i) => [((i % cols) * 100) / cols, (Math.floor(i / cols) * 100) / rows, 100 / cols, 100 / rows]);
}

/** What the picture of a whole canvas needs to draw the walls' pieces on itself and pick one. */
export interface MapApi {
  group?: string; // the wall whose settings show under the picture
  slotsOf: (group: string) => Slot[];
  arrangementOf: (group: string) => string;
  onOf: (group: string) => boolean;
  selected: (group: string, slot: number) => boolean;
  pickSlot: (group: string, slot: number) => void;
  pickGroup: (group: string) => void;
  /** Present when the canvas has a background to choose. */
  pickBackground?: () => void;
  backgroundPicked: boolean;
}

/**
 * `top` draws the whole canvas above the walls, beside the source list. With it the walls'
 * pieces are on that picture, so only the picked wall's settings (on, split, presets) are
 * listed under it, without a drawing of their own.
 */
export function MosaicPanel({ device, profile, groups, background, top }: { device: UiDevice; profile: UiProfile; groups: MosaicGroup[]; background: boolean; top?: (map: MapApi) => ReactNode }) {
  const { state, act } = useApp();
  const st = state.devices[device.id]?.state ?? {};
  const [picked, setPicked] = useState<Target>();
  const [pickedGroup, setPickedGroup] = useState<string>();
  const run = (command: string, params: Record<string, unknown>, ok?: string) => act(() => api.command(device.id, command, params), ok);

  // The admin may have narrowed the list (Wall sources page), e.g. to leave out the media server's own outputs.
  const allowed = device.streams;
  const everyStream = (st.streams as string[] | undefined) ?? [];
  const playlists = (st.playlists as { id: string; name: string }[] | undefined) ?? [];
  const videos = (st.videos as { name: string }[] | undefined) ?? [];
  const slotsOf = (g: string) => (st[`groups.${g}.slots`] as Slot[] | undefined) ?? [];
  const bg = { on: isOn(st["background.on"]), ndiName: String(st["background.ndiName"] ?? ""), playlist: String(st["background.playlist"] ?? ""), video: String(st["background.video"] ?? ""), effect: lookOf(st["background.effect"]) };
  const animations = animationsOf(st);
  // The admin can leave the background off a canvas whose displays never use one.
  const hasBackground = background && device.touch?.background !== false && st["background.signal"] !== undefined && !!profile.commands.background_stream;

  // What's picked may have gone (the split changed): fall back to the first piece.
  // A canvas with no walls has only its background to choose, so that is picked from the start.
  // A wall that shows nothing of its own (off, or never filled) has no pieces yet. It is still
  // picked as its piece 1: giving that a stream fills the whole wall and switches it on.
  const pickable = (g: string, slot: number) => slotsOf(g).some((s) => s.slot === slot) || (slot === 1 && !slotsOf(g).length && groups.some((x) => x.id === g));
  // A canvas with no walls has only its background to choose, so that is picked from the start.
  const first: Target | undefined =
    groups[0] ? { kind: "slot", group: groups[0].id, slot: slotsOf(groups[0].id)[0]?.slot ?? 1 }
    : hasBackground ? { kind: "background" }
    : undefined;
  const target: Target | undefined =
    picked?.kind === "background" ? (hasBackground ? picked : first)
    : picked && pickable(picked.group, picked.slot) ? picked
    : first;
  const targetGroup = target?.kind === "slot" ? groups.find((g) => g.id === target.group) : undefined;
  // On the canvas picture: the wall last touched, which may have no pieces to pick (its content is off).
  const mapGroup = groups.find((g) => g.id === pickedGroup) ?? targetGroup ?? groups[0];
  const listed = top ? (mapGroup ? [mapGroup] : []) : groups;
  const mapApi: MapApi = {
    group: mapGroup?.id,
    slotsOf,
    arrangementOf: (g) => String(st[`groups.${g}.arrangement`] ?? ""),
    onOf: (g) => isOn(st[`groups.${g}.on`]),
    selected: (g, slot) => target?.kind === "slot" && target.group === g && target.slot === slot,
    pickSlot: (g, slot) => { setPicked({ kind: "slot", group: g, slot }); setPickedGroup(g); },
    pickGroup: (g) => { setPickedGroup(g); setPicked({ kind: "slot", group: g, slot: slotsOf(g)[0]?.slot ?? 1 }); },
    pickBackground: hasBackground ? () => setPicked({ kind: "background" }) : undefined,
    backgroundPicked: target?.kind === "background",
  };
  const targetSlot = target?.kind === "slot" ? slotsOf(target.group).find((s) => s.slot === target.slot) : undefined;
  const current = target?.kind === "background" ? bg : targetSlot;
  // What's on the picked piece stays in the list even if it isn't one of the ticked streams, so it shows as chosen.
  const streams = allowed ? everyStream.filter((n) => allowed.includes(n) || n === current?.ndiName) : everyStream;
  // The name staff know the picked piece by: the wall's own when it is one piece or not filled yet.
  const pieceName = targetSlot && slotsOf(targetGroup?.id ?? "").length > 1 ? targetSlot.name : targetGroup?.name ?? targetGroup?.id ?? "";
  const where = target?.kind === "background" ? "the background" : targetSlot && pieceName === targetSlot.name && groups.length > 1 ? `${targetSlot.name} of ${targetGroup?.name ?? ""}` : pieceName;

  const put = (what: { ndiName?: string; playlist?: string; video?: string }, label: string) => {
    if (!target) return;
    if (target.kind === "background") {
      if (what.ndiName) return run("background_stream", { ndiName: what.ndiName }, `Background: ${label}`);
      if (what.playlist) return run("background_playlist", { playlist: what.playlist }, `Background: ${label}`);
      return run("background_video", { video: what.video }, `Background: ${label}`);
    }
    const at = { group: target.group, slot: target.slot };
    if (what.ndiName) return run("slot_stream", { ...at, ndiName: what.ndiName }, `${pieceName}: ${label}`);
    return run("slot_playlist", { ...at, playlist: what.playlist }, `${pieceName}: ${label}`);
  };

  return (
    <div className="mosaic">
      <div className="mosaic-walls">
        {top?.(mapApi)}
        {listed.map((g) => {
          const slots = slotsOf(g.id);
          const arrangement = String(st[`groups.${g.id}.arrangement`] ?? "");
          const on = isOn(st[`groups.${g.id}.on`]);
          const activePreset = String(st[`groups.${g.id}.activePreset`] ?? "");
          const layout = boxes(arrangement, slots.length);
          // The admin may offer only some splits on a wall; the one it's in now stays so it shows as chosen.
          const offered = device.touch?.walls?.[g.id]?.splits;
          const splits = (g.arrangements ?? []).filter((a) => !offered || offered.includes(a.id) || a.id === arrangement);
          return (
            <div className="mosaic-wall" key={g.id}>
              <div className="row-between">
                <h4>{g.name ?? g.id}</h4>
                {/* Off with nothing set aside: there is nothing to switch back on until a stream is picked. */}
                <button className={`switch${on ? " on" : ""}`} aria-pressed={on} disabled={!on && st[`groups.${g.id}.canRestore`] === false} title={!on && st[`groups.${g.id}.canRestore`] === false ? "Nothing to switch back on. Pick what this wall shows first." : "Show or hide this wall's own content"} onClick={() => run("content", { group: g.id, on: !on })}>
                  {on ? "On" : "Off"}
                </button>
              </div>
              {splits.length > 1 && <div className="split-row">
                <span className="muted">Split</span>
                {splits.map((a) => (
                  <button key={a.id} className={`split-btn${a.id === arrangement ? " active" : ""}`} title={a.name} onClick={() => run("arrange", { group: g.id, arrangement: a.id }, a.name)}>
                    <span className="split-icon" aria-hidden="true">
                      {boxes(a.id, a.slots).map(([l, t, w, h], i) => <i key={i} style={{ left: `${l}%`, top: `${t}%`, width: `${w}%`, height: `${h}%` }} />)}
                    </span>
                    {a.name}
                  </button>
                ))}
              </div>}
              {!top && <div className={`screen${arrangement === "five" ? " wide" : ""}${on ? "" : " off"}`}>
                {slots.map((s, i) => {
                  const [l, t, w, h] = layout[i] ?? [0, 0, 100, 100];
                  const now = playing(s, st);
                  const selected = target?.kind === "slot" && target.group === g.id && target.slot === s.slot;
                  return (
                    <button
                      key={s.slot}
                      className={`piece${selected ? " selected" : ""}${now ? "" : " empty"}${s.signal === "lost" ? " lost" : ""}${s.ndiName && on ? " live" : ""}`}
                      style={{ left: `${l}%`, top: `${t}%`, width: `${w}%`, height: `${h}%` }}
                      aria-pressed={selected}
                      onClick={() => setPicked({ kind: "slot", group: g.id, slot: s.slot })}
                    >
                      {s.ndiName && on && <Preview key={s.ndiName} url={streamUrl(device, s.ndiName)} everyMs={500} quiet />}
                      <small>{s.name}</small>
                      <b>{now?.text ?? "Empty"}</b>
                      {s.signal === "lost" && <em>No signal</em>}
                    </button>
                  );
                })}
                {!slots.length && <span className="muted screen-note">{on ? "Nothing placed on this wall yet. Pick a split." : "This wall's content is off."}</span>}
              </div>}
              {top && !slots.length && <p className="muted">This wall shows the background. Tap a stream beside the picture to put it on the wall, or pick a preset.</p>}
              {(g.presets?.length ?? 0) > 0 && (
                <div className="preset-row">
                  <span className="muted">Presets</span>
                  {g.presets!.map((p) => (
                    <button key={p.id} className={`tile${p.id === activePreset ? " active" : ""}`} onClick={() => run("recall_preset", { group: g.id, preset: p.id }, p.name)}>
                      {p.name}
                    </button>
                  ))}
                </div>
              )}
            </div>
          );
        })}
        {hasBackground && (
          <button className={`backdrop${target?.kind === "background" ? " selected" : ""}`} aria-pressed={target?.kind === "background"} onClick={() => setPicked({ kind: "background" })}>
            {bg.ndiName && bg.on && <Preview key={bg.ndiName} url={streamUrl(device, bg.ndiName)} everyMs={1000} quiet />}
            <small>{groups.length ? "Background (under every wall), tap to change" : "Showing now"}</small>
            <b>{playing(bg, st)?.text ?? "Nothing chosen"}</b>
            <span className={`pill ${bg.on ? "ok" : ""}`}>{bg.on ? "on" : "off"}</span>
          </button>
        )}
      </div>

      <aside className="mosaic-side">
        {target ? (
          <>
            <h4>{target.kind === "background" && !groups.length ? "Show on this screen" : `Show on ${where}`}</h4>
            {target.kind === "background" && (
              <div className="row-between side-row">
                <span>Background</span>
                <button className={`switch${bg.on ? " on" : ""}`} aria-pressed={bg.on} onClick={() => run("background_on", { on: !bg.on })}>{bg.on ? "On" : "Off"}</button>
              </div>
            )}
            {target.kind === "background" && <h4>Streams</h4>}
            <div className="sources">
              {streams.map((s, i) => {
                const label = streamLabel(s);
                return (
                  <button key={s} className={`thumb${current?.ndiName === s ? " active" : ""}`} aria-pressed={current?.ndiName === s} onClick={() => put({ ndiName: s }, label.short)}>
                    {/* A live picture of the stream. The media server reads at most eight at once, so only the first eight get one. */}
                    {i < 8 ? <Preview url={streamUrl(device, s)} everyMs={2500} quiet /> : <span className="preview" />}
                    <b>{label.short}</b>
                    {label.detail && <small>{label.detail}</small>}
                  </button>
                );
              })}
              {!streams.length && <p className="muted">No streams on the network right now.</p>}
            </div>
            {playlists.length > 0 && (
              <>
                <h4>Playlists</h4>
                <div className="sources">
                  {playlists.map((p) => (
                    <button key={p.id} className={`tile${current?.playlist === p.id ? " active" : ""}`} onClick={() => put({ playlist: p.id }, p.name)}>{p.name}</button>
                  ))}
                </div>
              </>
            )}
            {animations.length > 0 && !!profile.commands[target.kind === "background" ? "background_effect" : "slot_effect"] && (
              <>
                <h4>Animations</h4>
                <AnimationTiles list={animations} value={lookOf(current?.effect)} onPlay={(look, label) => act(() => (target.kind === "background" ? playBackground(device, st, look) : playSlot(device, target.group, target.slot, look)), `${target.kind === "background" ? "Background" : pieceName}: ${label}`)} />
              </>
            )}
            {target.kind === "background" && videos.length > 0 && !!profile.commands.background_video && (
              <>
                <h4>Videos</h4>
                <div className="sources">
                  {videos.map((v) => (
                    <button key={v.name} className={`tile${bg.video === v.name ? " active" : ""}`} onClick={() => put({ video: v.name }, v.name)}>{v.name}</button>
                  ))}
                </div>
              </>
            )}
            {target.kind === "slot" && (
              <div className="side-actions">
                <button className="btn" disabled={!playing(targetSlot ?? {}, st)} title="Takes this piece's own content away, so the background shows there" onClick={() => run("slot_empty", { group: target.group, slot: target.slot }, `${pieceName}: background`)}>Show the background here</button>
                {!!profile.commands.restart_videos && <button className="btn" onClick={() => run("restart_videos", { group: target.group }, "Videos restarted")}>Restart videos</button>}
              </div>
            )}
          </>
        ) : (
          <p className="muted">{groups.length ? "Pick a split for the wall, then tap a piece of it to choose what it shows." : "This canvas has no walls to choose content for, and its background isn't offered here. The picture shows what it is sending out."}</p>
        )}
      </aside>
    </div>
  );
}
