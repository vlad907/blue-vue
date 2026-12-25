import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

// The site: everything a technician configures in the admin UI. Device types
// live in profiles; this file holds the instances and how they're arranged.

const Id = z.string().regex(/^[a-zA-Z0-9][\w-]*$/, "letters, numbers, dashes and underscores");

export const SoundLink = z.object({ output: z.string().min(1).optional(), device: z.string().min(1), source: z.union([z.string(), z.number()]) });

const DeviceSchema = z.object({
  id: Id,
  name: z.string(),
  profile: z.string(),
  // "server" or the id of a wall agent the device is reached through.
  location: z.string().default("server"),
  room: z.string().optional(),
  // A cable box or streaming box staff can drive from every room; `room` is then left out.
  everyRoom: z.boolean().optional(),
  enabled: z.boolean().default(true),
  settings: z.record(z.unknown()).default({}),
  // The NDI stream that carries this device's picture (its HDMI output into an encoder box),
  // and the mosaic engine device whose media server can see that stream. Shown beside the
  // device's remote on the touch panel.
  preview: z.object({ device: z.string(), stream: z.string().min(1) }).optional(),
  // For a mosaic engine canvas: the NDI streams staff may choose from on the touch panel
  // (full NDI names). Absent means every stream the media server sees.
  streams: z.array(z.string().min(1)).optional(),
  // For a mosaic engine canvas: what of it staff see on the touch panel. A hidden canvas
  // (or wall) still works in scenes. `splits` are the arrangement ids a wall offers
  // (absent: every one the engine reports).
  // For a mosaic engine canvas: where its sound arrives, as one source of an audio device (the
  // DSP input the media server's sound output is wired to). The Audio page then offers the
  // canvas's streams in place of that one source.
  // A canvas can have several sound outputs, each wired to its own input: one link per
  // output, named by `output`. A link without `output` (or a single link, as first saved) is
  // the canvas's first sound output.
  sound: z.union([SoundLink, z.array(SoundLink)]).optional(),
  // For a mosaic engine canvas: the audio zones that are this wall's speakers. Staff set their
  // sound with the wall on the Video Walls page, not on the Audio page.
  speakers: z.array(z.object({ device: z.string().min(1), zone: z.union([z.string(), z.number()]) })).optional(),
  touch: z
    .object({
      hidden: z.boolean().optional(),
      // false: staff aren't offered the canvas's background (a display that never uses one).
      background: z.boolean().optional(),
      // `allOn: false`: "All on" leaves this wall's content off when it's off (absent: it comes back).
      walls: z.record(z.object({ hidden: z.boolean().optional(), allOn: z.boolean().optional(), splits: z.array(z.string().min(1)).optional() })).optional(),
    })
    .optional(),
});

/** The touch panel's menu items; the admin can hide the ones a venue doesn't use. */
export const TABS = ["scenes", "watch", "walls", "tvs", "rooms", "audio", "remote", "guide"] as const;

const SceneStep = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("command"),
    device: z.string().optional(),
    group: z.string().optional(),
    command: z.string(),
    params: z.record(z.unknown()).default({}),
  }),
  z.object({ type: z.literal("delay"), ms: z.number().int().nonnegative() }),
  z.object({
    type: z.literal("waitFor"),
    device: z.string(),
    state: z.string(),
    equals: z.union([z.string(), z.number(), z.boolean()]),
    timeoutMs: z.number().int().positive().default(15_000),
  }),
]);
export type SceneStep = z.infer<typeof SceneStep>;

export const SiteSchema = z.object({
  version: z.literal(1).default(1),
  name: z.string().default("Bluvu"),
  // Menu items left off the touch panel (absent: all shown).
  hiddenTabs: z.array(z.enum(TABS)).optional(),
  rooms: z.array(z.object({ id: Id, name: z.string() })).default([]),
  devices: z.array(DeviceSchema).default([]),
  groups: z
    .array(z.object({
      id: Id,
      name: z.string(),
      kind: z.enum(["wall", "zone", "other"]).default("other"),
      devices: z.array(z.string()),
      staggerMs: z.number().int().nonnegative().default(250),
      // How many panels across, so the panel shows the wall's real shape.
      columns: z.number().int().min(1).max(16).optional(),
      // The mosaic engine wall that plays content on these panels.
      // `pc` is the wall PC (a mosaic endpoint id) whose screens go black on "All off" and come
      // back on "All on", for screens with no power control of their own. The PC stays running.
      mosaic: z.object({ device: z.string(), group: z.string().min(1), pc: z.string().min(1).optional() }).optional(),
      // The input every TV in this wall switches to when turned on, e.g. "hdmi1". A TV's own setting wins.
      powerOnInput: z.string().optional(),
    }))
    .default([]),
  scenes: z.array(z.object({ id: Id, name: z.string(), description: z.string().optional(), /** Has to be held on the panel (absent: decided by what it does, see heldScene). */ hold: z.boolean().optional(), steps: z.array(SceneStep) })).default([]),
  channels: z
    .array(z.object({
      number: z.number().int().positive(),
      name: z.string(),
      callSign: z.string().optional(),
      stationId: z.string().optional(),
      logo: z.string().optional(),
      category: z.string().optional(),
    }))
    .default([]),
  agents: z.array(z.object({ id: Id, name: z.string(), token: z.string().optional() })).default([]),
});
export type Site = z.infer<typeof SiteSchema>;

