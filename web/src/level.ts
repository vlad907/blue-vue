// How the volume keys and the volume bar move a level. Gentle on purpose: a tap, or a finger
// left on the key a moment too long, must never make a bar suddenly loud.

export const LEVEL_WAIT = 600; // how long a key is held before it starts repeating
export const LEVEL_EVERY = 200; // and how often it then repeats

/**
 * The level after one press of plus (1) or minus (-1), in the device's own units (dB on the
 * Atlas). A tap moves it an eightieth of its range: 1 dB, just about audible. Held, it moves as
 * slowly in the upper half, and three times as fast in the lower half, which is next to silent.
 */
export function nextLevel(now: number, min: number, max: number, dir: number, held = false) {
  const step = Math.max(1, Math.round((max - min) / 80));
  const half = (min + max) / 2;
  const quiet = dir > 0 ? now < half : now <= half;
  const next = now + dir * step * (held && quiet ? 3 : 1);
  return Math.min(max, Math.max(min, held && quiet && dir > 0 ? Math.min(next, Math.max(half, now + step)) : next));
}

/** The level while the bar is dragged: it follows the finger at half its pace, so a flick isn't a leap. */
export const draggedLevel = (from: number, dx: number, width: number, min: number, max: number) =>
  Math.min(max, Math.max(min, Math.round(from + (dx / (width || 1)) * (max - min) * 0.5)));
