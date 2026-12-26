import pg from "pg";

const MIGRATIONS = [
  `
  create table users (
    id uuid primary key default gen_random_uuid(),
    email text not null unique check (email = lower(email)),
    name text not null,
    password text not null,
    operator boolean not null default false,
    created_at timestamptz not null default now()
  );
  create table venues (
    id uuid primary key default gen_random_uuid(),
    slug text not null unique,
    name text not null,
    disabled boolean not null default false,
    token bytea unique,
    -- Which copy of this service holds the venue's connection.
    pod text,
    conn uuid,
    connected_at timestamptz,
    last_seen timestamptz,
    version text,
    billing text not null default 'none',
    past_due_since timestamptz,
    stripe_customer text unique,
    stripe_subscription text,
    created_at timestamptz not null default now()
  );
  create table members (
    user_id uuid not null references users on delete cascade,
    venue_id uuid not null references venues on delete cascade,
    role text not null check (role in ('owner', 'staff', 'viewer')),
    primary key (user_id, venue_id)
  );
  create index on members (venue_id);
  create table sessions (
    id bytea primary key,
    user_id uuid not null references users on delete cascade,
    -- A venue's own session ends with the sign-in it came from.
    parent bytea references sessions on delete cascade,
    venue_id uuid references venues on delete cascade,
    expires_at timestamptz not null
  );
  create index on sessions (user_id);
  create index on sessions (parent);
  create index on sessions (expires_at);
  -- Things that work once and not for long: invitations, password links, pairing codes, and the hop to a venue's address.
  create table links (
    id bytea primary key,
    kind text not null,
    venue_id uuid references venues on delete cascade,
    user_id uuid references users on delete cascade,
    session bytea references sessions on delete cascade,
    email text,
    role text,
    expires_at timestamptz not null
  );
  create index on links (expires_at);
  create table throttle (
    key text primary key,
    count int not null,
    resets_at timestamptz not null
  );
  create table activity (
    id bigint generated always as identity primary key,
    venue_id uuid not null references venues on delete cascade,
    at timestamptz not null default now(),
    who text not null,
    what text not null,
    ok boolean not null default true
  );
  create index on activity (venue_id, id desc);
  create index on activity (at);
  `,
];

export type Db = pg.Pool;

export async function openDb(url: string, connections: number): Promise<Db> {
  const db = new pg.Pool({ connectionString: url, max: connections, connectionTimeoutMillis: 5000, statement_timeout: 10_000 });
  db.on("error", (err) => console.error(`[db] ${err.message}`)); // an idle connection dropped; the pool makes another
  return db;
}

/** Brings the tables up to date. Copies starting together take turns. */
export async function migrate(db: Db) {
  const c = await db.connect();
  try {
    await c.query("select pg_advisory_lock(727101)");
    await c.query("create table if not exists schema_version (version int not null)");
    const at: number = (await c.query("select coalesce(max(version), 0) v from schema_version")).rows[0].v;
    for (let v = at; v < MIGRATIONS.length; v++) {
      await c.query("begin");
      try {
        await c.query(MIGRATIONS[v]);
        await c.query("insert into schema_version values ($1)", [v + 1]);
        await c.query("commit");
      } catch (err) {
        await c.query("rollback");
        throw err;
      }
    }
  } finally {
    await c.query("select pg_advisory_unlock(727101)").catch(() => {});
    c.release();
  }
}

/** Clears out what has expired. Any copy may do it; doing it twice does no harm. */
export async function tidy(db: Db) {
  await db.query("delete from links where expires_at < now() - interval '1 day'");
  await db.query("delete from sessions where expires_at < now()");
  await db.query("delete from throttle where resets_at < now()");
  await db.query("delete from activity where at < now() - interval '90 days'");
}
