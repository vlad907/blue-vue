import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  GRACE_DAYS, Problem, type Role, SESSION_DAYS, type User, VENUE, type Venue, accountOf, addressOf, checkPassword, cookieName, hashOf, hashPassword,
  limit, newCode, newSession, newToken, paidUp, plainCode, readCookie, record, setCookie, unlimit,
} from "./access.ts";
import { checkout, copy, portal, subscribed, webhook } from "./billing.ts";
import type { Config } from "./config.ts";
import type { Db } from "./db.ts";
import { type Html, html, page } from "./html.ts";
import { STALE } from "./hub.ts";

type Account = User & { session: Buffer };
const Email = z.string().trim().toLowerCase().email("Type an email address").max(200);
const Name = z.string().trim().min(1, "Type a name").max(80);
const RoleIn = z.enum(["owner", "staff", "viewer"]);
const ROLE: Record<Role, string> = { owner: "Owner: controls, people and payment", staff: "Staff: controls", viewer: "Viewer: looks only" };
const SHORT: Record<Role, string> = { owner: "Owner", staff: "Staff", viewer: "Viewer" };
const RESERVED = ["www", "app", "api", "admin", "connect", "mail", "status", "help", "support", "billing", "account", "static", "cdn", "test"];

const online = (v: Venue) => !!v.last_seen && !!v.connected_at && (v as Venue & { online?: boolean }).online;
const ONLINE = `(v.conn is not null and v.last_seen > now() - interval '${STALE}') as online`;
const when = (d: Date) => new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "America/Los_Angeles" }).format(d);
const billingText = (v: Venue) =>
  v.disabled ? ["Turned off by Bluvu", "bad"] : ({
    active: ["Subscription active", "ok"], trialing: ["Free trial", "ok"], free: ["Included, no charge", "ok"], none: ["No subscription", "warn"],
    past_due: [paidUp(v) ? `Payment failed: works for ${GRACE_DAYS} days while it's fixed` : "Payment failed", "bad"],
  } as Record<string, string[]>)[v.billing] ?? ["Subscription ended", "bad"];

