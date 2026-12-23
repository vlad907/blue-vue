import { useState } from "react";
import { type UiDevice, api } from "../api.ts";
import { useApp } from "../context.tsx";

// Encoder boxes whose picture looks wrapped (its bottom at the top), each with
// the button that clears it. Shown on Home in every room: whoever is at a
// panel should see it. Nothing shows while every picture is fine.

export function WrappedPictures() {
  const { ui, state } = useApp();
  const wrapped = ui.devices.flatMap((d) => {
    const fix = ui.profiles[d.profile]?.capabilities.pictureFix;
    const look = fix ? String(state.devices[d.id]?.state[fix.state] ?? "") : "";
    return fix && look.startsWith("Wrapped") ? [{ d, command: fix.fix, look }] : [];
  });
  if (!wrapped.length) return null;
  return (
    <section className="wrapped" aria-label="Pictures that need fixing">
      {wrapped.map((w) => <Row key={w.d.id} device={w.d} command={w.command} look={w.look} />)}
    </section>
  );
}

function Row({ device, command, look }: { device: UiDevice; command: string; look: string }) {
  const { act } = useApp();
  const [busy, setBusy] = useState(false);
  const press = async () => {
    setBusy(true);
    await act(() => api.command(device.id, command, {}), `${device.name}: picture restarted`);
    setBusy(false);
  };
  return (
    <div className="wrapped-row">
      <span><b>{device.name}</b> {look === "Wrapped" ? "looks wrapped: the bottom of its picture is at the top" : look.replace(/^W/, "w")}</span>
      <button className="btn" disabled={busy} onClick={press}>{busy ? "Fixing, about 15 seconds" : "Fix picture"}</button>
    </div>
  );
}
