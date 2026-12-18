import { api, type UiDevice, type UiProfile } from "../api.ts";
import { ActionButton } from "../components/Motion.tsx";
import { useApp } from "../context.tsx";
import { useScope } from "../scope.ts";
import { isOn } from "../template.ts";

// Turning the TVs on and off, a wall at a time: every wall set up in the admin
// with its screens, All on / All off and input, and one switch for the lot.
// What the walls show is on the Video Walls page.

type Wall = ReturnType<typeof useApp>["ui"]["groups"][number];

/** The walls the TV power page lists; its menu item only shows when there are some. */
export function tvWalls(ui: ReturnType<typeof useApp>["ui"]) {
  return ui.groups.filter((g) => g.kind === "wall");
}

export function Tvs() {
  const { act } = useApp();
  const scope = useScope();
  const walls = scope.walls;
  // A room's switch works on its own walls; the venue's is the one that also blacks out every wall PC.
  const every = (action: "on" | "off") =>
    act(async () => {
      if (!scope.room) return api.allWalls(action);
      const failed = (await Promise.allSettled(walls.map((w) => api.groupCapability(w.id, "power", action)))).flatMap((r, i) => (r.status === "rejected" ? [`${walls[i].name}: ${(r.reason as Error).message}`] : []));
      if (failed.length) throw new Error(failed.join("; "));
    }, `${scope.room ? scope.name : "All TVs"} ${action}`);
  return (
    <>
      <div className="toolbar">
        <h2>{scope.room ? `Every TV in ${scope.name}` : "Every TV"}</h2>
        <div className="power">
          <ActionButton className="btn on" onAct={() => every("on")}>All on</ActionButton>
          <ActionButton className="btn off" hold onAct={() => every("off")}>All off</ActionButton>
          {/* No "all TVs to one input" here on purpose: walls use different inputs, and each TV returns to its own when turned on. */}
        </div>
      </div>
      <div className="cards walls">
        {walls.map((w) => <WallCard key={w.id} wall={w} />)}
      </div>
      {!walls.length && <p className="empty">{scope.room ? `${scope.name} has no TV walls.` : "No walls yet. Group TVs into a wall in the admin."}</p>}
    </>
  );
}

function WallCard({ wall: w }: { wall: Wall }) {
  const { ui, state, act } = useApp();
  const members = w.devices.map((id) => ({ device: ui.devices.find((d) => d.id === id), view: state.devices[id] })).filter((m) => m.device) as { device: UiDevice; view?: (typeof state.devices)[string] }[];
  const powerState = (d: UiDevice) => ui.profiles[d.profile]?.capabilities.power?.state ?? "power";
  const onCount = members.filter((m) => isOn(m.view?.state[powerState(m.device)])).length;
  const inputs = inputChoices(members.map((m) => m.device), ui.profiles);
  const sourceState = (d: UiDevice) => (ui.profiles[d.profile]?.capabilities.source as { state?: string } | undefined)?.state;
  const lastInputs = new Set(members.map((m) => { const k = sourceState(m.device); return k ? String(m.view?.state[k] ?? "") : ""; }));
  const wallInput = lastInputs.size === 1 ? [...lastInputs][0] : undefined;
  // The wall's PC is the agent its panels are reached through.
  const agentId = members.find((m) => m.device.location !== "server")?.device.location;
  const agent = agentId ? state.agents[agentId] : undefined;

  return (
    <section className={`card wall${agent && !agent.online ? " offline" : ""}`}>
      <header>
        <h3>{w.name}</h3>
        <span className={`pill ${members.length && onCount === members.length ? "ok" : onCount ? "warn" : ""}`}>
          {onCount}/{members.length} on
        </span>
      </header>
      {agent && (
        <div className="apps">
          <span className={`pill ${agent.online ? "ok" : "bad"}`}>{agent.online ? "PC online" : "PC offline"}</span>
          {agent.online &&
            agent.apps.map((a) => (
              <span key={a.name} className="app">
                <span className={`pill ${a.running ? "ok" : a.running === false ? "bad" : ""}`} title={a.error ?? ""}>
                  {a.name}: {a.running ? "running" : a.running === false ? "stopped" : "?"}
                </span>
                <button className="small" onClick={() => act(() => api.restartApp(agentId!, a.name), `Restarting ${a.name}`)}>
                  Restart
                </button>
              </span>
            ))}
        </div>
      )}
      <h4>Screens <span className="hint">tap one to turn it on or off</span></h4>
      <div className="panels" style={w.columns ? { gridTemplateColumns: `repeat(${w.columns}, minmax(0, 1fr))` } : undefined}>
        {members.map(({ device, view }) => {
          const on = isOn(view?.state[powerState(device)]);
          const problem = view?.problem ?? (!view?.online ? view?.error ?? "offline" : undefined);
          return (
            <button
              key={device.id}
              className={`panel${on ? " on" : ""}${problem ? " unreachable" : ""}`}
              title={`${device.name}: ${on ? "on" : "off"}${problem ? ` (${problem})` : ""}`}
              onClick={() => act(() => api.capability(device.id, "power", on ? "off" : "on"), `${device.name} ${on ? "off" : "on"}`)}
            >
              {device.name}
            </button>
          );
        })}
      </div>
      <div className="power">
        <ActionButton className="btn on" onAct={() => act(() => api.groupCapability(w.id, "power", "on"), `${w.name} on`)}>All on</ActionButton>
        <ActionButton className="btn off" hold onAct={() => act(() => api.groupCapability(w.id, "power", "off"), `${w.name} off`)}>All off</ActionButton>
      </div>
      {inputs.length > 0 && (
        <div>
          <h4>Input</h4>
          <div className="tiles">
            {inputs.map((o) => (
              <button
                key={String(o.value)}
                className={`tile${wallInput === String(o.value) ? " active" : ""}`}
                title="Sent to every TV on this wall. TVs don't report their input, so this shows the last one sent."
                onClick={() => act(() => api.groupCapability(w.id, "source", "select", o.value), `${w.name}: ${o.label}`)}
              >
                {o.label}
              </button>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

/** Input choices the TVs share (from their profiles' source capability), e.g. HDMI 1-4. */
function inputChoices(devices: UiDevice[], profiles: Record<string, UiProfile>) {
  let shared: { value: string | number; label: string }[] | undefined;
  for (const d of devices) {
    const p = profiles[d.profile];
    const src = p?.capabilities.source as { select: string; param: string } | undefined;
    if (!src) continue;
    const param = p.commands[src.select]?.params[src.param];
    const opts = (param?.values ?? []).map((v) => ({ value: v, label: param?.labels?.[String(v)] ?? String(v) }));
    shared = shared ? shared.filter((o) => opts.some((x) => String(x.value) === String(o.value))) : opts;
  }
  return shared ?? [];
}
