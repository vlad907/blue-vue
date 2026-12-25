import { type UiDevice, api } from "../api.ts";
import { useApp } from "../context.tsx";
import { Pick, TileGrid, useWidth } from "./Tiles.tsx";

// A touchdown across every screen, pressed when the TVs show it: the score feed
// has it well before the cable picture does. The touchdowns the feed knows of
// are offered by team; the plain one is for when it doesn't know yet. On Home
// in every room, because it covers every room.

interface Offer { id: string; word: string; team: string; league: string; score: string }

export function Touchdown() {
  const { ui, state } = useApp();
  const device = ui.devices.find((d) => ui.profiles[d.profile]?.capabilities.touchdown);
  // Without an answer from it there is nothing to press.
  if (!device || !state.devices[device.id]?.online) return null;
  return <Buttons device={device} />;
}

function Buttons({ device }: { device: UiDevice }) {
  const { ui, state, act } = useApp();
  const width = useWidth();
  const role = ui.profiles[device.profile].capabilities.touchdown!;
  const values = state.devices[device.id].state;
  const offers = Array.isArray(values[role.offers]) ? (values[role.offers] as Offer[]) : [];
  const playing = values[role.playing] === true || values[role.playing] === "true";
  const send = (command: string, params = {}) => act(() => api.command(device.id, command, params));
  const tiles = playing ? 1 : offers.length + 1;
  return (
    <section className="touchdown" aria-label="Touchdown on every screen">
      <h4>{offers.length && !playing ? "Press when the TVs show it" : "On every screen"}</h4>
      <TileGrid cols={Math.min(tiles, width < 600 ? 1 : 3)}>
        {playing ? (
          <Pick name="Stop" note="Playing on every screen" active onAct={() => send(role.stop)} />
        ) : (
          <>
            {offers.map((o) => (
              <Pick key={o.id} className="offer" name={`${o.team} ${o.word.toLowerCase()}`} note={`${o.league}: ${o.score}`} onAct={() => send(role.play, { [role.param]: o.id })} />
            ))}
            <Pick name="Touchdown" note={offers.length ? "Another game, no team name" : "Across every screen"} onAct={() => send(role.plain)} />
          </>
        )}
      </TileGrid>
    </section>
  );
}
