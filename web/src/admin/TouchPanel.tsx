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
      .map(([id, w]) => [id, { ...(w.hidden ? { hidden: true } : {}), ...(w.allOn === false ? { allOn: false } : {}), ...(w.splits ? { splits: w.splits } : {}) }] as const)
      .filter(([, w]) => Object.keys(w).length),
  );
  const out: Touch = { ...(t.hidden ? { hidden: true } : {}), ...(t.background === false ? { background: false } : {}), ...(Object.keys(walls).length ? { walls } : {}) };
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
  // Every zone of every audio device, to say which are a wall's speakers. A zone belongs to one wall.
  const zones = site.devices.flatMap((d) =>
    (Array.isArray(d.settings.zones) ? (d.settings.zones as { index: number; name: string }[]) : []).map((z) => ({ device: d.id, zone: z.index, label: site.devices.filter((x) => Array.isArray(x.settings.zones)).length > 1 ? `${d.name}: ${z.name}` : z.name })));
  const isSpeaker = (c: { speakers?: { device: string; zone: string | number }[] }, z: { device: string; zone: number }) => (c.speakers ?? []).some((s) => s.device === z.device && String(s.zone) === String(z.zone));
  const setSpeaker = (deviceId: string, z: { device: string; zone: number }, on: boolean) =>
    update((s) => {
      for (const d of s.devices) {
        const kept = (d.speakers ?? []).filter((x) => !(x.device === z.device && String(x.zone) === String(z.zone)));
        if (d.id === deviceId && on) kept.push({ device: z.device, zone: z.zone });
        if (kept.length) d.speakers = kept;
        else delete d.speakers;
      }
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
            {shown && (
              <div className="row-tight">
                <Check value={c.touch?.background !== false} label="Offer a background on this canvas" onChange={(on) => change(c.id, (t) => { t.background = on ? undefined : false; })} />
                <span className="muted">A video or stream under every wall, which shows wherever a wall has nothing of its own. Untick for displays that don't use one.</span>
              </div>
            )}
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
            {zones.length > 0 && (
              <div className="source-group">
                <div className="muted">Zones that take their TV sound from this canvas</div>
                <p className="help">Tick the audio zones that should hear TV sound through this canvas's sound output, because its delay is set for the screens they sit by. On the Audio page those zones get one button per TV (the streams ticked for this canvas on Wall sources) next to Music: one tap plays that TV through this output and moves the zone to it. Zones ticked nowhere can pick any input.</p>
                <div className="source-ticks">
                  {zones.map((z) => {
                    const other = canvases.find((x) => x.id !== c.id && isSpeaker(x, z));
                    return <Check key={`${z.device}|${z.zone}`} value={isSpeaker(c, z)} label={other ? `${z.label} (now with ${other.name})` : z.label} onChange={(on) => setSpeaker(c.id, z, on)} />;
                  })}
                </div>
              </div>
            )}
            <ScreenWalls canvas={c.id} state={live?.devices[c.id]?.state ?? {}} notice={notice} />
            {rows.map((w) => {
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
                    {shown ? <Check value={!saved?.hidden} label={w.name ?? w.id} onChange={(on) => change(c.id, (t) => { wall(t, w.id).hidden = !on; })} /> : <b>{w.name ?? w.id}</b>}
                    {w.missing && <span className="muted">not reported by the media server right now</span>}
                    {w.missing && <button className="btn small" onClick={() => change(c.id, (t) => { delete t.walls?.[w.id]; })}>Forget</button>}
                  </div>
                  <div className="row-tight">
                    <Check value={saved?.allOn !== false} label="All on switches its content on" onChange={(on) => change(c.id, (t) => { wall(t, w.id).allOn = on ? undefined : false; })} />
                    <span className="muted">Untick for a wall that is switched off on purpose.</span>
                  </div>
                  {shown && !saved?.hidden && all.length > 0 && (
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

/**
 * Screens of a canvas that aren't in any wall: they show whatever lies under them, so staff can't
 * give them a stream. One press has the mosaic engine make a wall of that one screen (at once,
 * not with Save & apply); it then shows on Video Walls like any other wall.
 */
function ScreenWalls({ canvas, state, notice }: { canvas: string; state: Record<string, unknown>; notice: (text: string) => void }) {
  const outputs = Array.isArray(state.outputList) ? (state.outputList as Screen[]) : [];
  const walls = Array.isArray(state.groupList) ? (state.groupList as { id: string; name?: string; output?: string }[]) : [];
  const loose = outputs.filter((o) => !o.group && (o.source ?? "canvas") === "canvas" && o.crop && o.crop.w > 0 && o.crop.h > 0);
  // Walls made of one screen (the engine names the screen), and stand-ins from before it could.
  const made = walls.filter((w) => w.output || w.id.startsWith("bv-"));
  if (!loose.length && !made.length) return null;
  const run = (what: string, command: string, params: Record<string, unknown>) =>
    adminApi.command(canvas, command, params).then(() => notice(what), (err: Error) => notice(`${what} failed: ${err.message}`));
  return (
    <div className="source-group">
      <div className="muted">Single screens</div>
      <p className="help">A screen outside any wall shows whatever lies under it on the canvas, so staff can't choose what it plays. Giving it its own wall lets staff pick a stream for it on Video Walls. This changes the mosaic engine's layout straight away; the screen itself is left as it is.</p>
      {loose.map((o) => (
        <div className="row-tight" key={o.id}>
          <span>{o.name ?? o.id}</span>
          <button className="btn small" onClick={() => run(`${o.name ?? o.id} now has its own wall`, "screen_wall_make", { output: o.id, name: o.name ?? o.id })}>Give it its own wall</button>
          {!!o.angle && <span className="muted">tilted: keep it on one stream, a split shows turned</span>}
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
