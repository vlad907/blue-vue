import { useEffect, useState } from "react";
import { type CloudStatus, adminApi } from "./adminApi.ts";
import { useDraft } from "./draft.tsx";
import { Field, Text } from "./forms.tsx";

/** Using the touch panel from outside the venue, through the Bluvu cloud. Kept apart from the site, so it saves by itself. */
export function Cloud() {
  const { notice } = useDraft();
  const [info, setInfo] = useState<CloudStatus>();
  const [failed, setFailed] = useState("");
  const [url, setUrl] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    adminApi.cloud().then((i) => { setInfo(i); setUrl(i.cloud); }, (err) => setFailed(err.message));
    const timer = window.setInterval(() => adminApi.cloud().then(setInfo, () => {}), 4000);
    return () => clearInterval(timer);
  }, []);
  if (!info) return <p className="muted">{failed || "Loading…"}</p>;

  const run = async (what: () => Promise<CloudStatus>, done: string) => {
    setBusy(true);
    try {
      setInfo(await what());
      setCode("");
      notice(done);
    } catch (err) {
      notice((err as Error).message, true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="narrow">
      <h2>Remote control</h2>
      <section className="card">
        <p className="help">
          Use the touch panel from anywhere, on a phone or computer, after signing in. This PC calls the Bluvu cloud, so
          nothing has to be opened on the router. This admin can't be reached from outside, and the panel inside the venue
          keeps working when the internet is down.
        </p>
        {info.paired ? (
          <>
            <p><span className={`pill ${info.connected ? "ok" : "bad"}`}>{info.connected ? "Connected" : "Not connected"}</span> {info.venue}</p>
            {info.address && <p className="help">People sign in at <a href={info.address} target="_blank" rel="noreferrer">{info.address}</a>. Who may do that is chosen there.</p>}
            {info.watching && <p className="help">Somebody has the panel open from outside right now.</p>}
            {!info.connected && info.error && <p className="err">{info.error}</p>}
            <button className="btn" disabled={busy} onClick={() => confirm("Turn off remote control? Nobody can reach the panel from outside until it's connected again with a new code.") && void run(adminApi.cloudOff, "Remote control is off")}>Turn off remote control</button>
          </>
        ) : (
          <form className="aform" onSubmit={(e) => { e.preventDefault(); void run(() => adminApi.cloudPair(url.trim(), code.trim()), "Connected to the Bluvu cloud"); }}>
            <Field label="Cloud address"><Text value={url} onChange={setUrl} /></Field>
            <Field label="Code" help="From the venue's page in the Bluvu cloud: Connect this venue."><Text value={code} placeholder="ABCD-EFGH" onChange={setCode} /></Field>
            <button className="btn primary" disabled={busy || !code.trim()}>Connect</button>
          </form>
        )}
      </section>
    </div>
  );
}
