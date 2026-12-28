import { TABS } from "./tabs.ts";

// The panel's screens. Home is where every visit starts; the rest are reached
// from its tiles and each has a way back. The address keeps the screen
// ("#walls/centre"), so a reload or a bookmark returns to it. The old tab names
// still work: "#audio" and "#rooms" were tabs before the home screen existed.

const icon = (id: string) => TABS.find((t) => t.id === id)?.icon ?? "";

export const PAGES = {
  home: { title: "Home", icon: "M4 11l8-6.5 8 6.5v8.500H4zM10 19.500v-5h4v5" },
  watch: { title: "Watch", icon: icon("watch") },
  listen: { title: "Listen", icon: icon("audio") },
  scenes: { title: "Scenes", icon: icon("scenes") },
  walls: { title: "Video walls", icon: icon("walls") },
  animations: { title: "Animations", icon: "M12 3c3 3.500 6 6.700 6 10.500a6 6 0 0 1-12 0C6 9.700 9 6.500 12 3zM9.500 14.500a2.500 2.500 0 0 0 2.500 2.500" },
  tvs: { title: "TV power", icon: "M12 3v8M6.300 6.800a8 8 0 1 0 11.400 0" },
  guide: { title: "TV guide", icon: icon("guide") },
  devices: { title: "Devices", icon: icon("rooms") },
  remote: { title: "Remote", icon: icon("remote") },
} as const;

export type PageId = keyof typeof PAGES;

const ALIAS: Record<string, PageId> = { audio: "listen", rooms: "devices" };

/** Which screen the address names, and anything after it ("walls/centre" → walls, "centre"). */
export function readRoute(): { page: PageId; rest: string } {
  const [head = "", ...rest] = location.hash.slice(1).split("/");
  const page = (ALIAS[head] ?? (head in PAGES ? head : "home")) as PageId;
  return { page, rest: decodeURIComponent(rest.join("/")) };
}

export const go = (page: PageId, rest = "") => {
  location.hash = rest ? `${page}/${encodeURIComponent(rest)}` : page;
};

/** The admin's menu ticks (Touch panel page) were made for tabs; each now hides the matching screen. */
export const HIDDEN_BY: Partial<Record<PageId, string>> = { scenes: "scenes", walls: "walls", animations: "walls", tvs: "tvs", devices: "rooms", listen: "audio", remote: "remote", watch: "watch", guide: "guide" };

export const ICONS = {
  chevron: "M6 9l6 6 6-6",
  back: "M15 5l-7 7 7 7",
  power: "M12 3v8M6.300 6.800a8 8 0 1 0 11.400 0",
  minus: "M5 12h14",
  plus: "M5 12h14M12 5v14",
  speaker: "M4 9.500h3.500L12 5.500v13L7.500 14.500H4zM15.500 9a4 4 0 0 1 0 6",
  muted: "M4 9.500h3.500L12 5.500v13L7.500 14.500H4zM16 9.500l5 5M21 9.500l-5 5",
  screen: "M3 5h18v12H3zM8 21h8",
  check: "M5 12.500l4.500 4.500L19 7.500",
};
