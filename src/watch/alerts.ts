import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Engine } from "../engine/index.ts";
import type { StateStore } from "../state.ts";
import { type Findings, findProblems } from "./problems.ts";

// Messages on somebody's phone when something breaks, and again when it works, through ntfy
// (a free push service: the phone's ntfy app subscribes to a topic, and whoever knows the
// topic's name can read it, so the name is a long random one and only the admin shows it).
//
// The topic is kept in data/alerts.json rather than in the site, because the site can be read
// without signing in and goes into backups.

const EVERY = 30_000;
const CLEAR_FOR = 2 * 60_000; // working this long before it's called fixed
const AGAIN_AFTER = 60 * 60_000; // something that comes and goes is told at most this often
const RETRY_AFTER = 2 * 60_000; // when a message couldn't be sent
const CHECK_IN_EVERY = 60_000;

const Time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a time like 02:30");
export const AlertSettingsSchema = z.object({
  enabled: z.boolean(),
  /** No messages between these times (this PC's clock); what is still broken afterwards is told then. */
  quiet: z.object({ from: Time, to: Time }).nullable().default(null),
  /** An address to visit every minute, for a service that raises the alarm when the visits stop. */
  checkIn: z.union([z.literal(""), z.string().url().startsWith("https://", "The check-in address must start with https://")]).default(""),
});
export type AlertSettings = z.infer<typeof AlertSettingsSchema>;

const FileSchema = AlertSettingsSchema.extend({
  topic: z.string().default(""),
  /** What the phone was told is broken, so a restart neither repeats it nor forgets to say it's fixed. */
  told: z.record(z.object({ text: z.string(), fixed: z.string(), at: z.number() })).default({}),
});

interface Track {
  text: string;
  fixed: string;
  since: number;
  told?: number;
  clearSince?: number;
}

export interface AlertOptions {
  server?: string;
  now?: () => number;
  send?: typeof fetch;
  find?: () => Promise<Findings>;
  log?: (text: string) => void;
}

export class AlertWatch {
  readonly server: string;
  private file: string;
  private saved: z.infer<typeof FileSchema> = { enabled: false, quiet: null, checkIn: "", topic: "", told: {} };
  private tracks = new Map<string, Track>();
  private lastTold = new Map<string, number>();
  private lastSent?: number;
  private error?: string;
  private failedAt = -Infinity;
  private checkedIn?: number;
  private checkInError?: string;
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private now: () => number;
  private fetch: typeof fetch;
  private find: () => Promise<Findings>;
  private log: (text: string) => void;

  constructor(private engine: Engine, state: StateStore, dataDir: string, opts: AlertOptions = {}) {
    this.server = (opts.server ?? process.env.BLUEVUE_NTFY_URL ?? "https://ntfy.sh").replace(/\/+$/, "");
    this.now = opts.now ?? Date.now;
    this.fetch = opts.send ?? fetch;
    this.find = opts.find ?? (() => findProblems(engine, state));
    this.log = opts.log ?? ((t) => console.log(`[alerts] ${t}`));
    this.file = join(dataDir, "alerts.json");
    try {
      if (existsSync(this.file)) this.saved = FileSchema.parse(JSON.parse(readFileSync(this.file, "utf8").replace(/^\uFEFF/, "")));
    } catch (err) {
      console.error(`[alerts] couldn't read ${this.file}, so phone alerts are off: ${err instanceof Error ? err.message : err}`);
    }
    for (const [key, t] of Object.entries(this.saved.told)) {
      this.tracks.set(key, { text: t.text, fixed: t.fixed, since: t.at, told: t.at });
      this.lastTold.set(key, t.at);
    }
  }

