import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

// Small touches of motion for the touch panel: a highlight that glides between
// menu items, a button that turns into a progress bar while its action runs,
// and a button that has to be held before it acts. All of it stops under
// "reduce motion" (styles.css), and none of it changes what a button does.

/**
 * Puts the highlight of a menu (`.glide`) behind its `.active` item and slides it there when
 * the choice changes. `dep` is whatever decides which item is active.
 */
export function useGlide<T extends HTMLElement>(dep: unknown) {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const place = () => {
      const a = el.querySelector<HTMLElement>(":scope > .active");
      el.style.setProperty("--pill-o", a ? "1" : "0");
      if (!a) return;
      el.style.setProperty("--pill-x", `${a.offsetLeft}px`);
      el.style.setProperty("--pill-y", `${a.offsetTop}px`);
      el.style.setProperty("--pill-w", `${a.offsetWidth}px`);
      el.style.setProperty("--pill-h", `${a.offsetHeight}px`);
    };
    place();
    // It appears in place the first time, and glides from then on.
    const ready = requestAnimationFrame(() => el.classList.add("glide-ready"));
    const ro = new ResizeObserver(place);
    ro.observe(el);
    for (const child of el.children) ro.observe(child);
    return () => {
      cancelAnimationFrame(ready);
      ro.disconnect();
    };
  }, [dep]);
  return ref;
}

const HOLD_MS = 700;

/**
 * A button for an action that takes a while or shouldn't happen by accident. While the action
 * runs the button is a moving bar and can't be pressed again. With `hold`, it has to be held
 * until it fills; a short tap only says so.
 */
export function ActionButton({ className = "", onAct, hold = false, disabled = false, pressed, children }: { className?: string; onAct: () => Promise<unknown>; hold?: boolean; disabled?: boolean; pressed?: boolean; children: ReactNode }) {
  const [busy, setBusy] = useState(false);
  const [holding, setHolding] = useState(false);
  const [hint, setHint] = useState(false);
  const timer = useRef<number>();
  const hintTimer = useRef<number>();

  const run = () => {
    if (busy) return;
    setBusy(true);
    void onAct().finally(() => setBusy(false));
  };
  const start = () => {
    if (busy || !hold) return;
    setHint(false);
    setHolding(true);
    timer.current = window.setTimeout(() => {
      setHolding(false);
      run();
    }, HOLD_MS);
  };
  const cancel = () => {
    if (!holding) return;
    clearTimeout(timer.current);
    setHolding(false);
    // Let go too soon: say what it wants, briefly.
    setHint(true);
    clearTimeout(hintTimer.current);
    hintTimer.current = window.setTimeout(() => setHint(false), 1600);
  };

  return (
    <button
      className={`${className} action${busy ? " busy" : ""}${holding ? " holding" : ""}`}
      disabled={busy || disabled}
      aria-busy={busy}
      aria-pressed={pressed}
      style={hold ? ({ "--hold-ms": `${HOLD_MS}ms` } as React.CSSProperties) : undefined}
      onClick={hold ? undefined : run}
      onPointerDown={hold ? start : undefined}
      onPointerUp={hold ? cancel : undefined}
      onPointerLeave={hold ? cancel : undefined}
      onPointerCancel={hold ? cancel : undefined}
      onContextMenu={hold ? (e) => e.preventDefault() : undefined}
      // A keyboard has no "hold": Enter or Space is deliberate enough.
      onKeyDown={hold ? (e) => { if ((e.key === "Enter" || e.key === " ") && !e.repeat) { e.preventDefault(); run(); } } : undefined}
    >
      <span className="action-label">{hint ? "Hold to confirm" : children}</span>
    </button>
  );
}
