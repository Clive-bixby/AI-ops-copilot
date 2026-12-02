import { envInt } from "../../config/env.js";

/**
 * Project-wide daily AI budget.
 *
 * Two counters, because the provider charges two quotas: generation requests and
 * embedding requests. Both are per **project**, so the budget is global — every
 * organization, every user and every process shares it. The per-IP limiters stay
 * exactly as they were; this is the layer they cannot provide, because a bucket
 * held in one process is not a budget for a deployment.
 *
 * The charge happens *before* the provider call and is never refunded: a
 * timeout, a malformed response or a retry still spends the provider's quota.
 *
 * Chosen limits, from the free tier's published daily ceilings:
 *
 *   AI_DAILY_BUDGET            300  of 500 generation requests/day
 *   AI_EMBEDDING_DAILY_BUDGET  700  of ~1000 embedding requests/day
 *
 * The headroom is deliberate: the demo seed asks six questions on every deploy,
 * retries cost requests, and a budget that equals the ceiling turns the last
 * visitor of the day into an unexplained provider 429 instead of an explained
 * 429 from us.
 */

export type BudgetKind = "generation" | "embedding";

/** Fixed per kind. Never built from input, so it is safe in SQL. */
const COLUMNS: Record<BudgetKind, "generation_count" | "embedding_count"> = {
  generation: "generation_count",
  embedding: "embedding_count",
};

const LIMITS: Record<BudgetKind, { variable: string; fallback: number }> = {
  generation: { variable: "AI_DAILY_BUDGET", fallback: 300 },
  embedding: { variable: "AI_EMBEDDING_DAILY_BUDGET", fallback: 700 },
};

export type BudgetCharge = {
  kind: BudgetKind;
  used: number;
  limit: number;
  resetAt: Date;
};

/**
 * The budget is spent.
 *
 * A distinct class, not a provider error: the provider did nothing wrong, and
 * this must answer 429 with a reset time rather than 502. `errorMiddleware` maps
 * it, including the `Retry-After` header.
 */
export class AIBudgetExceededError extends Error {
  constructor(
    readonly kind: BudgetKind,
    readonly used: number,
    readonly limit: number,
    readonly resetAt: Date
  ) {
    super(
      `The daily AI ${kind} budget is spent (${used} of ${limit} used since 00:00 UTC). ` +
        `It resets at ${resetAt.toISOString()}.`
    );

    this.name = "AIBudgetExceededError";
  }

  /** Whole seconds until the counters reset; always at least one. */
  get retryAfterSeconds(): number {
    return Math.max(1, Math.ceil((this.resetAt.getTime() - Date.now()) / 1000));
  }
}

/**
 * Where the counters live.
 *
 * An interface rather than a direct query so a unit test can look at the
 * decision without a database. The application itself never supplies one: the
 * default below is the only store a running API can reach, and no environment
 * variable selects an alternative — there is no switch that turns the budget
 * off, by configuration or otherwise.
 */
export type BudgetStore = {
  /** Count one request; the new total, or null once the limit is reached. */
  charge(kind: BudgetKind, day: string, limit: number): Promise<number | null>;
  /** Requests counted for the day so far; 0 when nothing has been charged. */
  peek(kind: BudgetKind, day: string): Promise<number>;
};

const postgresStore: BudgetStore = {
  /**
   * Spend one unit, atomically.
   *
   * One statement decides and counts: the insert creates today's row, the
   * conflict branch increments only while under the limit, and an empty result
   * means the budget is spent. Two concurrent requests cannot both read
   * "19 of 20" and both proceed, which is what a read-then-write counter would
   * allow.
   */
  async charge(kind, day, limit) {
    const column = COLUMNS[kind];
    // Imported here, not at module load: the budget must not create a pool in a
    // process, or a test, that never charges anything.
    const { pool: database } = await import("../../core/db.js");
    const result = await database.query<{ used: number }>(
      `INSERT INTO ai_budget_daily (day, ${column}) VALUES ($1::date, 1)
       ON CONFLICT (day) DO UPDATE
          SET ${column} = ai_budget_daily.${column} + 1,
              updated_at = NOW()
        WHERE ai_budget_daily.${column} < $2
       RETURNING ${column} AS used`,
      [day, limit]
    );

    return result.rows[0]?.used ?? null;
  },

  async peek(kind, day) {
    const column = COLUMNS[kind];
    const { pool: database } = await import("../../core/db.js");
    const result = await database.query<{ used: number }>(
      `SELECT ${column} AS used FROM ai_budget_daily WHERE day = $1::date`,
      [day]
    );

    return result.rows[0]?.used ?? 0;
  },
};

let store: BudgetStore = postgresStore;

/**
 * Point the counter at another store, or at `null` for the real one.
 *
 * **Tests only.** Nothing in the application calls this, and no environment
 * variable reaches it: a deployment has exactly one behaviour, which is that the
 * counters are Postgres and a failure to charge refuses the request. Unit tests
 * import call sites that charge but have no database, so they install the
 * in-memory store from `src/test/budgetTestStore.ts`.
 */
export function setBudgetStoreForTests(replacement: BudgetStore | null): void {
  store = replacement ?? postgresStore;
}

/** Configured limit for a kind. An invalid value falls back to the default. */
export function dailyBudgetLimit(kind: BudgetKind): number {
  const { variable, fallback } = LIMITS[kind];

  return envInt(variable, fallback);
}

/**
 * The moment the counters reset: the next midnight UTC.
 *
 * UTC on purpose. The provider's own reset is midnight Pacific, so this is
 * slightly early rather than late — the budget cannot outlive the quota it is
 * protecting, even across a daylight-saving change.
 */
export function budgetResetAt(now: Date = new Date()): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)
  );
}

function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/**
 * Spend one unit of a budget, atomically.
 *
 * Throws `AIBudgetExceededError` when spent, and lets a store failure propagate:
 * failing closed is the point. If the counter cannot be incremented, the
 * provider is not called.
 */
export async function chargeBudget(
  kind: BudgetKind,
  options: { now?: Date } = {}
): Promise<BudgetCharge> {
  const limit = dailyBudgetLimit(kind);
  const now = options.now ?? new Date();
  const resetAt = budgetResetAt(now);

  // A misconfigured limit of zero would refuse every request, which is
  // indistinguishable from a bug. Refuse explicitly, without querying.
  if (limit <= 0) {
    throw new AIBudgetExceededError(kind, 0, limit, resetAt);
  }

  const used = await store.charge(kind, utcDay(now), limit);

  if (used === null) {
    throw new AIBudgetExceededError(kind, limit, limit, resetAt);
  }

  return { kind, used, limit, resetAt };
}

/**
 * Refuse before spending anything — used by the upload route, which enqueues
 * embedding work without performing it.
 *
 * A read, not a charge: the counters are incremented where the requests are
 * actually made, so a peek here cannot double-count a document that also runs
 * through the ingestion path.
 */
export async function assertBudgetAvailable(kind: BudgetKind): Promise<void> {
  const limit = dailyBudgetLimit(kind);
  const now = new Date();
  const resetAt = budgetResetAt(now);

  if (limit <= 0) {
    throw new AIBudgetExceededError(kind, 0, limit, resetAt);
  }

  const used = await store.peek(kind, utcDay(now));

  if (used >= limit) {
    throw new AIBudgetExceededError(kind, used, limit, resetAt);
  }
}
