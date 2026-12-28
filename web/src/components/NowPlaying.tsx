import { api } from "../api.ts";
import { useApp } from "../context.tsx";
import { nextLevel } from "../level.ts";
import { ICONS, go } from "../routes.ts";
import { useScope } from "../scope.ts";
import { isOn } from "../template.ts";
import { Icon } from "./Icon.tsx";
import { ActionButton } from "./Motion.tsx";
import { lookName, playingLook } from "./Animations.tsx";
import { playing, wallShown, type Slot } from "./MosaicPanel.tsx";
import { useRepeat, zoneLevel, zoneNow } from "./ZoneSound.tsx";

// The bar along the bottom of every screen: what the room is watching and
// listening to, with volume, mute and "off" always in reach, so a volume change
// never needs a trip to another screen. Tapping what is playing opens its full
// controls.

export function NowPlaying() {
  const { ui, state, act } = useApp();
  const scope = useScope();

  // Watching: what the room's mosaic walls show; failing that, the input its TV walls were last sent to.
  const onWalls = scope.canvases.flatMap((c) => {
    const st = state.devices[c.id]?.state ?? {};
    const groups = Array.isArray(st.groupList) ? (st.groupList as { id: string }[]) : [];
    return groups
      .filter((g) => wallShown(c, g.id) && isOn(st[`groups.${g.id}.on`]))
      .flatMap((g) => ((st[`groups.${g.id}.slots`] as Slot[] | undefined) ?? []).map((s) => playing(s, st)?.text ?? ""));
  });
  // Nothing on the walls themselves: the animation behind them is what the room sees.
  const behind = scope.canvases.flatMap((c) => {
    const st = state.devices[c.id]?.state ?? {};
    const look = playingLook(st);
    return look ? [lookName(st, look)] : [];
  });
  const inputs = scope.walls.flatMap((w) =>
    w.devices.map((id) => {
      const d = ui.devices.find((x) => x.id === id);
      const key = d && (ui.profiles[d.profile]?.capabilities.source as { state?: string } | undefined)?.state;
      return key ? String(state.devices[id]?.state[key] ?? "") : "";
    }));
  const names = [...new Set((onWalls.some(Boolean) ? onWalls : behind.length ? behind : inputs).filter(Boolean))];
  const watching = names.length ? `${names.slice(0, 3).join(" · ")}${names.length > 3 ? ` +${names.length - 3}` : ""}` : "";

  // Listening: the room's zones. Volume keys work on all of them together, each from where it is.
  const zones = scope.zones.map((z) => ({ zone: z, level: zoneLevel(z, state.devices[z.device.id]?.state ?? {}), now: zoneNow(ui, state.devices, z) }));
  const heard = [...new Set(zones.map((z) => z.now).filter(Boolean))];
  const listening = heard.length ? `${heard.slice(0, 2).join(" · ")}${heard.length > 2 ? ` +${heard.length - 2}` : ""}` : "";
  // In the whole venue there is no one volume to turn: the keys appear once a room with speakers is picked.
  const keys = !!scope.room && zones.some((z) => z.level.canGain);
  const allMuted = zones.length > 0 && zones.every((z) => z.level.muted);
  // Shown as 0 to 100, like the bar on the zone's own card.
  const loudest = zones.reduce<number | undefined>((m, z) => {
    if (z.level.gain === undefined) return m;
    const pct = Math.round(((z.level.gain - z.level.min) / (z.level.max - z.level.min || 1)) * 100);
    return m === undefined ? pct : Math.max(m, pct);
  }, undefined);

  const settle = async (jobs: Promise<unknown>[]) => {
    const failed = (await Promise.allSettled(jobs)).flatMap((r) => (r.status === "rejected" ? [(r.reason as Error).message] : []));
    if (failed.length) throw new Error(failed.join("; "));
  };
  // Each press moves every zone of the room one step from where it is; holding repeats.
  const nudge = (dir: number, held: boolean) =>
    act(() => settle(zones.filter((z) => z.level.canGain).map((z) => z.level.setGain(nextLevel(z.level.gain ?? z.level.min, z.level.min, z.level.max, dir, held)))));
  const down = useRepeat((held) => void nudge(-1, held));
  const up = useRepeat((held) => void nudge(1, held));
  const mute = () => act(() => settle(zones.filter((z) => z.level.canMute).map((z) => z.level.setMute(!allMuted))), allMuted ? `${scope.name} unmuted` : `${scope.name} muted`);
  // Off: the room's walls, and its loose screens. For the whole venue this is the same switch as TV power's.
  const off = () =>
    act(
      () =>
        scope.room
          ? settle([...scope.walls.map((w) => api.groupCapability(w.id, "power", "off")), ...scope.loose.filter((d) => ui.profiles[d.profile]?.capabilities.power).map((d) => api.capability(d.id, "power", "off"))])
          : api.allWalls("off"),
      `${scope.name} off`,
    );
  const hasScreens = scope.walls.length > 0 || scope.loose.length > 0;

  return (
    <footer className="nowbar" aria-label={`Now playing in ${scope.name}`}>
      <button className="now-part" onClick={() => go(scope.canvases.length ? "walls" : "tvs")} disabled={!hasScreens && !scope.canvases.length}>
        <Icon d={ICONS.screen} />
        <span><small>Watching</small><b>{watching || (hasScreens ? "Nothing chosen" : "No screens here")}</b></span>
      </button>
      {zones.length > 0 && (
        <button className="now-part" onClick={() => go("listen")}>
          <Icon d={allMuted ? ICONS.muted : ICONS.speaker} />
          <span><small>Listening</small><b>{allMuted ? "Muted" : listening || "Nothing chosen"}{keys && !allMuted && loudest !== undefined ? ` · ${loudest}` : ""}</b></span>
        </button>
      )}
      <div className="now-keys">
        {keys && (
          <>
            <button className="round" aria-label="Volume down" {...down}><Icon d={ICONS.minus} /></button>
            <button className="round" aria-label="Volume up" {...up}><Icon d={ICONS.plus} /></button>
          </>
        )}
        {zones.some((z) => z.level.canMute) && (
          <button className={`round${allMuted ? " active" : ""}`} aria-label={allMuted ? "Unmute" : "Mute"} aria-pressed={allMuted} onClick={mute}><Icon d={ICONS.muted} /></button>
        )}
        {hasScreens && (
          <ActionButton className="round off" hold onAct={off}>
            <Icon d={ICONS.power} />
            <span className="off-label">{scope.room ? "Room off" : "All off"}</span>
          </ActionButton>
        )}
      </div>
    </footer>
  );
}