  start() {
    if (this.engine.simulate) return;
    const next = () => {
      this.timer = setTimeout(async () => {
        await this.round().catch((err) => this.log(String(err)));
        if (!this.stopped) next();
      }, EVERY);
    };
    next();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  status() {
    const { enabled, quiet, checkIn, topic } = this.saved;
    return {
      enabled, quiet, checkIn, topic,
      server: this.server,
      simulate: this.engine.simulate,
      broken: [...this.tracks.values()].filter((t) => t.told).map((t) => ({ text: t.text, since: t.since })),
      lastSent: this.lastSent,
      error: this.error,
      checkedIn: this.checkedIn,
      checkInError: this.checkInError,
    };
  }

  configure(next: AlertSettings, newTopic = false) {
    const topic = this.saved.topic && !newTopic ? this.saved.topic : next.enabled || newTopic ? `bluvu-${randomBytes(12).toString("hex")}` : "";
    if (!next.enabled) {
      this.tracks.clear();
      this.lastTold.clear();
      this.error = undefined;
    }
    if (next.checkIn !== this.saved.checkIn) this.checkedIn = this.checkInError = undefined;
    this.saved = { ...next, topic, told: this.saved.told };
    this.save();
  }

  async test() {
    if (!this.saved.topic) throw new Error("Turn on phone alerts first");
    await this.push("Bluvu: test message", "Phone alerts are working. You'll get a message like this when something breaks.", 3, "white_check_mark");
  }

  /** Looks once at everything, and tells the phone what changed. */
  async round() {
    await this.checkInNow();
    if (!this.saved.enabled) return;
    const { problems, unknown } = await this.find();
    if (!this.saved.enabled) return; // turned off meanwhile
    const now = this.now();
    const broken: [string, Track][] = [], fixed: [string, Track][] = [];

    const here = new Set(problems.map((p) => p.key));
    for (const p of problems) {
      const t = this.tracks.get(p.key) ?? { text: p.text, fixed: p.fixed, since: now };
      Object.assign(t, { text: p.text, fixed: p.fixed, clearSince: undefined });
      this.tracks.set(p.key, t);
      if (!t.told && now - t.since >= p.waitMs && now - (this.lastTold.get(p.key) ?? -Infinity) >= AGAIN_AFTER) broken.push([p.key, t]);
    }
    for (const [key, t] of this.tracks) {
      if (here.has(key)) continue;
      if (!t.told) this.tracks.delete(key);
      else if (unknown.some((u) => key.startsWith(u))) t.clearSince = undefined;
      else if (now - (t.clearSince ??= now) >= CLEAR_FOR) fixed.push([key, t]);
    }

    if (this.isQuiet() || now - this.failedAt < RETRY_AFTER) return;
    try {
      if (broken.length) {
        await this.push(broken.length === 1 ? "Bluvu: something broke" : `Bluvu: ${broken.length} things broke`, lines(broken), 4, "warning");
        for (const [key, t] of broken) {
          t.told = now;
          this.lastTold.set(key, now);
        }
        this.save();
      }
      if (fixed.length) {
        await this.push("Bluvu: working again", lines(fixed, true), 3, "white_check_mark");
        for (const [key] of fixed) this.tracks.delete(key);
        this.save();
      }
    } catch (err) {
      this.failedAt = now;
      this.log(`couldn't send: ${err instanceof Error ? err.message : err}`);
    }
  }

  private isQuiet() {
    const q = this.saved.quiet;
    if (!q) return false;
    const d = new Date(this.now());
    const t = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    return q.from <= q.to ? t >= q.from && t < q.to : t >= q.from || t < q.to;
  }

  private async push(title: string, message: string, priority: number, tag: string) {
    try {
      const res = await this.fetch(this.server, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ topic: this.saved.topic, title, message, priority, tags: [tag] }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(res.status === 429 ? "the push service says too many messages were sent" : `the push service answered ${res.status}`);
      this.lastSent = this.now();
      this.error = undefined;
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      this.error = why === "fetch failed" || /timeout/i.test(why) ? "the push service can't be reached. Is this PC on the internet?" : why;
      throw new Error(this.error);
    }
  }

  private async checkInNow() {
    const url = this.saved.checkIn;
    const now = this.now();
    if (!url || now - (this.checkedIn ?? -Infinity) < CHECK_IN_EVERY) return;
    try {
      const res = await this.fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`it answered ${res.status}`);
      this.checkedIn = now;
      this.checkInError = undefined;
    } catch (err) {
      this.checkInError = err instanceof Error ? err.message : String(err);
    }
  }

  private save() {
    this.saved.told = Object.fromEntries([...this.tracks].flatMap(([key, t]) => (t.told ? [[key, { text: t.text, fixed: t.fixed, at: t.told }]] : [])));
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.saved, null, 2) + "\n", { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }
}

/** One line each; a long list is cut, since a phone shows only so much. */
function lines(list: [string, Track][], fixed = false) {
  const text = list.slice(0, 8).map(([, t]) => (fixed ? t.fixed : t.text));
  if (list.length > 8) text.push(`and ${list.length - 8} more`);
  return text.join("\n");
}
