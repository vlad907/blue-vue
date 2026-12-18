import { useEffect, useState } from "react";
import { type Control, type UiDevice, type UiProfile } from "../api.ts";
import { Controls } from "../components/Controls.tsx";
import { CanvasMap } from "../components/CanvasMap.tsx";
import { Icon } from "../components/Icon.tsx";
import { Pick, TileGrid, balanced, useWidth } from "../components/Tiles.tsx";
import { WallStage } from "../components/WallStage.tsx";
import { ICONS, PAGES, go } from "../routes.ts";
import { canDraw, wallShown, type MosaicGroup } from "../components/MosaicPanel.tsx";
import { useApp } from "../context.tsx";
import { useScope } from "../scope.ts";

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

/** A canvas's name as staff know it: without the installer's "Mosaic:" in front. */
const plain = (name: string) => name.replace(/^mosaic:\s*/i, "") || name;

export function Walls() {
  const { ui, state } = useApp();
  const scope = useScope();
  const width = useWidth();
  const [map, setMap] = useState(false);
  const none = new Set<string>();
  const canvases = scope.canvases
    .map((d) => ({ device: d, profile: ui.profiles[d.profile] }))
    .filter((c) => mosaicParts(c.device, c.profile, none, state.devices[c.device.id]?.state.groupList, hasBackdrop(c.profile, state.devices[c.device.id]?.state)).any);
  // Every wall the room has, across its canvases. A canvas with no wall of its own (one screen
  // that follows the background) is listed too, and opens on its map.
  const walls = canvases.flatMap((c) => {
    const drawn = mosaicParts(c.device, c.profile, none, state.devices[c.device.id]?.state.groupList).drawn;
    return drawn.length ? drawn.map((g) => ({ ...c, group: g as MosaicGroup | undefined })) : [{ ...c, group: undefined as MosaicGroup | undefined }];
  });
  // "#walls/<canvas>" and "#walls/<canvas>/<wall>" both land here; the first opens the canvas's only wall.
  const [canvasId, groupId] = usePicked().split("/");
  const ofCanvas = walls.filter((w) => w.device.id === canvasId);
  const current = walls.find((w) => w.device.id === canvasId && w.group?.id === groupId) ?? (ofCanvas.length === 1 ? ofCanvas[0] : undefined) ?? (walls.length === 1 ? walls[0] : undefined);
  const several = new Set(walls.map((w) => w.device.id)).size > 1;

  if (!walls.length) return <p className="empty">{scope.room ? `${scope.name} has no video walls.` : "No video walls yet. Add the mosaic engine in the admin."}</p>;

  if (!current) {
    return (
      <div className="flow">
        <h2>Which wall?</h2>
        <TileGrid cols={balanced(walls.length, width < 600 ? 2 : width < 1100 ? 3 : 4)}>
          {walls.map((w) => (
            <Pick key={`${w.device.id}|${w.group?.id ?? ""}`} name={w.group?.name ?? plain(w.device.name)} note={w.group ? (several ? plain(w.device.name) : undefined) : "One screen"} icon={PAGES.walls.icon} onClick={() => go("walls", `${w.device.id}/${w.group?.id ?? ""}`)} />
          ))}
        </TileGrid>
      </div>
    );
  }

  const back = walls.length > 1 ? <button className="home-button" onClick={() => go("walls")}><Icon d={ICONS.back} size={20} /><span>Walls</span></button> : undefined;
  const mapToggle = current.group && (
    <div className="seg view-toggle">
      <button className={map ? "" : "active"} onClick={() => setMap(false)}>Wall</button>
      <button className={map ? "active" : ""} onClick={() => setMap(true)}>Map</button>
    </div>
  );
  // The map is the installer's picture of the whole canvas: every screen where it sits, loose
  // ones included. It is the only view for a canvas that has no wall.
  if (map || !current.group) {
    return (
      <>
        <div className="stage-row">{back}{mapToggle}</div>
        <MosaicSection key={current.device.id} device={current.device} profile={current.profile} skip={none} />
      </>
    );
  }
  return <WallStage key={`${current.device.id}|${current.group.id}`} device={current.device} profile={current.profile} group={current.group} head={<>{back}{mapToggle}</>} />;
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

