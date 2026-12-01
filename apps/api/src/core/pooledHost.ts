/**
 * Does this hostname point at a connection pooler rather than Postgres itself?
 *
 * Neon's convention is a `-pooler` suffix on the endpoint hostname, and PgBouncer
 * deployments generally say `pooler` somewhere in the name. Two places need to
 * know, for different reasons:
 *
 * - migrations (`scripts/migrationTarget.ts`) refuse a pooled host, because a
 *   session-level advisory lock is invisible to a transaction-mode pooler;
 * - the connection pool (`core/db.ts`) must not send a startup `options`
 *   parameter to one, because Neon's pooler rejects it with `08P01` and every
 *   connection fails.
 *
 * It is one regex in one place so the two cannot drift apart.
 */
const POOLED_HOST = /(^|[.-])pooler([.-]|$)/i;

export function isPooledHost(hostname: string): boolean {
  return POOLED_HOST.test(hostname);
}
