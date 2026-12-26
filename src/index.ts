import { CloudLink } from "./cloud/connector.ts";
import { listenInterfaces, loadConfig } from "./config.ts";
import { ensureSite } from "./engine/bootstrap.ts";
import { startEngine } from "./engine/index.ts";
import { GracenoteGuide } from "./guide/gracenote.ts";
import { InterfaceListener } from "./listen.ts";
import { buildServer } from "./server.ts";
import { StateStore } from "./state.ts";
import { AlertWatch } from "./watch/alerts.ts";
import { WrapWatch } from "./watch/wrap-watch.ts";

// Secrets (GRACENOTE_API_KEY) can live in a .env file next to package.json.
try {
  process.loadEnvFile();
} catch {}

const cfg = loadConfig(process.argv[2]);
const state = new StateStore();
state.setMaxListeners(200); // one listener per connected panel

ensureSite(cfg.dataDir, cfg.file);
const engine = startEngine(cfg.dataDir, state, cfg.simulate);
const guide = new GracenoteGuide(cfg, state, () => engine.site().channels);
guide.start();
const watch = new WrapWatch(engine);
watch.start();
const alerts = new AlertWatch(engine, state, cfg.dataDir);
alerts.start();

const cloud = new CloudLink(engine, state, cfg.dataDir);

let listener: InterfaceListener | undefined;
const app = await buildServer({ cfg, state, engine, guide, alerts, cloud, network: () => listener });
await app.ready();
listener = new InterfaceListener(app.server, cfg.server.port);
await listener.apply(listenInterfaces(cfg));
for (const p of listener.status().problems) console.warn(`[server] ${p}`);
cloud.start(app);
console.log(`[server] ${engine.site().name} control panel at http://localhost:${cfg.server.port}`);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    watch.stop();
    alerts.stop();
    cloud.stop();
    engine.stop();
    guide.stop();
    listener?.close();
    await app.close().catch(() => {});
    process.exit(0);
  });
}
