import { hostname } from "node:os";
import { z } from "zod";

const Env = z.object({
  /** Where people sign in, e.g. https://remote.bluvu.video. Each venue's panel is at <venue>.<that name>. */
  PUBLIC_URL: z.string().url(),
  DATABASE_URL: z.string().min(1),
  /** Shared by the copies of this service, so they accept each other's requests. */
  INTERNAL_SECRET: z.string().min(32, "INTERNAL_SECRET needs at least 32 characters"),
  PORT: z.coerce.number().default(8080),
  INTERNAL_PORT: z.coerce.number().default(8081),
  /** How the other copies reach this one. In Kubernetes: the pod's own address. */
  POD_ADDRESS: z.string().default(hostname()),
  /** Load balancers in front that add to X-Forwarded-For. 0: none, use the caller's own address. */
  PROXY_HOPS: z.coerce.number().int().min(0).default(0),
  DATABASE_CONNECTIONS: z.coerce.number().int().min(1).default(5),
  STRIPE_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  STRIPE_PRICE: z.string().optional(),
  STRIPE_URL: z.string().url().default("https://api.stripe.com"),
});

export type Config = ReturnType<typeof loadConfig>;

export function loadConfig(env: Record<string, string | undefined> = process.env) {
  // An empty value in a manifest means "not set".
  const e = Env.parse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== "")));
  const url = new URL(e.PUBLIC_URL);
  const secure = url.protocol === "https:";
  if (!secure && !/(^|\.)localhost$/.test(url.hostname)) throw new Error("PUBLIC_URL must start with https:// (http is only for localhost)");
  const stripe = e.STRIPE_KEY && e.STRIPE_WEBHOOK_SECRET && e.STRIPE_PRICE
    ? { key: e.STRIPE_KEY, webhookSecret: e.STRIPE_WEBHOOK_SECRET, price: e.STRIPE_PRICE, url: e.STRIPE_URL }
    : undefined;
  if (e.STRIPE_KEY && !stripe) throw new Error("Stripe needs STRIPE_KEY, STRIPE_WEBHOOK_SECRET and STRIPE_PRICE together");
  return {
    origin: url.origin,
    host: url.host, // with the port, if it has one
    secure,
    databaseUrl: e.DATABASE_URL,
    databaseConnections: e.DATABASE_CONNECTIONS,
    secret: e.INTERNAL_SECRET,
    port: e.PORT,
    internalPort: e.INTERNAL_PORT,
    podAddress: e.POD_ADDRESS,
    proxyHops: e.PROXY_HOPS,
    stripe,
    venueOrigin: (slug: string) => `${url.protocol}//${slug}.${url.host}`,
  };
}

export const VERSION = process.env.BUILD_VERSION ?? "dev";