/** Signing in, and everything about who may use which venue. */
export async function registerAccounts(app: FastifyInstance, cfg: Config, db: Db) {
  const form = <T extends z.ZodRawShape>(req: FastifyRequest, shape: T) => {
    const p = z.object(shape).safeParse(req.body ?? {});
    if (!p.success) throw new Problem(400, p.error.issues[0].message);
    return p.data;
  };
  const send = (reply: FastifyReply, title: string, body: Html, o: Parameters<typeof page>[2] = {}) =>
    reply.type("text/html; charset=utf-8").header("cache-control", "no-store").send(page(title, body, o));
  const me = (req: FastifyRequest) => accountOf(db, req.raw, cfg);
  const need = async (req: FastifyRequest, reply: FastifyReply): Promise<Account> => {
    const u = await me(req);
    if (u) return u;
    // Only where to go back to after signing in, and only on this site.
    reply.redirect(`/login?next=${encodeURIComponent(req.method === "GET" ? req.url : "/")}`);
    throw new Sent();
  };
  const next = (v: unknown) => (typeof v === "string" && /^\/(?![/\\])[\w/?=&.%-]*$/.test(v) ? v : "/");
  const mine = async (user: Account, slug: string, owner = false) => {
    const { rows } = await db.query(`select ${VENUE}, ${ONLINE}, m.role from venues v join members m on m.venue_id = v.id where v.slug = $1 and m.user_id = $2`, [slug, user.id]);
    const v = rows[0] as (Venue & { role: Role; online: boolean }) | undefined;
    if (!v) throw new Problem(404, "There's no such venue on your account");
    if (owner && v.role !== "owner") throw new Problem(403, "Only an owner of the venue can do that");
    return v;
  };
  const link = async (kind: string, minutes: number, o: { venue?: string; user?: string; session?: Buffer; email?: string; role?: string }, token = newToken()) => {
    await db.query("insert into links values ($1, $2, $3, $4, $5, $6, $7, now() + $8 * interval '1 minute')", [hashOf(kind === "pair" ? plainCode(token) : token), kind, o.venue ?? null, o.user ?? null, o.session ?? null, o.email ?? null, o.role ?? null, minutes]);
    return token;
  };

  app.addHook("onSend", async (_req, reply) => {
    reply.header("x-content-type-options", "nosniff").header("x-frame-options", "DENY").header("referrer-policy", "same-origin");
    reply.header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
    if (cfg.secure) reply.header("strict-transport-security", "max-age=31536000");
  });
  // Venue addresses count as the same site to a browser, so cookies alone don't prove a form came from here.
  app.addHook("onRequest", async (req) => {
    if (req.method !== "GET" && req.method !== "HEAD" && !["/api/pair", "/stripe/webhook"].includes(req.url) && req.headers.origin !== cfg.origin) throw new Problem(403, "That came from another site");
  });
  app.setErrorHandler(async (err: Error & { statusCode?: number }, req, reply) => {
    if (err instanceof Sent) return reply;
    const status = err.statusCode ?? 500;
    if (status >= 500 && !(err instanceof Problem)) console.error("[accounts]", err);
    const text = status >= 500 && !(err instanceof Problem) ? "Something went wrong. Try again in a moment." : err.message;
    reply.status(status);
    if (req.url.startsWith("/api/") || req.url.startsWith("/stripe/")) return reply.send({ error: text });
    return send(reply, "That didn't work", html`<section><p>${text}</p><a class="btn" href="${req.method === "GET" ? "/" : next(req.headers.referer?.replace(cfg.origin, ""))}">Back</a></section>`, { small: true });
  });
  app.setNotFoundHandler((_req, reply) => send(reply.status(404), "Page not found", html`<a class="btn" href="/">Your venues</a>`, { small: true }));

  // --- Signing in ----------------------------------------------------------------------

  const signIn = async (reply: FastifyReply, user: string) => {
    reply.header("set-cookie", setCookie(cfg, "bluvu", await newSession(db, user), SESSION_DAYS * 86400));
  };
  const tryPassword = async (req: FastifyRequest, email: string, password: string) => {
    const ip = addressOf(req.raw, cfg);
    await limit(db, `ip|${ip}`, 100, 15);
    await limit(db, `login|${ip}|${email}`, 8, 15);
    await limit(db, `email|${email}`, 50, 60);
    const u = (await db.query("select id, password from users where email = $1", [email])).rows[0];
    if (!(await checkPassword(password, u?.password))) throw new Problem(401, "That email and password don't go together");
    await unlimit(db, `login|${ip}|${email}`);
    return u.id as string;
  };

  app.get("/login", async (req, reply) =>
    send(reply, "Sign in to Bluvu", html`<section><form method="post"><input type="hidden" name="next" value="${next((req.query as any).next)}">
      <label>Email<input name="email" type="email" autocomplete="username" required autofocus></label>
      <label>Password<input name="password" type="password" autocomplete="current-password" required></label>
      <button class="go">Sign in</button></form></section><p class="muted">Forgot it? Ask Blue Arc Networks for a new password link.</p>`, { small: true }));
  app.post("/login", async (req, reply) => {
    const f = form(req, { email: Email, password: z.string(), next: z.string().optional() });
    await signIn(reply, await tryPassword(req, f.email, f.password));
    return reply.redirect(next(f.next), 303);
  });
  app.post("/logout", async (req, reply) => {
    const u = await me(req);
    if (u) await db.query("delete from sessions where id = $1", [u.session]);
    return reply.header("set-cookie", setCookie(cfg, "bluvu", "", 0)).redirect("/login", 303);
  });

  app.get("/account", async (req, reply) => {
    const u = await need(req, reply);
    return send(reply, "Your account", html`<section><p>${u.name}<br><span class="muted">${u.email}</span></p></section>
      <section><h2>Change your password</h2><form method="post" action="/account/password">
      <label>Password now<input name="now" type="password" autocomplete="current-password" required></label>
      <label>New password<input name="password" type="password" autocomplete="new-password" minlength="10" required></label>
      <button class="go">Change it</button></form><p class="muted">This signs you out everywhere else.</p></section>`, { user: u });
  });
  app.post("/account/password", async (req, reply) => {
    const u = await need(req, reply);
    const f = form(req, { now: z.string(), password: z.string() });
    await tryPassword(req, u.email, f.now);
    await setPassword(u.id, f.password);
    await signIn(reply, u.id);
    return reply.redirect("/", 303);
  });
  const setPassword = async (user: string, password: string) => {
    await db.query("update users set password = $2 where id = $1", [user, await hashPassword(password)]);
    await db.query("delete from sessions where user_id = $1", [user]);
  };

  // --- Links people are sent: an invitation, or a new password -----------------------------

  const waiting = async (kind: string, token: string) => {
    const { rows } = await db.query(
      `select l.*, v.name as venue, u.id as has_account from links l left join venues v on v.id = l.venue_id left join users u on u.email = l.email
       where l.id = $1 and l.kind = $2 and l.expires_at > now()`, [hashOf(token), kind]);
    if (!rows[0]) throw new Problem(404, "This link was used already or is too old. Ask for a new one.");
    return rows[0];
  };
  const useUp = async (token: string) => {
    if (!(await db.query("delete from links where id = $1 and expires_at > now()", [hashOf(token)])).rowCount) throw new Problem(404, "This link was used already. Ask for a new one.");
  };
  app.get("/join/:token", async (req, reply) => {
    const l = await waiting("invite", (req.params as any).token);
    return send(reply, l.venue ? `Join ${l.venue}` : "Set up your account", html`<section><p>${l.venue ? `You're invited as ${SHORT[l.role as Role].toLowerCase()} of ${l.venue}, with the address ${l.email}.` : `For ${l.email}.`}</p><form method="post">
      ${l.has_account ? html`<label>Your Bluvu password<input name="password" type="password" autocomplete="current-password" required></label>`
        : html`<label>Your name<input name="name" autocomplete="name" required></label><label>Choose a password (10 characters or more)<input name="password" type="password" autocomplete="new-password" minlength="10" required></label>`}
      <button class="go">${l.venue ? "Join" : "Continue"}</button></form></section>`, { small: true });
  });
  app.post("/join/:token", async (req, reply) => {
    const { token } = req.params as { token: string };
    const l = await waiting("invite", token);
    let user: string;
    if (l.has_account) {
      user = await tryPassword(req, l.email, form(req, { password: z.string() }).password);
      await useUp(token);
    } else {
      const f = form(req, { name: Name, password: z.string() });
      const password = await hashPassword(f.password);
      await useUp(token);
      user = (await db.query("insert into users (email, name, password, operator) values ($1, $2, $3, $4) returning id", [l.email, f.name, password, l.role === "operator"])).rows[0].id;
    }
    if (l.venue_id) {
      await db.query("insert into members values ($1, $2, $3) on conflict (user_id, venue_id) do update set role = excluded.role", [user, l.venue_id, l.role]);
      await record(db, l.venue_id, l.email, `joined as ${SHORT[l.role as Role].toLowerCase()}`);
    }
    await signIn(reply, user);
    return reply.redirect("/", 303);
  });
  app.get("/password/:token", async (req, reply) => {
    await waiting("reset", (req.params as any).token);
    return send(reply, "Choose a new password", html`<section><form method="post"><label>New password (10 characters or more)<input name="password" type="password" autocomplete="new-password" minlength="10" required></label><button class="go">Save</button></form></section>`, { small: true });
  });
  app.post("/password/:token", async (req, reply) => {
    const { token } = req.params as { token: string };
    const l = await waiting("reset", token);
    const f = form(req, { password: z.string() });
    await hashPassword(f.password); // refuses a bad one before the link is spent
    await useUp(token);
    await setPassword(l.user_id, f.password);
    await signIn(reply, l.user_id);
    return reply.redirect("/", 303);
  });

  // --- Your venues -----------------------------------------------------------------------------

  app.get("/", async (req, reply) => {
    const u = await need(req, reply);
    const { rows } = await db.query(`select ${VENUE}, ${ONLINE}, m.role from venues v join members m on m.venue_id = v.id where m.user_id = $1 order by v.name`, [u.id]);
    return send(reply, "Your venues", html`<section>${rows.map((v) => html`<div class="row"><div><b>${v.name}</b><br><span class="pill ${online(v) ? "ok" : "bad"}">${online(v) ? "Connected" : v.paired ? "Not connected" : "Not set up yet"}</span> ${!paidUp(v) && html`<span class="pill warn">Paused</span>`}</div>
      ${v.role === "owner" && html`<a class="btn" href="/venues/${v.slug}">Manage</a>`}<a class="btn go" href="/open/${v.slug}">Open</a></div>`)}
      ${!rows.length && html`<p class="muted">You haven't been added to a venue yet.</p>`}</section>`, { user: u });
  });
  /** On to the venue's own address, with a ticket that works once. */
  app.get("/open/:slug", async (req, reply) => {
    const u = await need(req, reply);
    const v = await mine(u, (req.params as any).slug);
    const state = (req.query as any).state;
    // Without a state the venue's address makes one first and comes back.
    if (typeof state !== "string" || !/^[\w-]{43}$/.test(state)) return reply.redirect(`${cfg.venueOrigin(v.slug)}/`);
    const ticket = await link("ticket", 1, { venue: v.id, user: u.id, session: u.session });
    return reply.header("cache-control", "no-store").redirect(`${cfg.venueOrigin(v.slug)}/_cloud/enter?ticket=${ticket}&state=${state}`);
  });

  app.get("/venues/:slug", async (req, reply) => {
    const u = await need(req, reply);
    const v = await mine(u, (req.params as any).slug, true);
    return venuePage(reply, u, v, (req.query as any).paid && !paidUp(v) ? html`<p class="note">Thanks. The payment is being confirmed, which can take a minute.</p>` : undefined);
  });
  const venuePage = async (reply: FastifyReply, u: Account, v: Venue & { online?: boolean }, note?: Html) => {
    const people = (await db.query("select u.id, u.name, u.email, m.role from members m join users u on u.id = m.user_id where m.venue_id = $1 order by m.role, u.name", [v.id])).rows;
    const log = (await db.query("select at, who, what, ok from activity where venue_id = $1 order by id desc limit 50", [v.id])).rows;
    const [text, tone] = billingText(v);
    const at = `/venues/${v.slug}`;
    return send(reply, v.name, html`${note}
      <section><h2>Connection</h2><p><span class="pill ${online(v) ? "ok" : "bad"}">${online(v) ? "Connected" : v.paired ? "Not connected" : "Not set up yet"}</span> ${v.last_seen && !online(v) && html`<span class="muted">Last seen ${when(v.last_seen)} Pacific</span>`} ${v.version && html`<span class="muted">Bluvu Control ${v.version}</span>`}</p>
        <form method="post" action="${at}/pair"><button class="${!v.paired && "go"}">${v.paired ? "Connect a different PC" : "Connect this venue"}</button></form>
        ${v.paired && html`<form method="post" action="${at}/unpair"><p class="muted">Or <button class="link">disconnect it</button>, so nobody can reach the panel from outside.</p></form>`}</section>
      <section><h2>Subscription</h2><p><span class="pill ${tone}">${text}</span></p>
        ${v.billing !== "free" && !v.disabled && (cfg.stripe
          ? html`<form method="post" action="${at}/${subscribed(v) ? "billing" : "subscribe"}"><button class="${!paidUp(v) && "go"}">${subscribed(v) ? "Card, invoices and cancelling" : "Start the subscription"}</button></form>`
          : html`<p class="muted">Payments aren't set up yet.</p>`)}</section>
      <section><h2>People</h2>${people.map((p) => html`<div class="row"><div>${p.name}<br><span class="muted">${p.email}</span></div>${p.id === u.id ? html`<span class="muted">${SHORT[p.role as Role]} (you)</span>`
          : html`<form method="post" action="${at}/people/${p.id}"><select name="role" aria-label="Role of ${p.name}">${Object.entries(SHORT).map(([k, t]) => k === p.role ? html`<option value="${k}" selected>${t}</option>` : html`<option value="${k}">${t}</option>`)}<option value="remove">Remove</option></select><button>Save</button></form>`}</div>`)}
        <h2 style="margin-top:18px">Invite somebody</h2><form method="post" action="${at}/invite"><label>Email<input name="email" type="email" required></label>
        <label>Role<select name="role">${(["staff", "viewer", "owner"] as Role[]).map((r) => html`<option value="${r}">${ROLE[r]}</option>`)}</select></label><button>Make an invitation</button></form></section>
      <section><h2>What was changed from outside</h2>${log.length ? html`<table><tr><th>When (Pacific)</th><th>Who</th><th>What</th></tr>${log.map((l) => html`<tr><td>${when(l.at)}</td><td>${l.who}</td><td>${l.what}${!l.ok && html` <span class="bad">(didn't work)</span>`}</td></tr>`)}</table>` : html`<p class="muted">Nothing yet. This keeps 90 days.</p>`}</section>`, { user: u });
  };

  app.post("/venues/:slug/pair", async (req, reply) => {
    const u = await need(req, reply);
    const v = await mine(u, (req.params as any).slug, true);
    await db.query("delete from links where venue_id = $1 and kind = 'pair'", [v.id]);
    const code = await link("pair", 15, { venue: v.id, user: u.id }, newCode());
    return venuePage(reply, u, v, html`<div class="note"><p>On the venue's PC, open Bluvu Control's admin, then <b>Remote control</b>, and type this code. It works once, for 15 minutes.</p><div class="code">${code}</div></div>`);
  });
  app.post("/venues/:slug/unpair", async (req, reply) => {
    const u = await need(req, reply);
    const v = await mine(u, (req.params as any).slug, true);
    await db.query("update venues set token = null, conn = null, pod = null where id = $1", [v.id]);
    await record(db, v.id, u.name, "disconnected the venue");
    return reply.redirect(`/venues/${v.slug}`, 303);
  });
  app.post("/venues/:slug/invite", async (req, reply) => {
    const u = await need(req, reply);
    const v = await mine(u, (req.params as any).slug, true);
    const f = form(req, { email: Email, role: RoleIn });
    const token = await link("invite", 7 * 1440, { venue: v.id, email: f.email, role: f.role });
    await record(db, v.id, u.name, `invited ${f.email} as ${SHORT[f.role].toLowerCase()}`);
    return venuePage(reply, u, v, html`<div class="note"><p>Send this link to ${f.email}. It works once, for 7 days. Whoever has it can join, so send it only to them.</p><p><b>${cfg.origin}/join/${token}</b></p></div>`);
  });
  app.post("/venues/:slug/people/:id", async (req, reply) => {
    const u = await need(req, reply);
    const v = await mine(u, (req.params as any).slug, true);
    const f = form(req, { role: z.enum(["owner", "staff", "viewer", "remove"]) });
    const id = z.string().uuid().parse((req.params as any).id);
    if (id === u.id) throw new Problem(400, "Another owner has to change your own role, so a venue always keeps one");
    const { rows } = await db.query(
      f.role === "remove" ? "delete from members m using users u where m.user_id = u.id and m.user_id = $1 and m.venue_id = $2 returning u.name"
        : "update members m set role = $3 from users u where m.user_id = u.id and m.user_id = $1 and m.venue_id = $2 returning u.name",
      f.role === "remove" ? [id, v.id] : [id, v.id, f.role]);
    if (rows[0]) await record(db, v.id, u.name, f.role === "remove" ? `removed ${rows[0].name}` : `made ${rows[0].name} ${SHORT[f.role as Role].toLowerCase()}`);
    return reply.redirect(`/venues/${v.slug}`, 303);
  });
  for (const [path, go] of [["subscribe", (v: Venue, u: User) => checkout(cfg, v, u.email)], ["billing", (v: Venue) => portal(cfg, v)]] as const) {
    app.post(`/venues/:slug/${path}`, async (req, reply) => {
      const u = await need(req, reply);
      return reply.redirect(await go(await mine(u, (req.params as any).slug, true), u), 303);
    });
  }

  // --- Blue Arc's own page: every venue --------------------------------------------------------

  const operator = async (req: FastifyRequest, reply: FastifyReply) => {
    const u = await need(req, reply);
    if (!u.operator) throw new Problem(404, "There's no such page");
    return u;
  };
  const operatorPage = async (reply: FastifyReply, u: Account, note?: Html) => {
    const { rows } = await db.query(`select ${VENUE}, ${ONLINE} from venues v order by v.name`);
    return send(reply, "All venues", html`${note}<section>${rows.map((v) => html`<div class="row"><div><b>${v.name}</b> <span class="muted">${v.slug}</span><br><span class="pill ${online(v) ? "ok" : "bad"}">${online(v) ? "Connected" : v.paired ? "Not connected" : "Not set up yet"}</span> <span class="pill ${billingText(v)[1]}">${billingText(v)[0]}</span></div>
      <form method="post" action="/operator/${v.slug}"><select name="do" aria-label="Change ${v.name}"><option value="invite">Invite an owner…</option>${v.billing === "free" ? html`<option value="charge">Needs a subscription</option>` : html`<option value="free">Free, no subscription</option>`}${v.disabled ? html`<option value="on">Turn on</option>` : html`<option value="off">Turn off</option>`}</select><input name="email" type="email" placeholder="owner's email" aria-label="Owner's email" style="width:170px;margin:0"><button>Go</button></form></div>`)}${!rows.length && html`<p class="muted">No venues yet.</p>`}</section>
      <section><h2>Add a venue</h2><form method="post" action="/operator"><label>Name<input name="name" required></label><label>Address: letters, digits and dashes<input name="slug" pattern="[a-z0-9][a-z0-9\\-]{1,38}[a-z0-9]" placeholder="pour-house" required></label><label>Owner's email<input name="email" type="email" required></label><button class="go">Add it</button></form></section>
      <section><h2>Somebody forgot their password</h2><form method="post" action="/operator-password"><label>Their email<input name="email" type="email" required></label><button>Make a new password link</button></form><p class="muted">Be sure it's really them who's asking.</p></section>`, { user: u });
  };
  const inviteNote = (email: string, token: string) => html`<div class="note"><p>Send this link to ${email}. It works once, for 7 days.</p><p><b>${cfg.origin}/join/${token}</b></p></div>`;
  app.get("/operator", async (req, reply) => operatorPage(reply, await operator(req, reply)));
  app.post("/operator", async (req, reply) => {
    const u = await operator(req, reply);
    const f = form(req, { name: Name, email: Email, slug: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/, "The address can have letters, digits and dashes, 3 to 40 of them") });
    if (RESERVED.includes(f.slug)) throw new Problem(400, "That address is kept for Bluvu itself");
    const { rows } = await db.query("insert into venues (slug, name) values ($1, $2) on conflict (slug) do nothing returning id", [f.slug, f.name]);
    if (!rows[0]) throw new Problem(409, "Another venue has that address");
    return operatorPage(reply, u, inviteNote(f.email, await link("invite", 7 * 1440, { venue: rows[0].id, email: f.email, role: "owner" })));
  });
  app.post("/operator/:slug", async (req, reply) => {
    const u = await operator(req, reply);
    const f = form(req, { do: z.enum(["invite", "free", "charge", "on", "off"]), email: z.string().optional() });
    const v = (await db.query("select id, stripe_subscription from venues where slug = $1", [(req.params as any).slug])).rows[0];
    if (!v) throw new Problem(404, "There's no such venue");
    if (f.do === "invite") {
      const email = form(req, { email: Email }).email;
      await record(db, v.id, `${u.name} (Bluvu)`, `invited ${email} as owner`);
      return operatorPage(reply, u, inviteNote(email, await link("invite", 7 * 1440, { venue: v.id, email, role: "owner" })));
    }
    await db.query({ free: "update venues set billing = 'free' where id = $1", charge: "update venues set billing = 'none' where id = $1", on: "update venues set disabled = false where id = $1", off: "update venues set disabled = true where id = $1" }[f.do], [v.id]);
    if (f.do === "charge" && v.stripe_subscription && cfg.stripe) await copy(cfg.stripe, db, v.stripe_subscription);
    await record(db, v.id, `${u.name} (Bluvu)`, { free: "made the venue free", charge: "made the venue need a subscription", on: "turned remote control on", off: "turned remote control off" }[f.do]);
    return reply.redirect("/operator", 303);
  });
  app.post("/operator-password", async (req, reply) => {
    const u = await operator(req, reply);
    const { email } = form(req, { email: Email });
    const { rows } = await db.query("select id from users where email = $1", [email]);
    if (!rows[0]) throw new Problem(404, "Nobody has an account with that address");
    const token = await link("reset", 1440, { user: rows[0].id });
    return operatorPage(reply, u, html`<div class="note"><p>Send this link to ${email}. It works once, for a day.</p><p><b>${cfg.origin}/password/${token}</b></p></div>`);
  });

  // --- For programs --------------------------------------------------------------------------------

  /** A venue's PC trades the code somebody typed there for its own key. */
  app.post("/api/pair", async (req) => {
    await limit(db, `pair|${addressOf(req.raw, cfg)}`, 10, 15);
    const f = form(req, { code: z.string().max(40), version: z.string().max(40).optional() });
    const { rows } = await db.query("delete from links l using venues v, users u where l.id = $1 and l.kind = 'pair' and l.expires_at > now() and v.id = l.venue_id and u.id = l.user_id returning v.id, v.name, v.slug, u.name as who", [hashOf(plainCode(f.code))]);
    if (!rows[0]) throw new Problem(400, "That code isn't right, or it's older than 15 minutes. Make a new one on the venue's page.");
    const token = newToken();
    await db.query("update venues set token = $2, conn = null, pod = null where id = $1", [rows[0].id, hashOf(token)]);
    await record(db, rows[0].id, rows[0].who, "connected the venue's PC");
    return { token, venue: rows[0].name, address: cfg.venueOrigin(rows[0].slug) };
  });
  app.post("/stripe/webhook", { config: { raw: true } }, async (req) => {
    await webhook(cfg, db, req.body as Buffer, req.headers["stripe-signature"] as string | undefined);
    return { ok: true };
  });
}

/** The answer has gone out already (a redirect to the sign-in page). */
class Sent extends Error {}

/** A link with which the first person at Blue Arc sets up their account. */
export async function operatorLink(cfg: Config, db: Db, email: string) {
  const address = Email.parse(email);
  const { rowCount } = await db.query("update users set operator = true where email = $1", [address]);
  if (rowCount) return `${address} has an account and is now an operator.`;
  const token = newToken();
  await db.query("insert into links (id, kind, email, role, expires_at) values ($1, 'invite', $2, 'operator', now() + interval '1 day')", [hashOf(token), address]);
  return `Open this within a day to set up the account:\n${cfg.origin}/join/${token}`;
}
