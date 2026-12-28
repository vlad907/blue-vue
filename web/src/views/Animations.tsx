import { useState } from "react";
import { api, type UiDevice } from "../api.ts";
import { AnimationTiles, animationsOf, canAnimate, playBackground, playingLook, stopBackground, type Look } from "../components/Animations.tsx";
import { ActionButton } from "../components/Motion.tsx";
import { wallShown } from "../components/MosaicPanel.tsx";
import { useApp } from "../context.tsx";
import { useScope } from "../scope.ts";
import { isOn } from "../template.ts";

// Animated backgrounds, for when there is nothing good to put on the screens:
// tap one and it plays on the walls that are picked. A wall with a picture of
// its own keeps it, with the animation around it, until staff say otherwise.

type State = Record<string, unknown>;
const plain = (name: string) => name.replace(/^mosaic:\s*/i, "") || name;
const and = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** The walls of a canvas that staff may change, and whether each shows a picture of its own. */
function wallsOf(device: UiDevice, st: State) {
  const list = Array.isArray(st.groupList) ? (st.groupList as { id: string; name?: string }[]) : [];
  return list.filter((g) => wallShown(device, g.id)).map((g) => ({
    id: g.id,
    name: g.name ?? g.id,
    on: isOn(st[`groups.${g.id}.on`]),
    canRestore: isOn(st[`groups.${g.id}.canRestore`]),
  }));
}

export function Animations() {
  const { ui, state, act } = useApp();
  const scope = useScope();
  const [unticked, setUnticked] = useState<string[]>([]);

  const canvases = scope.canvases
    .map((device) => ({ device, st: state.devices[device.id]?.state ?? {} }))
    .filter((c) => canAnimate(c.device, ui.profiles[c.device.profile], c.st))
    .map((c) => ({ ...c, look: playingLook(c.st), walls: wallsOf(c.device, c.st) }));
  if (!canvases.length) return <p className="empty">No walls in {scope.name} can play animations.</p>;

  // While something plays the buttons say where, and switch it on and off there; before that they only pick.
  const playing = canvases.filter((c) => c.look);
  const ticked = canvases.filter((c) => !unticked.includes(c.device.id));
  const targets = playing.length ? playing : ticked.length ? ticked : canvases;
  const look = playing[0]?.look;

  const all = async (jobs: Promise<unknown>[]) => {
    const failed = (await Promise.allSettled(jobs)).flatMap((r) => (r.status === "rejected" ? [(r.reason as Error).message] : []));
    if (failed.length) throw new Error(failed.join("; "));
  };
  type Canvas = (typeof canvases)[number];
  const content = (list: Canvas[], on: boolean) => list.flatMap((c) => c.walls.filter((w) => (on ? !w.on && w.canRestore : w.on)).map((w) => api.command(c.device.id, "content", { group: w.id, on })));
  const play = (next: Look, label: string) => act(() => all(targets.map((c) => playBackground(c.device, c.st, next))), label);
  const stop = (list: Canvas[]) => act(() => all([...list.map((c) => stopBackground(c.device, c.st)), ...content(list, true)]), "Animation stopped");
  const toggle = async (c: Canvas) => {
    if (!playing.length) return setUnticked((u) => (u.includes(c.device.id) ? u.filter((x) => x !== c.device.id) : [...u, c.device.id]));
    await (c.look ? stop([c]) : act(() => playBackground(c.device, c.st, look!)));
  };

  const covering = playing.flatMap((c) => c.walls.filter((w) => w.on).map((w) => (canvases.length > 1 && !plain(c.device.name).includes(w.name) ? `${w.name} (${plain(c.device.name)})` : w.name)));

  return (
    <div className="animations">
      {canvases.length > 1 && (
        <div className="touchdown-walls" role="group" aria-label="Walls the animation plays on">
          <span className="muted">Plays on</span>
          {canvases.map((c) => {
            const on = targets.includes(c);
            return <ActionButton key={c.device.id} className={`btn${on ? " active" : ""}`} pressed={on} disabled={on && targets.length === 1} onAct={() => toggle(c)}>{plain(c.device.name)}</ActionButton>;
          })}
        </div>
      )}
      {playing.length > 0 && (
        <div className="animation-now">
          <p>
            {covering.length > 0
              ? `${and(covering)} ${covering.length > 1 ? "keep their own pictures" : "keeps its own picture"}, so the animation plays around ${covering.length > 1 ? "them" : "it"}.`
              : "Stop brings back what the walls showed before."}
          </p>
          {covering.length > 0 && <ActionButton className="btn" onAct={() => act(() => all(content(playing, false)), "On every wall picked")}>Cover {covering.length > 1 ? "them" : "it"} too</ActionButton>}
          <ActionButton className="btn" onAct={() => stop(playing)}>Stop</ActionButton>
        </div>
      )}
      <AnimationTiles className="animation-grid" list={animationsOf(targets[0].st)} value={look} onPlay={play} />
    </div>
  );
}
