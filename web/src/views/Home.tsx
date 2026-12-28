import { api } from "../api.ts";
import { canAnimate } from "../components/Animations.tsx";
import { Icon } from "../components/Icon.tsx";
import { Pick, TileGrid, balanced, useWidth } from "../components/Tiles.tsx";
import { Touchdown } from "../components/Touchdown.tsx";
import { WrappedPictures } from "../components/WrappedPictures.tsx";
import { useApp } from "../context.tsx";
import { HIDDEN_BY, PAGES, go, type PageId } from "../routes.ts";
import { useScope } from "../scope.ts";

// Where every visit starts: the scenes as favourites, one tap each, and a big
// round button for each thing that can be done in the room that is picked.
// A button only shows when the room has something for it.

export function Home() {
  const { ui, state, act } = useApp();
  const scope = useScope();
  const shown = (p: PageId) => !ui.hiddenTabs.includes(HIDDEN_BY[p] ?? "");
  const hasGuide = ui.channels.length > 0 && ui.devices.some((d) => ui.profiles[d.profile]?.capabilities.tuner);

  const tiles = ([
    ["watch", scope.canvases.length > 0 || (scope.remotes.length > 0 && shown("remote"))],
    ["remote", scope.remotes.length > 0],
    ["listen", scope.zones.length > 0],
    ["walls", scope.canvases.length > 0],
    ["animations", scope.canvases.some((d) => canAnimate(d, ui.profiles[d.profile], state.devices[d.id]?.state ?? {}))],
    ["tvs", scope.walls.length > 0],
    ["guide", hasGuide],
    ["devices", scope.loose.length > 0],
  ] as [PageId, boolean][]).filter(([p, has]) => has && shown(p));

  // The scenes are already the row at the top, so they get no circle of their own.
  const width = useWidth();
  const most = width < 600 ? 3 : width < 1100 ? 5 : 6;

  return (
    <div className="home">
      <WrappedPictures />
      <Touchdown />
      {ui.scenes.length > 0 && shown("scenes") && (
        <section aria-label="Scenes">
          <h4>Scenes</h4>
          <TileGrid cols={balanced(ui.scenes.length, width < 600 ? 2 : 4)}>
            {ui.scenes.map((s) => (
              <Pick key={s.id} name={s.name} note={s.description} active={state.activeScene === s.id} hold={s.hold} disabled={state.busy} onAct={() => act(() => api.scene(s.id), `${s.name} done`)} />
            ))}
          </TileGrid>
        </section>
      )}
      <nav aria-label={`What you can do in ${scope.name}`}>
        <TileGrid cols={balanced(tiles.length, most)} className="dests">
          {tiles.map(([p]) => (
            <button key={p} className="dest" onClick={() => go(p)}>
              <span className="disc"><Icon d={PAGES[p].icon} size={44} /></span>
              <span>{PAGES[p].title}</span>
            </button>
          ))}
        </TileGrid>
      </nav>
      {!tiles.length && <p className="empty">Nothing is set up for {scope.name} yet. Pick another room, or add devices in the admin.</p>}
    </div>
  );
}
