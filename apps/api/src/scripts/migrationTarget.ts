import { resolveSsl, type DatabaseSslConfig } from "../core/databaseSsl.js";
import { isPooledHost } from "../core/pooledHost.js";

export { isPooledHost };

/**
 * Which database a migration may run against, and over what kind of connection.
 *
 * `migrate.ts` serialises concurrent runs with `pg_advisory_lock`, which is a
 * **session-level** lock: Postgres releases it when the session ends, and it is
 * invisible to any other session. A transaction-mode pooler (Neon's pooled
 * endpoint is PgBouncer in transaction mode) hands a backend to whichever
 * transaction needs one next, so the lock can be taken on one backend and the
 * unlock issued on another — the lock is then never released, and a second
 * deploy can be told it holds exclusivity it does not have.
 *
 * Neon documents this directly: session-level advisory locks are not supported
 * on pooled connections, and schema migrations belong on a direct connection.
 * So migrations read `MIGRATION_DATABASE_URL` when it is set, then Neon's own
 * `DATABASE_URL_UNPOOLED` (which `neon env pull` writes next to the pooled
 * `DATABASE_URL`), and only then `DATABASE_URL`. A pooled hostname is refused
 * rather than quietly losing the guarantee. The lock and the checksum ledger are
 * unchanged.
 */

export type MigrationTarget = {
  /** Connection string migrations use. */
  url: string;
  /** Which variable it came from, so the log line says what was actually used. */
  source: "MIGRATION_DATABASE_URL" | "DATABASE_URL_UNPOOLED" | "DATABASE_URL";
  /** Host and database, for an audit line that carries no credentials. */
  host: string;
  database: string;
  /** `verify-full` | `encrypted-unverified` | `disabled`. */
  tls: "verify-full" | "encrypted-unverified" | "disabled";
  ssl: DatabaseSslConfig;
};

export function resolveMigrationTarget(
  env: NodeJS.ProcessEnv = process.env
): MigrationTarget {
  const explicit = env.MIGRATION_DATABASE_URL?.trim();
  // Neon ships both strings in one file: DATABASE_URL is pooled, and the unpooled
  // one is named for what migrations need. Reading it means `neon env pull` is
  // enough to migrate, with no variable renamed by hand.
  const unpooled = env.DATABASE_URL_UNPOOLED?.trim();
  const fallback = env.DATABASE_URL?.trim();
  const url = explicit || unpooled || fallback;
  const source = explicit
    ? "MIGRATION_DATABASE_URL"
    : unpooled
      ? "DATABASE_URL_UNPOOLED"
      : "DATABASE_URL";

  if (!url) {
    throw new Error(
      "MIGRATION_DATABASE_URL, DATABASE_URL_UNPOOLED or DATABASE_URL must be set to run migrations."
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${source} is not a valid connection URL.`);
  }

  if (isPooledHost(parsed.hostname)) {
    throw new Error(
      `Refusing to migrate over the pooled connection ${parsed.hostname}. ` +
        "Migrations hold a session-level advisory lock, and a transaction-mode " +
        "pooler can lose it between statements, so concurrent deploys would not " +
        "actually be serialised. Set MIGRATION_DATABASE_URL to the provider's " +
        "direct (unpooled) string — on Neon that is the same string without the " +
        "`-pooler` suffix — and keep the pooled string in DATABASE_URL."
    );
  }

  const ssl = resolveSsl({
    connectionString: url,
    ssl: env.DATABASE_SSL,
    caPath: env.DATABASE_SSL_CA,
  });

  return {
    url,
    source,
    host: parsed.hostname,
    database: decodeURIComponent(parsed.pathname.replace(/^\//, "")) || "(default)",
    tls:
      ssl === undefined
        ? "disabled"
        : ssl.rejectUnauthorized === false
          ? "encrypted-unverified"
          : "verify-full",
    ssl,
  };
}
