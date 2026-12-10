import { PrismaPg } from "@prisma/adapter-pg";

/**
 * Pool settings read from the `DATABASE_URL` query string, using Prisma's
 * conventional parameter names so the same URL works for the Prisma CLI:
 *
 * | Param             | Unit    | Pool option               | Default when absent |
 * | ----------------- | ------- | ------------------------- | ------------------- |
 * | `connection_limit`| count   | `max`                     | 10                  |
 * | `pool_timeout`    | seconds | `connectionTimeoutMillis` | 10 s                |
 * | `connect_timeout` | seconds | (none, see below)         |                     |
 * | `schema`          | name    | the adapter's `schema`    | `public`            |
 *
 * node-postgres has one timeout for getting a connection, whether that means waiting for a
 * free one or opening a new one, so `pool_timeout` bounds both. `connect_timeout` is validated
 * and otherwise left to the Prisma CLI, which reads it from the same URL.
 *
 * The pool is elastic: it opens connections on demand up to `connection_limit` and closes
 * those left idle for `IDLE_TIMEOUT_MS`. Per-environment values are documented in
 * `caching.md` ("Database pool").
 *
 * Everything else in the query string (`sslmode` and friends) is passed on to the driver.
 */
const DEFAULT_POOL_TIMEOUT_S = 10;
/** Long enough that an ordinary pause between page loads does not cost a new connection */
const IDLE_TIMEOUT_MS = 5 * 60 * 1000;

/** Parameters meant for Prisma rather than for the driver; never handed to node-postgres */
const PRISMA_PARAMS = ["connection_limit", "pool_timeout", "connect_timeout", "schema"] as const;

function readPoolParam(url: URL, name: string): number | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`DATABASE_URL parameter "${name}" must be a positive integer, got "${raw}"`);
  }
  return value;
}

export function makePostgresAdapter(connectionURL: string): { adapter: PrismaPg } {
  if (!connectionURL || connectionURL.trim().length === 0) throw new Error("Connection URL is required");

  const url = new URL(connectionURL);
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    // Never echo the URL itself, it carries the password
    throw new Error(`DATABASE_URL must be a postgresql:// URL, got the scheme "${url.protocol}//"`);
  }

  const connectionLimit = readPoolParam(url, "connection_limit");
  const poolTimeout = readPoolParam(url, "pool_timeout") ?? DEFAULT_POOL_TIMEOUT_S;
  readPoolParam(url, "connect_timeout");
  const schema = url.searchParams.get("schema") ?? undefined;

  for (const name of PRISMA_PARAMS) url.searchParams.delete(name);

  return {
    adapter: new PrismaPg(
      {
        connectionString: url.toString(),
        ...(connectionLimit !== undefined ? { max: connectionLimit } : {}),
        connectionTimeoutMillis: poolTimeout * 1000,
        idleTimeoutMillis: IDLE_TIMEOUT_MS,
      },
      {
        ...(schema ? { schema } : {}),
        // A pooled connection that dies while idle (database restart, network drop) is replaced
        // on next use; say so instead of staying silent
        onPoolError: (error) => { console.warn(`Database pool: idle connection lost (${error.message})`); },
      },
    ),
  };
}
