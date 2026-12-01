import { soundLinks, type Touch } from "../api.ts";
import { TABS } from "../tabs.ts";
import { adminApi } from "./adminApi.ts";
import { useDraft } from "./draft.tsx";
import { Check, Field, Pick } from "./forms.tsx";
import { useLive } from "./live.tsx";

// What staff see on the touch panel: which menu items, which mosaic canvases
// and walls, and which splits each wall offers. Hiding something only takes it
// off the panel; scenes can still use it.

interface LiveWall { id: string; name?: string; arrangements?: { id: string; name: string; slots: number }[] }

/** Drops settings that say nothing, so the saved site only holds real choices. */
function tidy(t: Touch): Touch | undefined {
  const walls = Object.fromEntries(
    Object.entries(t.walls ?? {})
      .map(([id, w]) => [id, { ...(w.hidden ? { hidden: true } : {}), ...(w.splits ? { splits: w.splits } : {}) }] as const)
      .filter(([, w]) => Object.keys(w).length),
  );
  const out: Touch = { ...(t.hidden ? { hidden: true } : {}), ...(Object.keys(walls).length ? { walls } : {}) };
  return Object.keys(out).length ? out : undefined;
}

export function TouchPanel() {
  const { site, update, dirty, notice } = useDraft();
  const live = useLive();
  const hiddenTabs = new Set(site.hiddenTabs ?? []);
  const canvases = site.devices.filter((d) => d.profile === "mosaic-engine");

  const showTab = (id: string, on: boolean) =>
    update((s) => {
      const next = new Set(s.hiddenTabs ?? []);
      if (on) next.delete(id);
      else next.add(id);
      if (next.size) s.hiddenTabs = TABS.map((t) => t.id).filter((t) => next.has(t));
      else delete s.hiddenTabs;
      return s;
    });
  const change = (deviceId: string, fn: (t: Touch) => void) =>
    update((s) => {
      const d = s.devices.find((x) => x.id === deviceId);
      if (!d) return s;
      const t: Touch = structuredClone(d.touch ?? {});
      fn(t);
      const next = tidy(t);
      if (next) d.touch = next;
      else delete d.touch;
      return s;
    });
  // Every source of every audio device, to say where a canvas's sound arrives.
  const inputs = site.devices.flatMap((d) =>
    (Array.isArray(d.settings.sources) ? (d.settings.sources as { index: number; name: string }[]) : []).map((s) => ({ value: `${d.id}|${s.index}`, label: `${d.name}: ${s.name}` })));
  const setSound = (deviceId: string, outputs: string[], output: string, v: string) =>
    update((s) => {
      const d = s.devices.find((x) => x.id === deviceId);
      if (!d) return s;
      // A link saved without an output is the first output's.
      const links = soundLinks(d).map((l) => ({ ...l, output: l.output ?? outputs[0] ?? output })).filter((l) => l.output !== output);
      const cut = v.lastIndexOf("|");
      if (cut >= 0) links.push({ output, device: v.slice(0, cut), source: Number.isNaN(Number(v.slice(cut + 1))) ? v.slice(cut + 1) : Number(v.slice(cut + 1)) });
      if (links.length) d.sound = links;
      else delete d.sound;
      return s;
    });
  const wall = (t: Touch, id: string) => ((t.walls ??= {})[id] ??= {});

  return (
    <div>
      <h2>Touch panel</h2>
      <p className="help">
        Choose what staff see on the touch panel. Anything hidden here still works in scenes; it just isn't offered on the panel.
        {dirty && <b> Press Save &amp; apply to put changes on the touch panel.</b>}
      </p>

      <section className="card">
        <h3>Menu</h3>
        <p className="help">Untick the parts this venue doesn't use.</p>
        <div className="source-ticks">
          {TABS.map((t) => (
            <Check key={t.id} value={!hiddenTabs.has(t.id)} label={t.label} onChange={(on) => (on || hiddenTabs.size < TABS.length - 1) && showTab(t.id, on)} />
          ))}
        </div>
        {hiddenTabs.size === TABS.length - 1 && <p className="help">At least one menu item stays on.</p>}
      </section>

      {!canvases.length && <p className="empty">No mosaic engine yet. Add it on Devices (+ Add mosaic engine) to choose its canvases, walls and splits here.</p>}
      {canvases.map((c) => {
        const list = live?.devices[c.id]?.state.groupList;
        const reported: LiveWall[] = Array.isArray(list) ? (list as LiveWall[]) : [];
        // Walls with saved choices stay listed while the engine isn't reporting them.
        const rows: (LiveWall & { missing?: boolean })[] = [
          ...reported,
          ...Object.keys(c.touch?.walls ?? {}).filter((id) => !reported.some((w) => w.id === id)).map((id) => ({ id, missing: true })),
        ];
        const shown = !c.touch?.hidden;
        return (
          <section className="card" key={c.id}>
            <div className="row-between">
              <h3>{c.name}</h3>
              <span className="muted">{shown ? `${rows.filter((w) => !c.touch?.walls?.[w.id]?.hidden).length} of ${rows.length} wall${rows.length === 1 ? "" : "s"} shown` : "Hidden"}</span>
            </div>
            <div className="row-tight">
              <Check value={shown} label="Show this canvas on the touch panel" onChange={(on) => change(c.id, (t) => { t.hidden = !on; })} />
            </div>
            {inputs.length > 0 && (() => {
              const reported = live?.devices[c.id]?.state.audioOutputs;
              const outs: { id: string; name?: string }[] = Array.isArray(reported) ? (reported as { id: string; name?: string }[]) : [];
              const saved = soundLinks(c).map((l) => ({ ...l, output: l.output ?? outs[0]?.id }));
              // Outputs with a saved link stay listed while the media server isn't reporting them.
              const listed = [...outs, ...saved.filter((l) => l.output && !outs.some((o) => o.id === l.output)).map((l) => ({ id: l.output!, name: `${l.output} (not reported right now)` }))];
              if (!listed.length) return <p className="muted">No sound outputs reported for this canvas. Add them in the mosaic editor (Settings → Audio).</p>;
              return listed.map((o) => {
                const link = saved.find((l) => l.output === o.id);
                return (
                  <Field key={o.id} label={`Sound output “${o.name ?? o.id}” arrives at`} help="The audio input this sound output is wired to. On the Audio page each zone can then choose one of this canvas's streams to listen to, in place of that one input.">
                    <Pick value={link ? `${link.device}|${link.source}` : undefined} empty="Not connected" options={inputs} onChange={(v) => setSound(c.id, outs.map((x) => x.id), o.id, v)} />
                  </Field>
                );
              });
            })()}
            <ScreenWalls canvas={c.id} state={live?.devices[c.id]?.state ?? {}} notice={notice} />
            {shown && rows.map((w) => {
              const saved = c.touch?.walls?.[w.id];
              const all = (w.arrangements ?? []).map((a) => a.id);
              const ticked = new Set(saved?.splits ?? all);
              const toggle = (id: string, on: boolean) =>
                change(c.id, (t) => {
                  const next = new Set(ticked);
                  if (on) next.add(id);
                  else next.delete(id);
                  if (!next.size) return; // a wall always keeps one split
                  // Everything ticked means "all, including new ones": nothing to store.
                  wall(t, w.id).splits = all.every((a) => next.has(a)) ? undefined : [...new Set([...all, ...(saved?.splits ?? [])])].filter((a) => next.has(a));
                });
              return (
                <div className="source-group" key={w.id}>
                  <div className="row-tight">
                    <Check value={!saved?.hidden} label={w.name ?? w.id} onChange={(on) => change(c.id, (t) => { wall(t, w.id).hidden = !on; })} />
                    {w.missing && <span className="muted">not reported by the media server right now</span>}
                    {w.missing && <button className="btn small" onClick={() => change(c.id, (t) => { delete t.walls?.[w.id]; })}>Forget</button>}
                  </div>
                  {!saved?.hidden && all.length > 0 && (
                    <>
                      <div className="muted">Splits staff can choose</div>
                      <div className="source-ticks">
                        {w.arrangements!.map((a) => (
                          <Check key={a.id} value={ticked.has(a.id)} label={`${a.name} (${a.slots} piece${a.slots === 1 ? "" : "s"})`} onChange={(on) => toggle(a.id, on)} />
                        ))}
                      </div>
                      {ticked.size === 1 && <p className="help">With one split ticked, staff don't get a split choice on this wall.</p>}
                    </>
                  )}
                </div>
              );
            })}
            {shown && !rows.length && <p className="muted">The media server isn't reporting any walls for this canvas right now.</p>}
          </section>
        );
      })}
    </div>
  );
}

interface Screen { id: string; name?: string; group?: string; source?: string; angle?: number; crop?: { x: number; y: number; w: number; h: number } }

/** The id of the wall Blue Vue lays over a screen; the prefix marks the ones it made. */
const wallFor = (screen: string) => `bv-${screen}`;

/**
 * Screens of a canvas that aren't in any wall: they show whatever lies under them, so staff can't
 * give them a stream. One press lays a wall of its own over a screen (in the mosaic engine, at
 * once, not with Save & apply); it then shows on Video Walls like any other wall.
 */
function ScreenWalls({ canvas, state, notice }: { canvas: string; state: Record<string, unknown>; notice: (text: string) => void }) {
  const outputs = Array.isArray(state.outputList) ? (state.outputList as Screen[]) : [];
  const walls = Array.isArray(state.groupList) ? (state.groupList as { id: string; name?: string }[]) : [];
  const loose = outputs.filter((o) => !o.group && (o.source ?? "canvas") === "canvas" && o.crop && o.crop.w > 0 && o.crop.h > 0);
  const made = walls.filter((w) => w.id.startsWith("bv-"));
  const candidates = loose.filter((o) => !walls.some((w) => w.id === wallFor(o.id)));
  if (!candidates.length && !made.length) return null;
  const run = (what: string, command: string, params: Record<string, unknown>) =>
    adminApi.command(canvas, command, params).then(() => notice(what), (err: Error) => notice(`${what} failed: ${err.message}`));
  return (
    <div className="source-group">
      <div className="muted">Screens outside a wall</div>
      <p className="help">These show whatever lies under them on the canvas, so staff can't choose what they play. Giving one its own wall lets staff pick a stream for it on Video Walls. This changes the mosaic engine's layout straight away. The stream is drawn at the size of the screen's patch of the canvas, so it can look softer than on the main wall.</p>
      {candidates.map((o) => (
        <div className="row-tight" key={o.id}>
          <span>{o.name ?? o.id}</span>
          {o.angle
            ? <span className="muted">tilted: a wall can't follow its angle</span>
            : <button className="btn small" onClick={() => run(`${o.name ?? o.id} now has its own wall`, "screen_wall_make", { id: wallFor(o.id), name: o.name ?? o.id, x: o.crop!.x, y: o.crop!.y, width: o.crop!.w, height: o.crop!.h })}>Give it its own wall</button>}
        </div>
      ))}
      {made.map((w) => (
        <div className="row-tight" key={w.id}>
          <span>{w.name ?? w.id}</span>
          <span className="muted">has its own wall</span>
          <button className="btn small" onClick={() => run(`${w.name ?? w.id} follows the canvas again`, "screen_wall_remove", { group: w.id })}>Undo</button>
        </div>
      ))}
    </div>
  );
}
