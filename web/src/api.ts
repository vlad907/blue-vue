import { useEffect, useState } from "react";

// --- Shapes served by /api/ui and pushed over /ws --------------------------

export interface Param {
  type: "number" | "integer" | "boolean" | "string" | "enum";
  label?: string;
  min?: number;
  max?: number;
  step?: number;
  values?: (string | number)[];
  labels?: Record<string, string>;
  optionsFrom?: string;
}

export interface Control {
  type: "button" | "toggle" | "slider" | "select" | "keypad" | "dpad" | "presets" | "status" | "group";
  label?: string;
  command?: string;
  params?: Record<string, unknown>;
  param?: string;
  state?: string;
  on?: string;
  off?: string;
  keys?: Record<string, string>;
  repeat?: string;
  options?: string;
  when?: string;
  unless?: string;
  controls?: Control[];
}

export interface UiProfile {
  id: string;
  name: string;
  category: string;
  capabilities: {
    power?: { on: string; off: string; state?: string };
    tuner?: { tune: string; param: string; state?: string };
    pictureFix?: { fix: string; state: string };
    touchdown?: { play: string; param: string; plain: string; stop: string; offers: string; playing: string };
    layoutPresets?: { recall: string; param: string; optionsFrom?: string };
    [k: string]: unknown;
  };
  controls: Control[];
  commands: Record<string, { label?: string; params: Record<string, Param> }>;
}

export interface UiDevice {
  id: string;
  name: string;
  profile: string;
  location: string;
  room?: string;
  everyRoom?: boolean; // a box whose remote is offered in every room
  settings: Record<string, unknown>;
  preview?: boolean; // an NDI stream of this device's picture is linked
  streams?: string[]; // mosaic canvas: the only NDI streams staff may choose from (absent: all)
  touch?: Touch; // mosaic canvas: what of it the touch panel shows
  sound?: SoundLink | SoundLink[];
  speakers?: { device: string; zone: string | number }[]; // mosaic canvas: the audio zones that are this wall's speakers // mosaic canvas: the audio device source each of its sound outputs arrives on
}

/** One sound output of a canvas (the first, when `output` is absent) and the audio device source it is wired to. */
export interface SoundLink { output?: string; device: string; source: string | number }
export const soundLinks = (d: { sound?: SoundLink | SoundLink[] }): SoundLink[] => (!d.sound ? [] : Array.isArray(d.sound) ? d.sound : [d.sound]);

/** What the admin lets staff see of a mosaic canvas: the canvas itself, each wall, and each wall's splits. */
export interface Touch {
  hidden?: boolean;
  background?: boolean; // false: the background isn't offered on this canvas
  walls?: Record<string, { hidden?: boolean; allOn?: boolean; splits?: string[] }>;
}

export interface Channel {
  number: number;
  name: string;
  callSign?: string;
  category?: string;
}

export interface Ui {
  name: string;
  hiddenTabs: string[];
  simulate: boolean;
  remote?: boolean; // opened from outside the venue, through the Bluvu cloud
  rooms: { id: string; name: string }[];
  groups: { id: string; name: string; kind: string; devices: string[]; columns?: number; mosaic?: { device: string; group: string } }[];
  scenes: { id: string; name: string; description?: string; hold?: boolean }[];
  channels: Channel[];
  agents: { id: string; name: string }[];
  devices: UiDevice[];
  profiles: Record<string, UiProfile>;
}

export interface DeviceView {
  name: string;
  online: boolean;
  state: Record<string, unknown>;
  error?: string;
  problem?: string;
}

export interface AgentView {
  name: string;
  online: boolean;
  paired: boolean;
  host?: string;
  error?: string;
  apps: { name: string; running: boolean | null; error?: string }[];
}

export interface LiveState {
  devices: Record<string, DeviceView>;
  agents: Record<string, AgentView>;
  guide: { lastUpdated?: string; error?: string };
  activeScene?: string;
  busy: boolean;
}

// --- Calls -------------------------------------------------------------------

async function request<T = unknown>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, body === undefined ? {} : {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => {
    throw new Error("Can't reach the control server. Try again in a moment.");
  });
  const data = await res.json().catch(() => ({}));
  // From outside the venue: signed out, or no longer allowed in. The reload shows the sign-in page.
  if (data.signIn) location.reload();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data as T;
}

export const api = {
  ui: () => request<Ui>("/api/ui"),
  guide: () => request<{ rows: GuideRow[]; lastUpdated?: string; error?: string }>("/api/guide"),
  command: (device: string, command: string, params: Record<string, unknown> = {}) =>
    request(`/api/v2/devices/${device}/commands/${command}`, { params }),
  capability: (device: string, cap: string, action: string, value?: unknown) =>
    request(`/api/v2/devices/${device}/capabilities/${cap}/${action}`, { value }),
  groupCapability: (group: string, cap: string, action: string, value?: unknown) =>
    request(`/api/v2/groups/${group}/capabilities/${cap}/${action}`, { value }),
  allWalls: (action: "on" | "off") => request(`/api/v2/walls/power/${action}`, {}),
  scene: (id: string) => request<{ ok: boolean; errors: string[] }>(`/api/v2/scenes/${id}`, {}),
  restartApp: (agent: string, app: string) => request(`/api/v2/agents/${agent}/apps/${encodeURIComponent(app)}/restart`, {}),
};

export interface Airing {
  start: string;
  end: string;
  title: string;
  episodeTitle?: string;
  description?: string;
  live?: boolean;
  isNew?: boolean;
}
export interface GuideRow {
  channel: number;
  name: string;
  callSign?: string;
  airings: Airing[];
}

// --- Live state ----------------------------------------------------------------

/** Server state pushed over /ws, reconnecting if the server restarts. */
export function useLiveState() {
  const [state, setState] = useState<LiveState>();
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    let ws: WebSocket;
    let timer: number;
    let stopped = false;
    const connect = () => {
      ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
      ws.onopen = () => setConnected(true);
      ws.onmessage = (e) => {
        const msg = JSON.parse(e.data);
        if (msg.type === "state") setState(msg.state);
      };
      ws.onclose = (e) => {
        setConnected(false);
        if (e.code === 4401) return location.reload(); // outside the venue: signed out, or no longer allowed in
        if (!stopped) timer = window.setTimeout(connect, 2000);
      };
    };
    connect();
    return () => {
      stopped = true;
      clearTimeout(timer);
      ws.close();
    };
  }, []);

  return { state, connected };
}
