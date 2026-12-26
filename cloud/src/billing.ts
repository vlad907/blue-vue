import { createHmac, timingSafeEqual } from "node:crypto";
import { Problem, type Venue } from "./access.ts";
import type { Config } from "./config.ts";
import type { Db } from "./db.ts";

// The monthly subscription, through Stripe's own pages: this service never sees a card. What Stripe
// says about a subscription is copied to the venue; paidUp() in access.ts decides what that allows.

type Stripe = NonNullable<Config["stripe"]>;

async function call(s: Stripe, method: "GET" | "POST", path: string, form?: Record<string, string>) {
  const res = await fetch(`${s.url}/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${s.key}`, ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
    body: form && new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => {
    throw new Problem(502, "The payment service can't be reached. Try again in a moment.");
  });
  const data = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) {
    console.error(`[billing] ${method} ${path}: ${res.status} ${data.error?.message ?? ""}`);
    throw new Problem(502, "The payment service refused that. Nothing was charged.");
  }
  return data;
}

/** A subscription that still exists, paid or not. It's changed on Stripe's page rather than started again. */
export const subscribed = (v: Venue) => !!v.stripe_customer && ["active", "trialing", "past_due", "unpaid", "paused"].includes(v.billing);

/** Stripe's page for starting the subscription. */
export async function checkout(cfg: Config, venue: Venue, email: string): Promise<string> {
  const s = cfg.stripe;
  if (!s) throw new Problem(409, "Payments aren't set up yet");
  if (subscribed(venue)) throw new Problem(409, "This venue already has a subscription");
  const back = `${cfg.origin}/venues/${venue.slug}`;
  const session = await call(s, "POST", "/checkout/sessions", {
    mode: "subscription",
    "line_items[0][price]": s.price,
    "line_items[0][quantity]": "1",
    client_reference_id: venue.id,
    "subscription_data[metadata][venue]": venue.id,
    ...(venue.stripe_customer ? { customer: venue.stripe_customer } : { customer_email: email }),
    success_url: `${back}?paid=1`,
    cancel_url: back,
  });
  return session.url;
}

/** Stripe's page for changing the card, seeing invoices, and cancelling. */
export async function portal(cfg: Config, venue: Venue): Promise<string> {
  if (!cfg.stripe || !venue.stripe_customer) throw new Problem(409, "This venue has no subscription yet");
  return (await call(cfg.stripe, "POST", "/billing_portal/sessions", { customer: venue.stripe_customer, return_url: `${cfg.origin}/venues/${venue.slug}` })).url;
}

export function signed(secret: string, body: Buffer, header: string | undefined, now = Date.now()) {
  const parts = (header ?? "").split(",").map((p) => p.split("=", 2) as [string, string]);
  const t = parts.find(([k]) => k === "t")?.[1];
  if (!t || !(Math.abs(now / 1000 - Number(t)) < 300)) return false;
  const want = createHmac("sha256", secret).update(`${t}.`).update(body).digest();
  return parts.some(([k, v]) => {
    const got = k === "v1" ? Buffer.from(v ?? "", "hex") : Buffer.alloc(0);
    return got.length === want.length && timingSafeEqual(got, want);
  });
}

/**
 * Something changed at Stripe. Messages can come late, twice or out of order, so the message only
 * says which subscription to ask about; what counts is what Stripe answers now.
 */
export async function webhook(cfg: Config, db: Db, body: Buffer, signature: string | undefined) {
  const s = cfg.stripe;
  if (!s) throw new Problem(404, "Payments aren't set up");
  if (!signed(s.webhookSecret, body, signature)) throw new Problem(400, "Bad signature");
  const event = JSON.parse(String(body)) as { type: string; data: { object: any } };
  const o = event.data.object;
  const id = event.type.startsWith("customer.subscription.") ? o.id : event.type === "checkout.session.completed" ? o.subscription : undefined;
  if (typeof id !== "string" || !/^sub_\w+$/.test(id)) return;
  await copy(s, db, id);
}

/** Brings the venue in line with its subscription as Stripe has it now. */
export async function copy(s: Stripe, db: Db, id: string) {
  const sub = await call(s, "GET", `/subscriptions/${id}`);
  const venue = sub.metadata?.venue;
  if (!/^[0-9a-f-]{36}$/.test(venue ?? "")) return console.error(`[billing] ${id} names no venue`);
  // An old, ended subscription must not switch off the one that replaced it. "free" was set by hand and stays.
  await db.query(
    `update venues set stripe_customer = $2, stripe_subscription = $3,
       billing = case when billing = 'free' then 'free' else $4 end,
       past_due_since = case when $4 = 'past_due' then coalesce(past_due_since, now()) end
     where id = $1 and (stripe_subscription is null or stripe_subscription = $3 or $4 in ('active', 'trialing'))`,
    [venue, String(sub.customer), id, String(sub.status)],
  );
}
