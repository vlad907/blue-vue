import { useEffect, useState } from "react";
import { type Control, type UiDevice, type UiProfile } from "../api.ts";
import { Controls } from "../components/Controls.tsx";
import { CanvasMap } from "../components/CanvasMap.tsx";
import { Icon } from "../components/Icon.tsx";
import { Pick, TileGrid, balanced, useWidth } from "../components/Tiles.tsx";
import { ICONS, PAGES, go } from "../routes.ts";
import { canDraw, wallShown, type MosaicGroup } from "../components/MosaicPanel.tsx";
import { useApp } from "../context.tsx";
import { useScope } from "../scope.ts";

/** The canvas picked in the sub-menu, kept in the address ("#walls/inside-bar") so a reload or a bookmark comes back to it. */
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

/** A canvas's name as staff know it: without the installer's "Mosaic:" in front. */
const plain = (name: string) => name.replace(/^mosaic:\s*/i, "") || name;

export function Walls() {
  const { ui, state } = useApp();
  const scope = useScope();
  const width = useWidth();
  const none = new Set<string>();
  // Every canvas opens as its map: the live picture it is sending out, with each wall drawn where
  // it hangs. Staff tap a wall on the picture, then what it should show in the list beside it.
  const canvases = scope.canvases
    .map((d) => ({ device: d, profile: ui.profiles[d.profile] }))
    .map((c) => ({ ...c, parts: mosaicParts(c.device, c.profile, none, state.devices[c.device.id]?.state.groupList, hasBackdrop(c.profile, state.devices[c.device.id]?.state)) }))
    .filter((c) => c.parts.any);
  // "#walls/<canvas>" opens that canvas. An older "#walls/<canvas>/<wall>" address opens it too.
  const [canvasId] = usePicked().split("/");
  const current = canvases.find((c) => c.device.id === canvasId) ?? (canvases.length === 1 ? canvases[0] : undefined);

  if (!canvases.length) return <p className="empty">{scope.room ? `${scope.name} has no video walls.` : "No video walls yet. Add the mosaic engine in the admin."}</p>;

  if (!current) {
    return (
      <div className="flow">
        <h2>Which wall?</h2>
        <TileGrid cols={balanced(canvases.length, width < 600 ? 2 : width < 1100 ? 3 : 4)}>
          {canvases.map((c) => {
            const walls = c.parts.drawn.length;
            return <Pick key={c.device.id} name={plain(c.device.name)} note={walls > 1 ? `${walls} walls` : walls ? undefined : "One screen"} icon={PAGES.walls.icon} onClick={() => go("walls", c.device.id)} />;
          })}
        </TileGrid>
      </div>
    );
  }

  return (
    <>
      {canvases.length > 1 && <div className="stage-row"><button className="home-button" onClick={() => go("walls")}><Icon d={ICONS.back} size={20} /><span>Walls</span></button></div>}
      <MosaicSection key={current.device.id} device={current.device} profile={current.profile} skip={none} />
    </>
  );
}

const soundOf = (profile: UiProfile) => profile.capabilities.soundSource as { outputsFrom: string } | undefined;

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
  // Its sound outputs aren't listed here: sound is all on the Audio page.
  // The admin left the background off this canvas: neither its tiles nor its plain card show.
  const bgOff = device.touch?.background === false;
  const sound = soundOf(profile);
  const others: Control[] = profile.controls.filter((c) => c !== groupControl && !(sound && c.repeat === `state.${sound.outputsFrom}`) && (c.type === "presets" || (c.type === "group" && ((!drawn.length && !backdrop && !bgOff) || !!c.repeat))));
  return { groupControl, drawn, plain, others, unlinked: unlinked.length > 0, any: unlinked.length > 0 || others.length > 0 || (backdrop && !bgOff) };
}

function MosaicSection({ device, profile, skip }: { device: UiDevice; profile: UiProfile; skip: Set<string> }) {
  const { state } = useApp();
  const { groupControl, drawn, plain, others, any } = mosaicParts(device, profile, skip, state.devices[device.id]?.state.groupList, hasBackdrop(profile, state.devices[device.id]?.state));
  if (!any) return null;
  return (
    <div className="mosaic-section">
      <h2>{device.name.replace(/^mosaic:\s*/i, "")}</h2>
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
    </div>
  );
}

