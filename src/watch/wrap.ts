import jpeg from "jpeg-js";

// Measures the signs of a ZowieBox's wrapped picture: the whole picture rolled
// down, so its bottom shows at the top with a seam in between.
//
// Two things are true of a rolled picture and rarely of a normal one. Its first
// and last lines were neighbours in the original, so the detail along them is
// about as alike as that of any two neighbouring lines. And where the real
// bottom meets the real top, neighbouring lines are not alike at all. Split
// screens and scoreboards have such edges too, but not matching first and last
// lines. How alike lines are varies a lot from one live picture to the next, so
// one picture decides nothing: WrapJudge adds up many.

export interface Gray { width: number; height: number; data: Uint8Array }

export interface Signs {
  /** How alike the first and last lines are, and the lines next to each of them, and lines far apart. */
  ends: number;
  near: number;
  far: number;
  /** How alike each line is to the one above it (from the second line on). */
  steps: Float32Array;
}

export function decodeGray(file: Buffer): Gray {
  const { width, height, data: rgba } = jpeg.decode(file, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 64 });
  const data = new Uint8Array(width * height);
  for (let i = 0, j = 0; i < data.length; i++, j += 4) data[i] = (rgba[j] * 77 + rgba[j + 1] * 150 + rgba[j + 2] * 29) >> 8;
  return { width, height, data };
}

/** How much two lines differ, and how alike the detail along them is (1 the same, 0 unrelated). */
function compare({ width, data }: Gray, a: number, b: number) {
  let diff = 0, ab = 0, aa = 0, bb = 0;
  const [ra, rb] = [a * width, b * width];
  for (let x = 0; x < width; x++) {
    diff += Math.abs(data[ra + x] - data[rb + x]);
    if (x < 2) continue;
    const da = data[ra + x] - data[ra + x - 2], db = data[rb + x] - data[rb + x - 2];
    ab += da * db; aa += da * da; bb += db * db;
  }
  return { diff: diff / width, alike: aa && bb ? ab / Math.sqrt(aa * bb) : 0, detail: Math.sqrt(Math.min(aa, bb) / width) };
}

const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;

/** Undefined when the first or last line has too little on it to compare (letterbox bars, a plain screen), or stripes run from top to bottom. */
export function signs(g: Gray): Signs | undefined {
  const last = g.height - 1;
  const ends = compare(g, 0, last);
  if (ends.detail < 3) return undefined;
  const far = [0.25, 0.35, 0.45, 0.55, 0.65, 0.75].map((f) => compare(g, 0, Math.round(last * f)));
  const near = mean([compare(g, 0, 1).alike, compare(g, last - 1, last).alike]);
  const farAlike = mean(far.map((f) => f.alike));
  if (mean(far.map((f) => f.diff)) < 6 || near - farAlike < 0.2) return undefined;
  const steps = new Float32Array(last);
  for (let y = 1; y <= last; y++) steps[y - 1] = compare(g, y - 1, y).alike;
  return { ends: ends.alike, near, far: farAlike, steps };
}

/** How much the first and the last line changed between two pictures, 0 to 255 each. */
export function change(a: Gray, b: Gray): [first: number, last: number] {
  if (a.width !== b.width || a.height !== b.height) return [255, 255];
  const at = (a.height - 1) * a.width;
  let [first, last] = [0, 0];
  for (let x = 0; x < a.width; x++) {
    first += Math.abs(a.data[x] - b.data[x]);
    last += Math.abs(a.data[at + x] - b.data[at + x]);
  }
  return [first / a.width, last / a.width];
}
