# Bluvu Cloud

Remote control of venues that run Bluvu Control: owners and staff sign in from anywhere and use the same touch panel. Offered as a paid monthly feature.

```
 phone ──https──▶ load balancer ─▶ any copy ──▶ the copy that holds ◀──one connection, opened by the venue── Bluvu Control
                  (Traefik)        of this       the venue's line                                            (the bar's PC)
                                   service  └──▶ PostgreSQL: accounts, venues, who may do what, activity
```

- **Control stays in the venue.** Only it can reach the TVs, and the panel there works without the internet. The PC calls out, so the router needs no open port.
- **Copies are interchangeable.** Each venue's connection lands on some copy; the `venues` table says which. A request that lands on another copy is passed on directly. Adding, removing or losing copies only makes venues reconnect, which takes a second or two, and requests wait for that.
- **Each venue has its own address** (`<venue>.remote.bluvu.video`), cookie and session. Its pages come from the venue's own PC, so nothing on one venue's address can act on another venue or on the account pages.

## What can be reached from outside

Only the touch panel and its buttons: the list is in [`src/cloud/protocol.ts`](../src/cloud/protocol.ts), checked by the cloud and again by the venue's PC. The admin, the site file, device logs and wall PC links stay inside. Device addresses and keys are taken out of the panel's layout before it leaves the venue.

Roles: **owner** (controls, people, payment, connecting the PC), **staff** (controls), **viewer** (looks only). Removing somebody takes effect in about 5 seconds, 20 for a panel that's already open. Everything pressed from outside is recorded with a name for 90 days.

## Connecting a venue

1. The operator (Blue Arc) opens **All venues**, adds the venue and sends its owner the link.
2. The owner opens **Manage → Connect this venue** and gets a code that lasts 15 minutes.
3. On the venue's PC: Bluvu Control's admin → **Remote control** → type the code.

This service sends no email yet: invitation and password links are shown on the page to be sent by hand.

## Subscription

Through Stripe's own pages, so no card details come here. A venue works while its subscription is active or in a trial, and for 14 days after a payment fails; then remote control pauses, and nothing in the venue changes. The operator can mark a venue free. Set `STRIPE_KEY`, `STRIPE_PRICE` (a monthly price) and `STRIPE_WEBHOOK_SECRET`, and point a Stripe webhook at `/stripe/webhook` for `checkout.session.completed` and `customer.subscription.*`.

## Trying it, and tests

```bash
cloud/k8s/local/try.sh you@example.com     # a small Kubernetes on this computer: http://remote.localhost:8088
docker run -d -p 127.0.0.1:55432:5432 -e POSTGRES_PASSWORD=test -e POSTGRES_DB=bluvu postgres:17-alpine
cd cloud && npm ci && npm run typecheck && npm test      # three copies, a real Bluvu Control with simulated TVs, a pretend Stripe
npx tsx test/load.ts                       # hundreds of pretend venues against a test cluster; see the top of the file
```

`remote.localhost` works in Chrome and Firefox as it is. A Bluvu Control on the same computer may need `127.0.0.1 remote.localhost` in its hosts file.

## Production

Everything is in [`k8s/`](k8s): `base` (the service, its autoscaler from 2 to 5 copies, network rules, ingress) and `production` (address, certificate, secrets).

1. A Kubernetes cluster with [Traefik](https://traefik.io) and [cert-manager](https://cert-manager.io), and a `ClusterIssuer` named `letsencrypt-dns` for the DNS provider: the wildcard certificate can only be issued through DNS.
2. A managed PostgreSQL with backups. It must allow `DATABASE_CONNECTIONS` × the most copies, plus one more copy's worth during updates (24 as set here).
3. DNS: `remote.bluvu.video` and `*.remote.bluvu.video` to the load balancer.
4. `docker build -f cloud/Dockerfile -t ghcr.io/vlad907/bluvu-cloud:0.1.0 .` from the top of the repository, and push it.
5. Copy `k8s/production/secret.example.env` to `secret.env`, fill it in, and `kubectl apply -k cloud/k8s/production`.
6. `kubectl -n bluvu-cloud exec deploy/bluvu-cloud -- node server.mjs operator you@example.com` prints the link for the first account.

`PROXY_HOPS` is how many proxies add to `X-Forwarded-For` before this service; the limits on password guessing use it. Keep the caller's address at the load balancer (`externalTrafficPolicy: Local`, or the provider's proxy protocol), or everybody shares one limit.

Port 8081 (`/healthz`, `/readyz`, `/metrics`, and the copies talking to each other) must never be public.
