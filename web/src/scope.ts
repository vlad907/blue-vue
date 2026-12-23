import { useSyncExternalStore } from "react";
import type { Ui, UiDevice } from "./api.ts";
import { audioDevices, isSpeaker, zonesOf, type Zone } from "./components/ZoneSound.tsx";
import { useApp } from "./context.tsx";

// Everything on the panel is about one room at a time, or the whole venue.
// This works out what belongs to the room that is picked, from the links the
// site already has: a device's room, a wall's TVs, the mosaic canvas a wall is
// linked to, and the audio zones tied to that canvas. Nothing here is saved on
// the server; the choice of room is remembered on this panel only.

const KEY = "bluevue.room";
const listeners = new Set<() => void>();
let current = (() => {
  try {
    return localStorage.getItem(KEY) ?? "";
  } catch {
    return "";
  }
})();

/** "" is the whole venue. */
export function setRoom(id: string) {
  current = id;
  try {
    localStorage.setItem(KEY, id);
  } catch {
    // A private window can refuse storage; the choice then lasts until the page reloads.
  }
  for (const l of listeners) l();
}

function useRoomId() {
  return useSyncExternalStore((l) => (listeners.add(l), () => listeners.delete(l)), () => current);
}

type Wall = Ui["groups"][number];

export interface Scope {
  /** The room picked; undefined for the whole venue. */
  room?: { id: string; name: string };
  name: string;
  /** TV walls with a screen in the room. */
  walls: Wall[];
  /** Mosaic canvases the room's walls are linked to (every one on the panel, for the venue). */
  canvases: UiDevice[];
  /** Audio zones tied to those canvases (every zone, for the venue). */
  zones: Zone[];
  /** Cable boxes and streaming boxes that are driven by remote: the room's own, then those shared by every room. */
  remotes: UiDevice[];
  /** Anything else in the room that isn't part of a wall: a projector, a lone TV, an encoder box whose picture can be fixed. */
  loose: UiDevice[];
}

function build(ui: Ui, devices: Record<string, { state: Record<string, unknown> } | undefined>, room: { id: string; name: string } | undefined): Scope {
  const byId = new Map(ui.devices.map((d) => [d.id, d]));
  const inRoom = (d: UiDevice) => !room || d.room === room.id;
  const category = (d: UiDevice) => ui.profiles[d.profile]?.category ?? "";
  const allWalls = ui.groups.filter((g) => g.kind === "wall");
  const walls = allWalls.filter((g) => !room || g.devices.some((id) => byId.get(id)?.room === room.id));
  const onPanel = ui.devices.filter((d) => ui.profiles[d.profile]?.capabilities.layoutPresets && !d.touch?.hidden);
  const canvases = room ? onPanel.filter((c) => c.room === room.id || walls.some((w) => w.mosaic?.device === c.id)) : onPanel;
  const everyZone = audioDevices(ui).flatMap((d) => zonesOf(ui, d, devices[d.id]?.state ?? {}));
  const zones = room ? everyZone.filter((z) => canvases.some((c) => isSpeaker(c, z))) : everyZone;
  const boxes = ui.devices.filter((d) => ["tuner", "player"].includes(category(d)));
  const inWall = new Set(allWalls.flatMap((g) => g.devices));
  return {
    room,
    name: room?.name ?? "Whole venue",
    walls,
    canvases,
    zones,
    remotes: [...boxes.filter((d) => inRoom(d) && !d.everyRoom), ...boxes.filter((d) => d.everyRoom)],
    loose: ui.devices.filter((d) => inRoom(d) && !inWall.has(d.id) && !d.touch?.hidden && (["display", "projector"].includes(category(d)) || isEncoder(ui, d))),
  };
}

const isEncoder = (ui: Ui, d: UiDevice) => !!ui.profiles[d.profile]?.capabilities.pictureFix;

/** What the picked room (or the whole venue) holds. */
export function useScope(): Scope {
  const { ui, state } = useApp();
  const id = useRoomId();
  return build(ui, state.devices, ui.rooms.find((r) => r.id === id));
}

/** The rooms worth offering: ones with something staff can control. An equipment rack isn't one. */
export function useRooms() {
  const { ui, state } = useApp();
  return ui.rooms.filter((r) => {
    const s = build(ui, state.devices, r);
    // A room whose only equipment is a mosaic canvas (an ultrawide, an outside TV) counts too.
    // A box shared by every room, or an encoder box in the rack, doesn't make one worth offering.
    return s.walls.length > 0 || s.canvases.length > 0 || s.remotes.some((d) => !d.everyRoom) || s.loose.some((d) => !isEncoder(ui, d));
  });
}
