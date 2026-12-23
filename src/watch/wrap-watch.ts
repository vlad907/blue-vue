import type { DeviceRuntime } from "../engine/device-runtime.ts";
import type { Engine } from "../engine/index.ts";
import { type EnginePicture, enginePicture } from "./engine-picture.ts";
import { type Gray, type Signs, change, decodeGray, signs } from "./wrap.ts";

// Watches the picture of every encoder box that can be told to fix a wrapped
// picture (capability `pictureFix`), and either says so or also fixes it,
// by the box's own setting. The pictures come from the media server, which is
// receiving these streams anyway.

const NEED = 8; // different pictures before deciding anything
const KEEP = 12; // the latest pictures a decision is made from
const NEW_PICTURE = 4; // change along the first and last lines that makes a picture a different one
const WRAPPED = 0.5; // of the likeness neighbouring lines have; a wrapped picture is near 1, a normal one near 0
const NORMAL = 0.25;
const FRESH = 12; // looks within which a wrapped picture has to keep showing signs...
const FRESH_SIGNS = 3; // ...this many times. A picture that is still wrapped does so nearly every time
const CHECKING = 18; // looks (3 minutes) after a fix before saying that no wrap was seen

export type Verdict = "unknown" | "normal" | "wrapped";

/**
 * Adds up the signs of the latest pictures into a verdict that a passing picture can't change.
 *
 * Calling a picture wrapped takes pictures whose first and last line both changed: a fixed frame
 * around the picture can be alike on top and bottom without any wrap. Calling it normal takes only
 * one of them to change, because lines that aren't alike are proof enough. So a channel with a
 * fixed headline bar at the bottom is still found normal, also after a wrap was cleared.
 *
 * A dark show can have plain lines at both ends that say nothing for a long time. "Wrapped" doesn't
 * outlive its signs: without new ones it goes back to unknown, so a box fixed by hand isn't
 * called wrapped (or fixed again) because nothing disproves it.
 */
export class WrapJudge {
  verdict: Verdict = "unknown";
  private strict = new Evidence((first, last) => Math.min(first, last));
  private loose = new Evidence((first, last) => Math.max(first, last));
  /** For the latest looks, whether each gave a new sign. */
  private recent: boolean[] = [];

  /** For trying the check out: 0 as lines far apart, 1 as neighbours, over the latest pictures. */
  get score() { return this.loose.score; }
  get counted() { return this.loose.counted; }

  add(picture: Gray): Verdict {
    const s = signs(picture);
    const before = this.strict.counted;
    if (s) {
      this.strict.add(picture, s);
      this.loose.add(picture, s);
    }
    this.recent = [...this.recent, this.strict.counted > before].slice(-FRESH);
    if (this.verdict === "wrapped" && this.recent.filter(Boolean).length < FRESH_SIGNS) this.reset();
    if (!s) return this.verdict;
    if (this.loose.enough && this.loose.score <= NORMAL) this.verdict = "normal";
    else if (this.strict.enough && this.strict.score >= WRAPPED && this.loose.score >= WRAPPED && this.strict.hasSeam()) this.verdict = "wrapped";
    return this.verdict;
  }

  /** Forgets what was seen, e.g. after the box restarted its picture. */
  reset() {
    this.verdict = "unknown";
    this.recent = [];
    this.strict.clear();
    this.loose.clear();
  }
}

/** The signs of the latest pictures that differ from each other. */
class Evidence {
  counted = 0;
  private last?: Gray;
  private seen: Signs[] = [];

  constructor(private changed: (first: number, last: number) => number) {}

  add(picture: Gray, s: Signs) {
    if (this.last && this.changed(...change(this.last, picture)) < NEW_PICTURE) return;
    if (this.last?.height !== picture.height) this.seen = [];
    this.last = picture;
    this.seen = [...this.seen, s].slice(-KEEP);
    this.counted++;
  }

  get enough() { return this.seen.length >= NEED; }

  /** How alike the first and last lines are: 0 as lines far apart, 1 as neighbours. */
  get score() {
    const sum = (of: (s: Signs) => number) => this.seen.reduce((t, x) => t + of(x), 0);
    const far = sum((x) => x.far);
    return (sum((x) => x.ends) - far) / (sum((x) => x.near) - far);
  }

  /** Somewhere inside a wrapped picture, two neighbouring lines never match. */
  hasSeam() {
    const lines = this.seen[0].steps.length;
    for (let y = 0; y < lines; y++) if (this.seen.reduce((t, s) => t + s.steps[y], 0) / this.seen.length < 0.25) return true;
    return false;
  }

