import { useEffect, useState } from "react";
import { type AlertStatus, adminApi } from "./adminApi.ts";
import { useDraft } from "./draft.tsx";
import { Check, Field, Text } from "./forms.tsx";

/** Messages on a phone when something breaks. Kept apart from the site, so it saves by itself. */
export function Alerts() {
  const { notice } = useDraft();
  const [info, setInfo] = useState<AlertStatus>();
  const [failed, setFailed] = useState("");
  const [checkIn, setCheckIn] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    adminApi.alerts().then((i) => { setInfo(i); setCheckIn(i.checkIn); }, (err) => setFailed(err.message));
    const timer = window.setInterval(() => adminApi.alerts().then(setInfo, () => {}), 10_000);
    return () => clearInterval(timer);
  }, []);
  if (!info) return <p className="muted">{failed || "Loading…"}</p>;

  const save = async (change: Partial<Pick<AlertStatus, "enabled" | "quiet" | "checkIn">>, newTopic = false) => {
    setBusy(true);
    try {
      const next = await adminApi.saveAlerts({ enabled: info.enabled, quiet: info.quiet, checkIn: info.checkIn, ...change }, newTopic);
      setInfo(next);
      setCheckIn(next.checkIn);
    } catch (err) {
      notice((err as Error).message, true);
    } finally {
      setBusy(false);
    }
  };
  const test = async () => {
    setBusy(true);
    try {
      setInfo(await adminApi.testAlert());
      notice("Test sent. It should be on the phone within a few seconds");
    } catch (err) {
      notice((err as Error).message, true);
    } finally {
      setBusy(false);
    }
  };
  const time = (t: number) => new Date(t).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

  return (
    <div className="narrow">
      <h2>Phone alerts</h2>
      <section className="card">
        <p className="help">
          A message on your phone when the media server, a screen PC, an input or the sound system stops working, and another
          when it works again. TVs that are off, short hiccups, and boxes without signal while every screen is blank don't count.
        </p>
        <Check value={info.enabled} onChange={(enabled) => void save({ enabled })} label="Send alerts" />
        {info.simulate && <p className="help">This is a simulation, so nothing is watched. The test message is still sent.</p>}
      </section>

      {info.enabled && (
        <section className="card">
          <h3>Your phone</h3>
          <ol className="help">
            <li>Install the free app called <b>ntfy</b> from the App Store or Google Play.</li>
            <li>In the app, press + and subscribe to this topic: <br /><code className="topic">{info.topic}</code></li>
            <li>Allow notifications, then send a test.</li>
          </ol>
          <p className="help">Anyone who knows this topic can read the alerts, so treat it like a password. Any number of phones can subscribe.</p>
          <div className="row-tight">
            <button className="btn primary" disabled={busy} onClick={() => void test()}>Send a test</button>
            <button className="btn" disabled={busy} onClick={() => confirm("Make a new topic? Every phone has to subscribe again.") && void save({}, true)}>New topic</button>
          </div>
          {info.error ? <p className="err">The last message didn't go out: {info.error}</p> : info.lastSent && <p className="help">Last message sent {time(info.lastSent)}.</p>}
        </section>
      )}

      {info.enabled && (
        <section className="card">
          <h3>Broken now</h3>
          {info.broken.length ? <ul>{info.broken.map((b) => <li key={b.text}>{b.text} <span className="muted">since {time(b.since)}</span></li>)}</ul> : <p className="muted">Nothing.</p>}
        </section>
      )}

      {info.enabled && (
        <section className="card">
          <h3>Quiet hours</h3>
          <Check value={!!info.quiet} onChange={(on) => void save({ quiet: on ? { from: "02:00", to: "09:00" } : null })} label="Don't send messages at night" />
          {info.quiet && (
            <div className="aform two">
              <Field label="From"><input type="time" value={info.quiet.from} onChange={(e) => e.target.value && void save({ quiet: { ...info.quiet!, from: e.target.value } })} /></Field>
              <Field label="To" help="Whatever is still broken then is sent."><input type="time" value={info.quiet.to} onChange={(e) => e.target.value && void save({ quiet: { ...info.quiet!, to: e.target.value } })} /></Field>
            </div>
          )}
        </section>
      )}

      <section className="card">
        <h3>If this whole PC goes down</h3>
        <p className="help">
          Bluvu can't send a message when its own PC or the internet is out. A check-in service can: Bluvu visits an address
          every minute, and the service tells you when the visits stop. healthchecks.io has a free plan; make a check there and
          paste its ping address here.
        </p>
        <Field label="Check-in address">
          <Text value={checkIn} placeholder="https://" onChange={setCheckIn} />
        </Field>
        <button className="btn" disabled={busy || checkIn.trim() === info.checkIn} onClick={() => void save({ checkIn: checkIn.trim() })}>Save address</button>
        {info.checkInError ? <p className="err">The last visit failed: {info.checkInError}</p> : info.checkedIn && <p className="help">Last visit {time(info.checkedIn)}.</p>}
      </section>
    </div>
  );
}
