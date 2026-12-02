import { useEffect, useState } from "react";
import { api, type Control, type UiDevice, type UiProfile } from "../api.ts";
import { Controls } from "../components/Controls.tsx";
import { CanvasMap } from "../components/CanvasMap.tsx";
import { canDraw, streamLabel, wallShown, type MosaicGroup } from "../components/MosaicPanel.tsx";
import { ZoneLevel, ZoneSource, speakersOf } from "../components/ZoneSound.tsx";
import { useApp } from "../context.tsx";

/** The wall picked in the sub-menu, kept in the address ("#walls/centre") so a reload or a bookmark comes back to it. */
function usePicked() {
  const read = () => decodeURIComponent(location.hash.slice(1).split("/")[1] ?? "");
  const [picked, setPicked] = useState(read);
  useEffect(() => {
    const onHash = () => setPicked(read());
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, []);
  return picked;
}

export function Walls() {
  const { ui, state } = useApp();
  // One entry per canvas the admin has left on the panel. Every wall of a canvas is here, whether
  // or not its TVs are a wall on the TV power page.
  const none = new Set<string>();
  const canvases = ui.devices
    .filter((d) => ui.profiles[d.profile]?.capabilities.layoutPresets && !d.touch?.hidden)
    .map((d) => ({ device: d, profile: ui.profiles[d.profile] }))
    .filter((c) => mosaicParts(c.device, c.profile, none, state.devices[c.device.id]?.state.groupList, hasBackdrop(c.profile, state.devices[c.device.id]?.state)).any);
  const picked = usePicked();

  // One canvas at a time: with several, a sub-menu picks which.
  const menu = canvases.length > 1;
  const current = canvases.find((c) => c.device.id === picked) ?? canvases[0];

  return (
    <>
      {menu && (
        <nav className="seg wall-menu" aria-label="Video walls">
          {canvases.map((c) => (
            <button key={c.device.id} className={current === c ? "active" : ""} aria-current={current === c ? "page" : undefined} onClick={() => { location.hash = `walls/${encodeURIComponent(c.device.id)}`; }}>
              {c.device.name}
            </button>
          ))}
        </nav>
      )}
      {current && <MosaicSection key={current.device.id} device={current.device} profile={current.profile} skip={none} />}
      {!canvases.length && <p className="empty">No video walls yet. Add the mosaic engine in the admin.</p>}
    </>
  );
}

interface SoundSource { select: string; param: string; outputParam: string; outputsFrom: string; state: string; optionsFrom: string }
const soundOf = (profile: UiProfile) => profile.capabilities.soundSource as SoundSource | undefined;

/**
 * Which stream's sound a canvas sends out, chosen in the wall's own frame. Only the choice:
 * how loud it is belongs to the Audio page.
 */
function CanvasSound({ device, profile }: { device: UiDevice; profile: UiProfile }) {
  const { ui, state, act } = useApp();
  // With speakers of its own, the wall gets their whole sound here: where from, which TV, how loud.
  const speakers = speakersOf(ui, device, state.devices);
  if (speakers.length) {
    return (
      <div className="cards zones wall-sound">
        {speakers.map((z) => (
          <section className="card zone" key={`${z.device.id}|${z.id}`}>
            <h3>Sound: {z.name}</h3>
            <ZoneSource zones={[z]} toast={z.name} wall={device} />
            <ZoneLevel zone={z} />
          </section>
        ))}
      </div>
    );
  }
  const cap = soundOf(profile);
  const st = state.devices[device.id]?.state ?? {};
  const outputs = cap && Array.isArray(st[cap.outputsFrom]) ? (st[cap.outputsFrom] as { id: string; name?: string }[]) : [];
  if (!cap || !outputs.length || device.settings.noSound) return null;
  const all = Array.isArray(st[cap.optionsFrom]) ? (st[cap.optionsFrom] as string[]) : [];
  const offered = device.streams ? all.filter((n) => device.streams!.includes(n)) : all;
  return (
    <div className="canvas-sound">
      {outputs.map((o) => {
        const playing = st[cap.state.replace("*", o.id)] as string | undefined;
        // What plays now stays in the list even if it isn't one of the ticked streams, so it shows as chosen.
        const streams = playing && !offered.includes(playing) ? [...offered, playing] : offered;
        const problem = st[`audio.${o.id}.problem`] as string | undefined;
        return (
          <label className="field" key={o.id}>
            <span>{outputs.length > 1 ? `Sound: ${o.name ?? o.id}` : "Sound"}</span>
            <select
              value={playing ?? ""}
              onChange={(e) => {
                const n = e.target.value;
                if (n !== "") void act(() => api.command(device.id, cap.select, { [cap.outputParam]: o.id, [cap.param]: n }), `Sound: ${streamLabel(n).short}`);
              }}
            >
              {!playing && <option value="">—</option>}
              {streams.map((n) => <option key={n} value={n}>{streamLabel(n).short}</option>)}
            </select>
            {problem && <span className="err">{problem}</span>}
          </label>
        );
      })}
    </div>
  );
}

/** Whether a canvas's background can be chosen from tiles: the engine reports it and the device type has the command. */
const hasBackdrop = (profile: UiProfile, st: Record<string, unknown> | undefined) => !!profile.commands.background_stream && st?.["background.signal"] !== undefined;

/** What a canvas has to show outside the TV wall cards: its unlinked walls (drawn or plain) and engine-wide controls. */
function mosaicParts(device: UiDevice, profile: UiProfile, skip: Set<string>, list: unknown, backdrop = false) {
  const groupControl = profile.controls.find((c) => c.type === "group" && c.repeat);
  const unlinked = Array.isArray(list) ? (list as { id: string; name?: string }[]).filter((g) => !skip.has(g.id) && wallShown(device, g.id)) : [];
  // Walls the engine reports splits for are drawn; tap a piece, then its source. The rest keep the plain controls.
  const drawn = unlinked.filter((g) => canDraw(profile, g as MosaicGroup)) as MosaicGroup[];
  const plain = unlinked.filter((g) => !canDraw(profile, g as MosaicGroup));
  // The drawn panel has the background in it (`backdrop`: also on a canvas with no walls, as tiles to
  // tap), so the plain background card (a group with no repeat) is left out.
  // Its sound outputs get the one "Sound" choice (CanvasSound) in place of their plain controls.
  const sound = soundOf(profile);
  const others: Control[] = profile.controls.filter((c) => c !== groupControl && !(sound && c.repeat === `state.${sound.outputsFrom}`) && (c.type === "presets" || (c.type === "group" && ((!drawn.length && !backdrop) || !!c.repeat))));
  return { groupControl, drawn, plain, others, unlinked: unlinked.length > 0, any: unlinked.length > 0 || others.length > 0 || backdrop };
}

function MosaicSection({ device, profile, skip }: { device: UiDevice; profile: UiProfile; skip: Set<string> }) {
  const { state } = useApp();
  const { groupControl, drawn, plain, others, any } = mosaicParts(device, profile, skip, state.devices[device.id]?.state.groupList, hasBackdrop(profile, state.devices[device.id]?.state));
  if (!any) return null;
  return (
    <div className="mosaic-section">
      <h2>{device.name}</h2>
      <CanvasMap device={device} profile={profile} groups={drawn} />
      <div className="controls">
        {groupControl &&
          plain.map((g) => (
            <div className="control-group" key={g.id}>
              <h4>{g.name ?? g.id}</h4>
              <Controls device={device} profile={profile} controls={groupControl.controls ?? []} item={g} />
            </div>
          ))}
      </div>
      <Controls device={device} profile={profile} controls={others} />
      <CanvasSound device={device} profile={profile} />
    </div>
  );
}

