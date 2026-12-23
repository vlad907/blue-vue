import { useState } from "react";
import { api, type UiDevice } from "../api.ts";
import { streamLabel, wallShown } from "../components/MosaicPanel.tsx";
import { Pick, TileGrid, balanced, useWidth } from "../components/Tiles.tsx";
import { useApp } from "../context.tsx";
import { go } from "../routes.ts";
import { useScope } from "../scope.ts";

// Watch, in as few taps as it takes: which screens (asked only when the room
// has more than one wall), then what to put on them, then the remote for it.
// The panel isn't told which box a stream comes from, so the last step offers
// the room's remotes instead of opening one by itself.

interface Target { canvas: UiDevice; group: string; name: string }

export function Watch() {
  const { ui, state, act } = useApp();
  const scope = useScope();
  const [picked, setPicked] = useState<Target>();
  const [sent, setSent] = useState<string>();
  const width = useWidth();
  const most = width < 600 ? 2 : width < 1100 ? 4 : 5;

  // Every mosaic wall the room has, by the name the media server gives it.
  const targets: Target[] = scope.canvases.flatMap((canvas) => {
    const list = state.devices[canvas.id]?.state.groupList;
    const groups = Array.isArray(list) ? (list as { id: string; name?: string }[]) : [];
    return groups.filter((g) => wallShown(canvas, g.id)).map((g) => ({ canvas, group: g.id, name: g.name ?? g.id }));
  });
  const target = picked ?? (targets.length === 1 ? targets[0] : undefined);
  const remotes = ui.hiddenTabs.includes("remote") ? [] : scope.remotes;
  const remoteList = (
    <TileGrid cols={balanced(remotes.length, most)}>
      {remotes.map((d) => <Pick key={d.id} name={d.name} note={d.everyRoom ? "All rooms" : ui.rooms.find((r) => r.id === d.room)?.name ?? ui.profiles[d.profile]?.name} onClick={() => go("remote", d.id)} />)}
    </TileGrid>
  );

  // Nothing to put a picture on from here: the remotes are still worth reaching.
  if (!targets.length) {
    return remotes.length ? (
      <div className="flow">
        <h2>Which remote?</h2>
        {remoteList}
      </div>
    ) : <p className="empty">No screens or boxes are set up for {scope.name}.</p>;
  }

  if (sent) {
    return (
      <div className="flow">
        <h2>{sent} is on {target?.name}</h2>
        {remotes.length > 0 && <p className="lead">Open a remote to drive it.</p>}
        {remoteList}
        <div className="flow-actions">
          <button className="btn" onClick={() => setSent(undefined)}>Choose something else</button>
          <button className="btn primary" onClick={() => go("home")}>Done</button>
        </div>
      </div>
    );
  }

  if (!target) {
    const several = new Set(targets.map((t) => t.canvas.id)).size > 1;
    return (
      <div className="flow">
        <h2>Watch where?</h2>
        <TileGrid cols={balanced(targets.length, most)}>
          {targets.map((t) => <Pick key={`${t.canvas.id}|${t.group}`} name={t.name} note={several ? t.canvas.name.replace(/^mosaic:\s*/i, "") : undefined} onClick={() => setPicked(t)} />)}
        </TileGrid>
      </div>
    );
  }

  const st = state.devices[target.canvas.id]?.state ?? {};
  const all = Array.isArray(st.streams) ? (st.streams as string[]) : [];
  const streams = target.canvas.streams ? all.filter((n) => target.canvas.streams!.includes(n)) : all;
  const playlists = Array.isArray(st.playlists) ? (st.playlists as { id: string; name: string }[]) : [];
  const now = ((st[`groups.${target.group}.slots`] as { ndiName?: string; playlist?: string }[] | undefined) ?? []);
  const whole = now.length === 1 ? now[0] : undefined;
  // A source's short name is shown; the encoder's name is added only where two would read the same.
  const shorts = streams.map((n) => streamLabel(n).short);
  const send = (label: string, run: () => Promise<unknown>) => act(async () => { await run(); setSent(label); }, `${target.name}: ${label}`);

  return (
    <div className="flow">
      <h2>Watch what on {target.name}?</h2>
      <TileGrid cols={balanced(streams.length + playlists.length, most)}>
        {streams.map((n, i) => {
          const label = streamLabel(n);
          const twin = shorts.indexOf(label.short) !== shorts.lastIndexOf(label.short);
          return <Pick key={n} name={label.short} note={twin ? label.detail : undefined} active={whole?.ndiName === n} onClick={() => send(shorts[i], () => api.command(target.canvas.id, "show_stream", { group: target.group, ndiName: n }))} />;
        })}
        {playlists.map((p) => (
          <Pick key={p.id} name={p.name} note="Playlist" active={whole?.playlist === p.id} onClick={() => send(p.name, async () => { await api.command(target.canvas.id, "arrange", { group: target.group, arrangement: "full" }); await api.command(target.canvas.id, "slot_playlist", { group: target.group, slot: 1, playlist: p.id }); })} />
        ))}
      </TileGrid>
      {!streams.length && !playlists.length && <p className="empty">The media server isn't offering any sources right now.</p>}
      <div className="flow-actions">
        {targets.length > 1 && <button className="btn" onClick={() => setPicked(undefined)}>Another wall</button>}
        <button className="btn" onClick={() => go("walls", target.canvas.id)}>Split this wall</button>
      </div>
    </div>
  );
}