  clear() {
    this.last = undefined;
    this.seen = [];
    this.counted = 0;
  }
}

interface Box {
  judge: WrapJudge;
  /** Fixes sent for this wrap, and when each fix was sent. */
  tries: number;
  fixes: number[];
  /** When the fix last ran, by Bluvu or by someone's press. */
  fixRan?: number;
  /** Looks since that fix, until something is known. */
  checking?: number;
}

const TRIES_PER_WRAP = 2;
const FIXES_PER_DAY = 6;
const DAY = 24 * 60 * 60_000;

export class WrapWatch {
  private boxes = new Map<string, Box>();
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    private engine: Engine,
    private everyMs = 10_000,
    private picture: (mosaicId: string, stream: string) => Promise<EnginePicture> = (id, stream) => enginePicture(engine.site(), id, stream),
    private log: (text: string) => void = (t) => console.log(`[picture watch] ${t}`),
  ) {}

  start() {
    if (this.engine.simulate) return;
    const next = () => {
      this.timer = setTimeout(async () => {
        await this.round().catch((err) => this.log(String(err)));
        if (!this.stopped) next();
      }, this.everyMs);
    };
    next();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  /** Looks once at every watched box. */
  async round() {
    const watched = new Set<string>();
    for (const device of this.engine.site().devices) {
      if (this.stopped) return;
      const rt = this.engine.devices.find(device.id);
      if (!device.preview || !rt?.profile.capabilities.pictureFix || rt.device.settings.watchPicture === "off") continue;
      watched.add(device.id);
      await this.check(rt, device.preview);
    }
    for (const id of this.boxes.keys()) if (!watched.has(id)) this.boxes.delete(id);
  }

  private async check(rt: DeviceRuntime, from: { device: string; stream: string }) {
    let box = this.boxes.get(rt.device.id);
    if (!box) this.boxes.set(rt.device.id, (box = { judge: new WrapJudge(), tries: 0, fixes: [] }));
    const { fix, state } = rt.profile.capabilities.pictureFix!;
    const ran = rt.ranAt.get(fix);
    if (ran !== box.fixRan) {
      box.fixRan = ran;
      box.judge.reset();
      box.checking = 0;
      rt.report({ [state]: "Fix sent, checking" });
    }
    let gray: Gray;
    try {
      let got = await this.picture(from.device, from.stream);
      // A stream that isn't on a wall is only received once it's asked for.
      for (let i = 0; i < 3 && "waiting" in got; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        got = await this.picture(from.device, from.stream);
      }
      if ("waiting" in got) return;
      if (got.signal !== "ok") {
        // The box may come back with another picture: what was seen before says nothing about it.
        if (box.judge.verdict !== "unknown") rt.report({ [state]: "" });
        return box.judge.reset();
      }
      gray = decodeGray(got.jpeg);
    } catch {
      return; // the media server is restarting, or the picture was cut off: look again next time
    }
    const before = box.judge.verdict;
    const verdict = box.judge.add(gray);
    if (verdict === "normal") box.tries = 0;
    if (verdict !== before) this.log(`${rt.device.name}: picture ${verdict}`);
    if (verdict !== "unknown") box.checking = undefined;
    else {
      if (before === "wrapped") rt.report({ [state]: "" });
      if (box.checking !== undefined && ++box.checking === CHECKING) rt.report({ [state]: "Fix sent, no wrap seen" });
      return;
    }
    if (verdict === "normal") return rt.report({ [state]: "Normal" });
    if (rt.device.settings.watchPicture !== "fix") return rt.report({ [state]: "Wrapped" });

    box.fixes = box.fixes.filter((t) => Date.now() - t < DAY);
    if (box.tries >= TRIES_PER_WRAP || box.fixes.length >= FIXES_PER_DAY) return rt.report({ [state]: "Wrapped (fixing it didn't help)" });
    box.tries++;
    box.fixes.push(Date.now());
    this.log(`${rt.device.name}: sending the fix (try ${box.tries})`);
    rt.report({ [state]: "Wrapped, fixing it" });
    let sent = "Fix sent, checking";
    try {
      await rt.execute(fix);
    } catch (err) {
      sent = "Wrapped, and the fix couldn't be sent";
      this.log(`${rt.device.name}: the fix failed: ${err instanceof Error ? err.message : err}`);
    }
    box.judge.reset();
    box.fixRan = rt.ranAt.get(fix);
    box.checking = sent.startsWith("Fix") ? 0 : undefined;
    rt.report({ [state]: sent });
  }
}