/** Cross-references the schema can't check: ids that must exist, unique ids. */
export function checkSite(site: Site): string[] {
  const errors: string[] = [];
  const unique = (what: string, ids: string[]) => {
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) errors.push(`duplicate ${what} id "${id}"`);
      seen.add(id);
    }
  };
  unique("device", site.devices.map((d) => d.id));
  unique("group", site.groups.map((g) => g.id));
  unique("scene", site.scenes.map((s) => s.id));
  unique("room", site.rooms.map((r) => r.id));

  const devices = new Set(site.devices.map((d) => d.id));
  const groups = new Set(site.groups.map((g) => g.id));
  const rooms = new Set(site.rooms.map((r) => r.id));
  const locations = new Set(["server", ...site.agents.map((a) => a.id)]);
  for (const d of site.devices) {
    if (d.room && !rooms.has(d.room)) errors.push(`device ${d.id}: unknown room "${d.room}"`);
    if (!locations.has(d.location)) errors.push(`device ${d.id}: unknown location "${d.location}"`);
    if (d.preview && !devices.has(d.preview.device)) errors.push(`device ${d.id}: unknown mosaic device "${d.preview.device}" for its preview`);
  }
  for (const g of site.groups) {
    for (const id of g.devices) if (!devices.has(id)) errors.push(`group ${g.id}: unknown device "${id}"`);
    if (g.mosaic && !devices.has(g.mosaic.device)) errors.push(`group ${g.id}: unknown mosaic device "${g.mosaic.device}"`);
  }
  for (const s of site.scenes) {
    for (const step of s.steps) {
      if (step.type === "command") {
        if (!step.device === !step.group) errors.push(`scene ${s.id}: a command step needs a device or a group`);
        if (step.device && !devices.has(step.device)) errors.push(`scene ${s.id}: unknown device "${step.device}"`);
        if (step.group && !groups.has(step.group)) errors.push(`scene ${s.id}: unknown group "${step.group}"`);
      }
      if (step.type === "waitFor" && !devices.has(step.device)) errors.push(`scene ${s.id}: unknown device "${step.device}"`);
    }
  }
  return errors;
}

const SNAPSHOTS = 50;

/** Reads and writes data/site.json, keeping timestamped snapshots for rollback. */
export class SiteStore {
  readonly file: string;
  readonly snapshotDir: string;

  constructor(readonly dataDir: string) {
    this.file = join(dataDir, "site.json");
    this.snapshotDir = join(dataDir, "snapshots");
  }

  exists() {
    return existsSync(this.file);
  }

  load(): Site {
    return SiteSchema.parse(JSON.parse(readFileSync(this.file, "utf8").replace(/^\uFEFF/, "")));
  }

  /** Validates, snapshots the previous version, and writes atomically. Returns problems instead of saving. */
  save(input: unknown): { errors: string[]; site?: Site } {
    const parsed = SiteSchema.safeParse(input);
    if (!parsed.success) return { errors: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) };
    const errors = checkSite(parsed.data);
    if (errors.length) return { errors };

    mkdirSync(this.snapshotDir, { recursive: true });
    if (this.exists()) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      writeFileSync(join(this.snapshotDir, `site-${stamp}.json`), readFileSync(this.file));
      const old = readdirSync(this.snapshotDir).filter((f) => f.startsWith("site-")).sort();
      for (const f of old.slice(0, Math.max(0, old.length - SNAPSHOTS))) unlinkSync(join(this.snapshotDir, f));
    }
    const tmp = this.file + ".tmp";
    writeFileSync(tmp, JSON.stringify(parsed.data, null, 2) + "\n");
    renameSync(tmp, this.file);
    return { errors: [], site: parsed.data };
  }

  /** Puts a snapshot back as the current site (the current one is snapshotted first). */
  restore(name: string) {
    if (!/^site-[\w-]+\.json$/.test(name)) throw Object.assign(new Error("Invalid snapshot name"), { statusCode: 400 });
    const file = join(this.snapshotDir, name);
    if (!existsSync(file)) throw Object.assign(new Error(`No snapshot "${name}"`), { statusCode: 404 });
    return this.save(JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")));
  }

  snapshots(): string[] {
    return existsSync(this.snapshotDir) ? readdirSync(this.snapshotDir).filter((f) => f.startsWith("site-")).sort().reverse() : [];
  }
}
