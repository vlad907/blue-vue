/** One of the panel's line icons: a single stroked path on a 24 x 24 grid, drawn in the text colour. */
export function Icon({ d, size = 24 }: { d: string; size?: number }) {
  return (
    <svg className="glyph" viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
      <path d={d} />
    </svg>
  );
}
