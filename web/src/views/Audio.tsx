import type { Control, UiDevice } from "../api.ts";
import { Controls } from "../components/Controls.tsx";
import { ZoneLevel, ZoneSource, audioDevices, isSpeaker, zonesOf, type Zone } from "../components/ZoneSound.tsx";
import { useApp } from "../context.tsx";

// Sound on its own page: every audio device (the Atlas DSP), one card per zone
// with where its sound comes from, volume and mute, then anything that covers
// the whole device, like its scenes. A zone that is the speakers of a video
// wall isn't here: it is with its wall on the Video Walls page. Drawn from the
// device type's controls, so another audio processor gets the same page.

export { audioDevices };

export function Audio() {
  const { ui } = useApp();
  const devices = audioDevices(ui);
  return (
    <>
      {devices.map((d) => <AudioDevice key={d.id} device={d} title={devices.length > 1} />)}
      {!devices.length && <p className="empty">No audio devices yet. Add one in the admin.</p>}
    </>
  );
}

function AudioDevice({ device, title }: { device: UiDevice; title: boolean }) {
  const { ui, state } = useApp();
  const profile = ui.profiles[device.profile];
  const view = state.devices[device.id];
  const all = zonesOf(ui, device, view?.state ?? {});
  // Zones that are a wall's speakers are with that wall (unless the admin hid the wall's canvas or the Video Walls page).
  const walls = ui.hiddenTabs.includes("walls") ? [] : ui.devices.filter((d) => d.speakers?.length && !d.touch?.hidden);
  const wallOf = (z: Zone) => walls.find((w) => isSpeaker(w, z));
  const zones = all.filter((z) => !wallOf(z));
  const away = all.length - zones.length;
  const rest: Control[] = profile.controls.filter((c) => !(c.type === "group" && c.repeat));
  const groups = zoneGroups(zones);
  const status = view?.problem ? "problem" : view?.online ? "online" : "offline";

  return (
    <div className="audio">
      <div className="toolbar">
        <h2>{title ? device.name : "Audio"}</h2>
        <span className={`pill ${status === "online" ? "ok" : status === "offline" ? "warn" : "bad"}`}>{status === "problem" ? "Needs setup" : status === "online" ? "Online" : "Offline"}</span>
      </div>
      {view?.problem && <p className="err">{view.problem}</p>}
      {!view?.problem && view?.error && !view.online && <p className="err">{view.error}</p>}
      {!view?.problem && (
        <>
          {groups.length > 0 && (
            <div className="cards zones">
              {groups.map((g) => (
                <section className="card zone group" key={g.name}>
                  <h3>{g.name}</h3>
                  <p className="muted">{g.zones.map((z) => z.name).join(", ")}</p>
                  <ZoneSource zones={g.zones} toast={g.name} />
                </section>
              ))}
            </div>
          )}
          <div className="cards zones">
            {zones.map((z) => (
              <section className="card zone" key={z.id}>
                <h3>{z.name}</h3>
                <ZoneSource zones={[z]} toast={z.name} />
                <ZoneLevel zone={z} />
              </section>
            ))}
          </div>
          {!all.length && <p className="empty">No zones are set up for {device.name}. Add them on the device in the admin.</p>}
          {away > 0 && <p className="help">{away === 1 ? "One more zone is" : `${away} more zones are`} with {away === 1 ? "its" : "their"} video wall: <a href="#walls">Video Walls</a>.</p>}
          {rest.length > 0 && <Controls device={device} profile={profile} controls={rest} />}
        </>
      )}
    </div>
  );
}

/**
 * Zones the admin gave the same group name, for device types whose zones have a source choice.
 * A group of one is left out: its own card already does the job.
 */
function zoneGroups(zones: Zone[]) {
  const groups = new Map<string, { name: string; zones: Zone[] }>();
  for (const z of zones) {
    const name = String((z.item as { group?: unknown } | null)?.group ?? "").trim();
    if (!name || !z.select) continue;
    const key = name.toLowerCase();
    if (!groups.has(key)) groups.set(key, { name, zones: [] });
    groups.get(key)!.zones.push(z);
  }
  return [...groups.values()].filter((g) => g.zones.length > 1);
}
