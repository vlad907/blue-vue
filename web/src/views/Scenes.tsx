import { api } from "../api.ts";
import { ActionButton } from "../components/Motion.tsx";
import { TileGrid, useWidth } from "../components/Tiles.tsx";
import { useApp } from "../context.tsx";

// Every scene, filling the screen between the top and the bar along the bottom:
// two across for up to four, three across from five. The words sit at the foot
// of each tile, so names line up whatever the length of the line under them.

export function Scenes() {
  const { ui, state, act } = useApp();
  const width = useWidth();
  if (!ui.scenes.length) return <p className="empty">No scenes yet. Build them in the admin.</p>;
  const n = ui.scenes.length;
  const cols = width < 600 ? (n > 1 ? 2 : 1) : n <= 4 ? Math.min(n, 2) : 3;
  return (
    <TileGrid cols={cols} fill className="scene-grid">
      {ui.scenes.map((s) => {
        const active = state.activeScene === s.id;
        return (
          <ActionButton key={s.id} className={`scene-tile${active ? " active" : ""}`} hold={s.hold} disabled={state.busy} onAct={() => act(() => api.scene(s.id), `${s.name} done`)}>
            {active && <span className="pill ok">On now</span>}
            <b>{s.name}</b>
            <small>{s.description ?? "\u00a0"}</small>
          </ActionButton>
        );
      })}
    </TileGrid>
  );
}
