/// <reference types="vite/client" />
import { api, type UiDevice, type UiProfile } from "../api.ts";
import { isOn } from "../template.ts";

// The animations the mosaic engine draws by itself (its "effects"), for a wall
// or a background with nothing better to show. The engine says which it has;
// the still pictures here are only for the tiles, and one without a picture
// gets its colours instead.

export interface Animation { id: string; name: string; about?: string; colors?: string[] }
/** What plays: one animation, or several taking turns. */
export interface Look { id: string; speed?: number; brightness?: number; cycle?: string[]; everyMinutes?: number }
type State = Record<string, unknown>;

const PICTURES = import.meta.glob<string>("../assets/animations/*.jpg", { eager: true, query: "?url", import: "default" });
const picture = (id: string) => PICTURES[`../assets/animations/${id}.jpg`];

export const animationsOf = (st: State) => (Array.isArray(st.effects) ? (st.effects as Animation[]) : []);

/** The animation chosen for a slot or the background; undefined when it plays something else. */
export const lookOf = (v: unknown): Look | undefined => (v && typeof v === "object" && (v as Look).id ? (v as Look) : undefined);
export const takesTurns = (look?: Look) => (look?.cycle?.length ?? 0) > 1;

export function lookName(st: State, look: Look) {
  if (takesTurns(look)) return `${look.cycle!.length} animations`;
  return animationsOf(st).find((a) => a.id === look.id)?.name ?? look.id;
}

/** Whether this canvas can play animations as its background: a new enough engine, and the admin offers a background on it. */
export const canAnimate = (device: UiDevice, profile: UiProfile | undefined, st: State) =>
  !!profile?.commands.background_effect && animationsOf(st).length > 0 && st["background.signal"] !== undefined && device.touch?.background !== false;

/** The animation showing in a canvas's background now. */
export const playingLook = (st: State) => (isOn(st["background.on"]) ? lookOf(st["background.effect"]) : undefined);

const params = (look: Look) => ({ effect: look.id, cycle: takesTurns(look) ? look.cycle!.join(",") : "", everyMinutes: look.everyMinutes ?? 5, speed: look.speed ?? 1, brightness: look.brightness ?? 1 });

const KINDS = [["ndiName", "background_stream"], ["playlist", "background_playlist"], ["video", "background_video"]] as const;

/** Plays it as the background, and leaves a note of what was there (on the server, for every panel) so that stopping brings it back. */
export function playBackground(device: UiDevice, st: State, look: Look) {
  const kind = KINDS.find(([k]) => st[`background.${k}`]);
  const before = lookOf(st["background.effect"]) ? String(st["background.before"] ?? "") : isOn(st["background.on"]) && kind ? `${kind[0]}:${st[`background.${kind[0]}`]}` : "";
  return api.command(device.id, "background_effect", { ...params(look), before });
}

export const playSlot = (device: UiDevice, group: string, slot: number, look: Look) => api.command(device.id, "slot_effect", { group, slot, ...params(look) });

/** Ends the background's animation: back to what played there before it, or off. */
export function stopBackground(device: UiDevice, st: State) {
  const [, key, value] = /^(\w+):(.+)$/s.exec(String(st["background.before"] ?? "")) ?? [];
  const command = KINDS.find(([k]) => k === key)?.[1];
  return command ? api.command(device.id, command, { [key]: value }) : api.command(device.id, "background_on", { on: false });
}

/** Tiles to choose an animation from, and the switch to let several take turns. `value` is what plays now. */
export function AnimationTiles({ list, value, onPlay, className = "sources" }: { list: Animation[]; value?: Look; onPlay: (look: Look, label: string) => void; className?: string }) {
  const turns = takesTurns(value);
  const cycle = value?.cycle ?? [];
  const base = { speed: value?.speed, brightness: value?.brightness, everyMinutes: value?.everyMinutes };
  const nameOf = (id: string) => list.find((a) => a.id === id)?.name ?? id;
  const tap = (a: Animation) => {
    if (!turns) return onPlay({ ...base, id: a.id }, a.name);
    const next = cycle.includes(a.id) ? cycle.filter((x) => x !== a.id) : [...cycle, a.id];
    // Two are the fewest that can take turns.
    if (next.length > 1) onPlay({ ...base, id: next.includes(value!.id) ? value!.id : next[0], cycle: next }, `${next.length} taking turns`);
  };
  return (
    <>
      {value && (
        <div className="turns">
          <span>{turns ? "Taking turns. Tap to add or leave out." : "Take turns"}</span>
          {turns && (
            <select aria-label="Minutes each" value={value.everyMinutes ?? 5} onChange={(e) => onPlay({ ...value, everyMinutes: Number(e.target.value) }, `Every ${e.target.value} min`)}>
              {[...new Set([1, 2, 5, 10, 15, 30, 60, value.everyMinutes ?? 5])].sort((a, b) => a - b).map((m) => <option key={m} value={m}>{m} min each</option>)}
            </select>
          )}
          <button
            className={`switch${turns ? " on" : ""}`}
            aria-pressed={turns}
            aria-label="Take turns"
            onClick={() => (turns ? onPlay({ ...base, id: value.id }, nameOf(value.id)) : onPlay({ ...base, id: value.id, cycle: list.map((a) => a.id) }, "Taking turns"))}
          >
            {turns ? "On" : "Off"}
          </button>
        </div>
      )}
      <div className={className}>
        {list.map((a) => {
          const on = turns ? cycle.includes(a.id) : value?.id === a.id;
          const src = picture(a.id);
          return (
            <button key={a.id} className={`thumb animation${on ? " active" : ""}`} aria-pressed={on} title={a.about} onClick={() => tap(a)}>
              {src ? <img src={src} alt="" loading="lazy" /> : <span className="animation-colors" style={{ background: a.colors?.length ? `linear-gradient(120deg, ${a.colors.join(", ")})` : undefined }} />}
              <b>{a.name}</b>
            </button>
          );
        })}
      </div>
    </>
  );
}
