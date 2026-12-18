import type { Control, UiDevice } from "../api.ts";
import { Controls } from "../components/Controls.tsx";
import { ZoneLevel, ZoneSource, audioDevices, isSpeaker, zonesOf, type Zone } from "../components/ZoneSound.tsx";
import { useApp } from "../context.tsx";
import { useScope } from "../scope.ts";

// Sound on its own page: every audio device (the Atlas DSP), one card per zone
// with where its sound comes from, volume and mute, then anything that covers
// the whole device, like its scenes. A zone tied to a video wall hears TV sound
// through that wall's own sound output, and chooses which TV. Drawn from the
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
  const scope = useScope();
  // Only the room's zones, when a room is picked.
  const all = zonesOf(ui, device, view?.state ?? {}).filter((z) => scope.zones.some((s) => s.device.id === z.device.id && s.id === z.id));
  // A zone the admin tied to a video wall takes its TV sound from that wall's sound output only,
  // since that output's delay is set to match the screens the zone sits by.
  const walls = ui.devices.filter((d) => d.speakers?.length);
  const wallOf = (z: Zone) => walls.find((w) => isSpeaker(w, z));
  const zones = all;
  // What covers the whole processor (its own scenes) belongs to the venue, not to one room.
  const rest: Control[] = scope.room ? [] : profile.controls.filter((c) => !(c.type === "group" && c.repeat));
  const groups = zoneGroups(zones);
  const status = view?.problem ? "problem" : view?.online ? "online" : "offline";

  return (
    <div className="audio">
      <div className="toolbar">
        <h2>{title ? device.name : scope.room ? `Sound in ${scope.name}` : "Sound"}</h2>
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
                  {/* Together only through a wall they all share. */}
                  <ZoneSource zones={g.zones} toast={g.name} wall={g.zones.every((z) => wallOf(z) === wallOf(g.zones[0])) ? wallOf(g.zones[0]) : undefined} />
                </section>
              ))}
            </div>
          )}
          <div className="cards zones">
            {zones.map((z) => (
              <section className="card zone" key={z.id}>
                <h3>{z.name}</h3>
                <ZoneSource zones={[z]} toast={z.name} wall={wallOf(z)} />
                {/* Pushed to the foot of the card, so volume and mute line up across a row of zones. */}
                <div className="zone-foot"><ZoneLevel zone={z} /></div>
              </section>
            ))}
          </div>
          {!all.length && <p className="empty">{scope.room ? `${scope.name} has no speakers of its own. Pick Whole venue to reach every zone.` : `No zones are set up for ${device.name}. Add them on the device in the admin.`}</p>}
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
