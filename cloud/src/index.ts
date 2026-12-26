import { type Server, createServer } from "node:http";
import formbody from "@fastify/formbody";
import Fastify from "fastify";
import { operatorLink, registerAccounts } from "./accounts.ts";
import { type Config, VERSION, loadConfig } from "./config.ts";
import { migrate, openDb, tidy } from "./db.ts";
import { Hub, refuse } from "./hub.ts";
import { VenueSite } from "./venue.ts";

export async function startCloud(cfg: Config) {
  const db = await openDb(cfg.databaseUrl, cfg.databaseConnections);
  await migrate(db);
  const hub = new Hub(cfg, db);
  const site = new VenueSite(cfg, db, hub);

  const app = Fastify({
    bodyLimit: 1024 * 1024,
    // A venue's address goes to that venue; the rest is the account pages.
    serverFactory: (pages) =>
      createServer((req, res) => {
        const slug = site.slugOf(req.headers.host);
        if (slug !== undefined) return void site.handle(req, res, slug);
        pages(req, res);
      }),
  });
  await app.register(formbody);
  // Stripe signs the exact bytes it sent.
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (req, body, done) => {
    if ((req.routeOptions.config as { raw?: boolean }).raw) return done(null, body);
    try {
      done(null, JSON.parse(String(body)));
    } catch {
      done(Object.assign(new Error("That isn't JSON"), { statusCode: 400 }));
    }
  });
  await registerAccounts(app, cfg, db);
  app.server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => {});
    const slug = site.slugOf(req.headers.host);
    if (slug !== undefined) return void site.upgrade(req, socket, head, slug);
    if (req.url === "/connect") return void hub.connect(req, socket, head);
    refuse(socket, 404);
  });
  // Longer than a load balancer keeps idle connections, so it never picks one that is just closing.
  app.server.keepAliveTimeout = 75_000;
  await app.ready();
  await listen(app.server, cfg.port);

  // Not reachable from outside: the other copies, health checks and numbers.
  const inner = createServer(async (req, res) => {
    if (req.url === "/healthz") return void res.end("ok");
    if (req.url === "/readyz") {
      const ok = !hub.draining && (await db.query("select 1").then(() => true, () => false));
      return void res.writeHead(ok ? 200 : 503).end(ok ? "ready" : "not ready");
    }
    if (req.url === "/metrics") {
      const n = { venues_connected: hub.size, panels_open: site.open, requests_total: hub.counts.asked, requests_passed_on_total: hub.counts.passedOn, memory_bytes: process.memoryUsage().rss };
      return void res.setHeader("content-type", "text/plain; version=0.0.4").end(Object.entries(n).map(([k, v]) => `bluvu_cloud_${k} ${v}\n`).join(""));
    }
    void hub.inner(req, res);
  });
  inner.on("upgrade", (req, socket, head) => {
    socket.on("error", () => {});
    hub.innerLive(req, socket, head);
  });
  await listen(inner, cfg.internalPort);

  hub.start();
  const clean = setInterval(() => tidy(db).catch((err) => console.error(`[tidy] ${err.message}`)), 10 * 60_000);
  console.log(`[cloud] ${VERSION} at ${cfg.origin}, reached by the other copies at ${hub.address}${cfg.stripe ? "" : ", payments off"}`);

  return {
    cfg, db, hub, site,
    /** Moves everybody to the other copies, then stops. */
    async stop(over = 5000) {
      hub.draining = true; // not ready any more: Kubernetes sends nobody new here
      clearInterval(clean);
      if (over) await new Promise((r) => setTimeout(r, 3000));
      await hub.drain(over);
      site.close();
      app.server.closeIdleConnections();
      app.server.close();
      await Promise.race([app.close(), new Promise((r) => setTimeout(r, 5000))]);
      inner.close();
      inner.closeAllConnections();
      await db.end().catch(() => {});
    },
  };
}

/** On every address, IPv6 too where the machine has it. */
const listen = (server: Server, port: number) => new Promise<void>((ok, bad) => server.once("error", bad).listen(port, ok));

if (process.argv[1] && /(index\.ts|server\.mjs)$/.test(process.argv[1])) {
  const cfg = loadConfig();
  if (process.argv[2] === "operator") {
    const db = await openDb(cfg.databaseUrl, 1);
    await migrate(db);
    console.log(await operatorLink(cfg, db, process.argv[3] ?? ""));
    await db.end();
  } else {
    const cloud = await startCloud(cfg);
    let stopping = false;
    for (const sig of ["SIGINT", "SIGTERM"] as const) {
      process.on(sig, async () => {
        if (stopping) return;
        stopping = true;
        console.log("[cloud] stopping: sending venues to the other copies");
        await cloud.stop();
        process.exit(0);
      });
    }
  }
}
