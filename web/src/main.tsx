import { StrictMode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { api, useLiveState, type Ui } from "./api.ts";
import { AdminApp } from "./admin/AdminApp.tsx";
import { AppProvider, useApp } from "./context.tsx";
import { Icon } from "./components/Icon.tsx";
import { NowPlaying } from "./components/NowPlaying.tsx";
import { HIDDEN_BY, ICONS, PAGES, go, readRoute, type PageId } from "./routes.ts";
import { setRoom, useRooms, useScope } from "./scope.ts";
import { Audio } from "./views/Audio.tsx";
import { Guide } from "./views/Guide.tsx";
import { Remote } from "./views/Remote.tsx";
import { Rooms } from "./views/Rooms.tsx";
import { Scenes } from "./views/Scenes.tsx";
import { Home } from "./views/Home.tsx";
import { Tvs } from "./views/Tvs.tsx";
import { Watch } from "./views/Watch.tsx";
import { Walls } from "./views/Walls.tsx";
import "./styles.css";

const VIEWS: Record<PageId, () => JSX.Element | null> = { home: Home, watch: Watch, listen: Audio, scenes: Scenes, walls: Walls, tvs: Tvs, guide: Guide, devices: Rooms, remote: Remote };

function App() {
  const [ui, setUi] = useState<Ui>();
  const [loadError, setLoadError] = useState<string>();
  const [route, setRoute] = useState(readRoute);
  const { state, connected } = useLiveState();

  useEffect(() => {
    api.ui().then(setUi, (err) => setLoadError(err.message));
  }, []);
  // Reload the layout when the server comes back (it may have a new site).
  useEffect(() => {
    if (connected && ui) api.ui().then(setUi, () => {});
  }, [connected]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const onHash = () => setRoute(readRoute());
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, []);
  // A new screen starts at its top, not wherever the last one was scrolled to.
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [route.page]);

  if (loadError) return <p className="empty splash">Can't reach the control server: {loadError}</p>;
  // While the panel loads: its shape in grey, which the real page then takes the place of.
  if (!ui || !state) {
    return (
      <div className="skeleton-page" aria-busy="true" aria-label="Loading">
        <div className="skeleton bar" />
        <div className="skeleton-cards">
          <div className="skeleton card" /><div className="skeleton card" /><div className="skeleton card" />
        </div>
      </div>
    );
  }

  // A screen the admin has taken off the panel sends its links home.
  const page: PageId = ui.hiddenTabs.includes(HIDDEN_BY[route.page] ?? "") ? "home" : route.page;
  return (
    // "touch" carries the touch panel's look; the admin shares the stylesheet and keeps its own.
    <div className="touch">
      <AppProvider ui={ui} state={state}>
        <Shell page={page} connected={connected} />
      </AppProvider>
    </div>
  );
}

/** True once the server has been out of reach for a moment: a dropout of a second or two isn't worth a notice. */
function useOffline(connected: boolean) {
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    if (connected) return setOffline(false);
    const timer = setTimeout(() => setOffline(true), 2500);
    return () => clearTimeout(timer);
  }, [connected]);
  return offline;
}

/** The frame around every screen: the room at the top left, the way home, and the bar along the bottom. */
function Shell({ page, connected }: { page: PageId; connected: boolean }) {
  const { ui, state } = useApp();
  const scope = useScope();
  const rooms = useRooms();
  const [picking, setPicking] = useState(false);
  const offline = useOffline(connected);
  // Nothing on the page can work without the server, so it goes grey and can't be pressed or reached by keyboard.
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    body.current?.toggleAttribute("inert", offline);
  }, [offline]);
  // Escape closes the room picker, for a keyboard; a tap beside it does the same.
  useEffect(() => {
    if (!picking) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setPicking(false);
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [picking]);
  const View = VIEWS[page];
  const agents = Object.values(state.agents).filter((a) => a.paired);
  const agentsOnline = agents.filter((a) => a.online).length;
  const unreachable = Object.values(state.devices).filter((d) => !d.online && !d.problem).length;
  const problems = Object.values(state.devices).filter((d) => d.problem && d.problem !== "disabled").length;
  const choose = (id: string) => {
    setRoom(id);
    setPicking(false);
  };

  return (
    <>
      <header className="appbar">
        {/* The room everything on screen is about. With no rooms set up it is only a name. */}
        <button className="room-button" onClick={() => rooms.length > 0 && setPicking(true)} aria-haspopup="dialog" aria-expanded={picking} disabled={!rooms.length}>
          {/* The app's name is "Bluvu", with "Control" as its smaller second line. A venue that was
              given a name of its own in the admin shows it beside that; the old default names don't count. */}
          <span className="room-label">
            <span className="room-name">{scope.room ? scope.name : "Bluvu"}</span>
            <small>{scope.room ? "Bluvu Control" : /^(blue ?vue|bluvu)( control)?$/i.test(ui.name.trim()) ? "Control" : `Control · ${ui.name}`}</small>
          </span>
          {rooms.length > 0 && <Icon d={ICONS.chevron} size={20} />}
        </button>
        {page !== "home" && (
          <nav className="crumbs" aria-label="Where you are">
            <button className="home-button" onClick={() => go("home")}><Icon d={ICONS.back} size={20} /><span>Home</span></button>
            <h1>{PAGES[page].title}</h1>
          </nav>
        )}
        <div className="status">
          {ui.simulate && <span className="pill warn">Simulation</span>}
          {!offline && agents.length > 0 && (
            <span className={`pill ${agentsOnline === agents.length ? "ok" : agentsOnline ? "warn" : "bad"}`}>
              Wall PCs {agentsOnline}/{agents.length}
            </span>
          )}
          {!offline && unreachable > 0 && <span className="pill warn">{unreachable} offline</span>}
          {!offline && problems > 0 && <span className="pill bad">{problems} need setup</span>}
          {!offline && state.busy && <span className="pill warn">Running…</span>}
          {/* The admin isn't reachable from outside the venue; the way back to the list of venues takes its place. */}
          {ui.remote ? <a className="admin-link" href="/_cloud/venues" title="Your venues and account">Venues</a> : (
          <a className="admin-link" href="/admin" title="Set up devices, walls and scenes">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h2M10 17h10M14 4.500v5M6 14.500v5" /></svg>
            <span>Admin</span>
          </a>
          )}
        </div>
      </header>
      <div ref={body} className={`panel-body${offline ? " offline" : ""}`}>
      <main className={`view page-${page}`} key={`${page}|${scope.room?.id ?? ""}`}>
        <View />
      </main>
      <NowPlaying />
      </div>
      {offline && <div className="offline-note" role="status"><b>Can't reach the control server</b><span>Reconnecting. The buttons come back by themselves.</span></div>}
      {picking && (
        <div className="sheet-back" onClick={() => setPicking(false)}>
          <div className="sheet" role="dialog" aria-label="Choose a room" onClick={(e) => e.stopPropagation()}>
            <h2>Rooms</h2>
            <div className="room-list">
              <button className={`room-row${scope.room ? "" : " active"}`} onClick={() => choose("")}>
                <b>Whole venue</b>
                {!scope.room && <Icon d={ICONS.check} />}
              </button>
              {rooms.map((r) => (
                <button key={r.id} className={`room-row${scope.room?.id === r.id ? " active" : ""}`} onClick={() => choose(r.id)}>
                  <b>{r.name}</b>
                  {scope.room?.id === r.id && <Icon d={ICONS.check} />}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>{location.pathname.startsWith("/admin") ? <AdminApp /> : <App />}</StrictMode>,
);
