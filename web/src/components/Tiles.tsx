import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { Icon } from "./Icon.tsx";
import { ActionButton } from "./Motion.tsx";

// The panel has two kinds of tile and no others. A destination is a circle with
// its name underneath: somewhere you go. A pick is a rectangle of one fixed
// height with a name and room for one second line: something you choose. Both
// are laid out by how many there are, so a last row is never one tile alone,
// and a short last row sits in the middle.

/** How many columns `count` tiles take when at most `max` fit: the fewest rows, shared evenly (7 in 5 → 4 + 3). */
export function balanced(count: number, max: number) {
  if (count <= max) return Math.max(count, 1);
  return Math.ceil(count / Math.ceil(count / max));
}

/** The width of the window, so the number of columns can follow it. */
export function useWidth() {
  const [w, setW] = useState(() => window.innerWidth);
  useEffect(() => {
    const on = () => setW(window.innerWidth);
    addEventListener("resize", on);
    return () => removeEventListener("resize", on);
  }, []);
  return w;
}

/** Tiles in rows of `cols`, with a short last row centred. `fill` stretches the rows to share the height it is given. */
export function TileGrid({ cols, className = "", fill = false, children }: { cols: number; className?: string; fill?: boolean; children: ReactNode }) {
  return <div className={`tile-grid${fill ? " fill" : ""} ${className}`} style={{ "--cols": cols } as CSSProperties}>{children}</div>;
}

interface PickProps {
  name: string;
  /** The one optional second line. Its space is kept when there is none, so every pick is the same height. */
  note?: string;
  icon?: string;
  active?: boolean;
  className?: string;
  onClick?: () => void;
  /** For a choice that takes a while: the tile shows a moving bar until it settles. */
  onAct?: () => Promise<unknown>;
  /** With `onAct`: has to be held, like "All off". */
  hold?: boolean;
  disabled?: boolean;
  children?: ReactNode;
}

export function Pick({ name, note, icon, active, className = "", onClick, onAct, hold, disabled, children }: PickProps) {
  const cls = `pick${active ? " active" : ""}${icon ? " with-icon" : ""} ${className}`;
  const inside = (
    <>
      {children}
      {icon && <Icon d={icon} />}
      <span className="pick-text">
        <b>{name}</b>
        <small>{note ?? "\u00a0"}</small>
      </span>
    </>
  );
  return onAct ? <ActionButton className={cls} onAct={onAct} hold={hold} disabled={disabled}>{inside}</ActionButton> : <button className={cls} aria-pressed={active} onClick={onClick}>{inside}</button>;
}
