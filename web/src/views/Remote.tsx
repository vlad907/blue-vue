import { useEffect, useRef, useState } from "react";
import type { UiDevice } from "../api.ts";
import { Controls } from "../components/Controls.tsx";
import { useApp } from "../context.tsx";
import { go, readRoute } from "../routes.ts";
import { useScope } from "../scope.ts";

// A remote for one device at a time: its controls, and beside them a live
// picture of what it's showing (the NDI stream linked to it in the admin).

const LAST = "bluevue.remote";

export function Remote() {
  const { ui, state } = useApp();
  const scope = useScope();
  // The boxes staff drive by remote: cable boxes (tuners) and streaming boxes such as Apple TV (players). TVs aren't here.
  const every = ui.devices.filter((d) => ["tuner", "player"].includes(ui.profiles[d.profile]?.category ?? ""));
  // "#remote/box1" opens that box's remote, wherever it is; otherwise the room's own, last used first.
  const asked = every.find((d) => d.id === readRoute().rest);
  // A room with no box of its own can reach them all.
  const devices = scope.remotes.some((d) => !d.everyRoom) ? scope.remotes : every;
  const [chosen, setChosen] = useState(() => {
    try {
      return localStorage.getItem(LAST) ?? "";
    } catch {
      return "";
    }
  });
  const [pad, setPad] = useState(false);
  const device = asked ?? devices.find((d) => d.id === chosen) ?? devices[0];
  const pick = (id: string) => {
    setChosen(id);
    setPad(false);
    try {
      localStorage.setItem(LAST, id);
    } catch {
      // Private windows can refuse storage; the choice then lasts until the page reloads.
    }
    go("remote", id);
  };

  if (!device) return <p className="empty">No Apple TVs or cable boxes yet. Add them in the admin.</p>;
  const profile = ui.profiles[device.profile];
  const view = state.devices[device.id];
  const roomName = (d: UiDevice) => d.everyRoom ? "All rooms" : ui.rooms.find((r) => r.id === d.room)?.name;
  const list = asked && !devices.includes(asked) ? [asked, ...devices] : devices;
  // The number pad is one tap away, so the arrows and the keys around them get the screen.
  const numbers = (profile?.controls ?? []).filter((c) => c.type === "keypad");
  const keys = (profile?.controls ?? []).filter((c) => c.type !== "keypad");

  return (
    <div className="remote-full">
      <header className="remote-head">
        <div className="remote-title">
          <h2>{device.name}</h2>
          <span className="muted">{[profile?.name, roomName(device)].filter(Boolean).join(" · ")}</span>
          <span className={`pill ${view?.online ? "ok" : "warn"}`}>{view?.problem ?? (view?.online ? "online" : "offline")}</span>
        </div>
        {list.length > 1 && (
          <div className="seg remote-pick">
            {list.map((d) => (
              <button key={d.id} className={d.id === device.id ? "active" : ""} onClick={() => pick(d.id)}>
                {d.name}
              </button>
            ))}
          </div>
        )}
      </header>
      {!view?.online && view?.error && <p className="err">{view.error}</p>}
      <div className={`remote${device.preview ? "" : " no-picture"}`}>
        {/* The picture of what the box shows, when one is linked. Without one the remote takes the middle. */}
        {device.preview && (
          <div className="remote-screen">
            <Preview key={device.id} url={`/api/v2/devices/${device.id}/preview.jpg`} />
          </div>
        )}
        <div className="remote-keys">
          {numbers.length > 0 && (
            <div className="seg remote-mode">
              <button className={pad ? "" : "active"} onClick={() => setPad(false)}>Remote</button>
              <button className={pad ? "active" : ""} onClick={() => setPad(true)}>Numbers</button>
            </div>
          )}
          {profile && !view?.problem && <Controls device={device} profile={profile} controls={pad ? numbers : keys} />}
        </div>
      </div>
    </div>
  );
}

/**
 * Asks for a new picture a few times a second (or every `everyMs`) while the
 * tab is in front. `quiet` shows the picture or nothing: no notes over it.
 */
export function Preview({ url, everyMs = 250, quiet = false }: { url: string; everyMs?: number; quiet?: boolean }) {
  const [src, setSrc] = useState<string>();
  const [note, setNote] = useState("Waiting for the picture…");
  const last = useRef<string>();
  useEffect(() => {
    let stop = false;
    let timer: number;
    const tick = async () => {
      let wait = everyMs;
      // A tab in the background keeps the picture it has, but still gets its first one.
      if (!document.hidden || !last.current) {
        try {
          const res = await fetch(`${url}${url.includes("?") ? "&" : "?"}t=${Date.now()}`, { cache: "no-store" });
          if (stop) return;
          if (res.status === 200) {
            const url = URL.createObjectURL(await res.blob());
            if (stop) return URL.revokeObjectURL(url);
            if (last.current) URL.revokeObjectURL(last.current);
            last.current = url;
            setSrc(url);
            setNote(res.headers.get("x-signal") === "lost" ? "No signal from the stream" : "");
          } else if (res.status === 202) {
            setNote((n) => n || "Waiting for the picture…");
            wait = Math.max(600, everyMs);
          } else {
            setNote(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `Preview unavailable (${res.status})`);
            wait = 3000;
          }
        } catch {
          setNote("Can't reach the control server");
          wait = 3000;
        }
      }
      if (!stop) timer = window.setTimeout(tick, wait);
    };
    void tick();
    return () => {
      stop = true;
      clearTimeout(timer);
      if (last.current) URL.revokeObjectURL(last.current);
    };
  }, [url, everyMs]);
  return (
    <div className="preview">
      {src && <img src={src} alt="What this device is showing" />}
      {note && !quiet && <span className="preview-note">{note}</span>}
    </div>
  );
}
