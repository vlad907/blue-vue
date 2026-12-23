import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { WrapJudge } from "../watch/wrap-watch.ts";
import { type Gray, decodeGray } from "../watch/wrap.ts";

// Tries the wrapped-picture check on saved pictures: npm run wrap-check -- <folder> [roll]
// Files are named <box>_<time>.jpg; every box's pictures are looked at in order of time.
// `roll` (say 30) first rolls every picture down by that percentage, to try wraps on normal pictures.

const [folder, percent = "0"] = process.argv.slice(2);
if (!folder) {
  console.error("Usage: npm run wrap-check -- <folder of .jpg files> [percent to roll them down]");
  process.exit(1);
}
function roll(g: Gray): Gray {
  const down = Math.round((g.height * Number(percent)) / 100) * g.width;
  const data = new Uint8Array(g.data.length);
  data.set(g.data.subarray(g.data.length - down));
  data.set(g.data.subarray(0, g.data.length - down), down);
  return { ...g, data };
}
const boxes = new Map<string, { judge: WrapJudge; pictures: number; counted: number; before: number; decidedAfter?: number; low: number; high: number; verdicts: string[]; last: string }>();
for (const file of readdirSync(folder).filter((f) => /\.jpe?g$/i.test(f)).sort()) {
  const name = file.replace(/_[^_]*$/, "");
  let b = boxes.get(name);
  if (!b) boxes.set(name, (b = { judge: new WrapJudge(), pictures: 0, counted: 0, before: 0, low: Infinity, high: -Infinity, verdicts: [], last: "unknown" }));
  const verdict = b.judge.add(roll(decodeGray(readFileSync(join(folder, file)))));
  b.pictures++;
  if (b.judge.counted !== b.before) b.counted++;
  b.before = b.judge.counted;
  if (b.last !== verdict) b.verdicts.push(`${verdict} from ${b.pictures}`);
  b.last = verdict;
  if (verdict === "unknown") continue;
  b.decidedAfter ??= b.pictures;
  b.low = Math.min(b.low, b.judge.score);
  b.high = Math.max(b.high, b.judge.score);
}
console.table(Object.fromEntries([...boxes].map(([n, b]) => [n, { pictures: b.pictures, counted: b.counted, "decided after": b.decidedAfter, "lowest score": b.decidedAfter && b.low.toFixed(2), "highest score": b.decidedAfter && b.high.toFixed(2), "every verdict": b.verdicts.join(", "), "at the end": b.judge.verdict }])));
