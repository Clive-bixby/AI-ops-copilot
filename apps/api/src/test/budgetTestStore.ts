import type { BudgetKind, BudgetStore } from "../modules/ai/aiBudget.service.js";

/**
 * An in-memory `BudgetStore` for unit tests.
 *
 * A unit test of a provider or of a prompt has no database, but it does import a
 * call site that charges the daily budget. `setBudgetStoreForTests` lets such a
 * test keep the charge — and therefore the real control flow, including the 429
 * path — while counting somewhere that exists. It is deliberately *not* a way to
 * turn the budget off: the counters still run and can still refuse.
 *
 * The counting rules match Postgres's: a charge at the limit returns null and
 * does not increment, so an over-limit call is refused exactly as in production.
 */
export type InMemoryBudgetStore = BudgetStore & {
  readonly counts: Record<BudgetKind, number>;
  /** Every charge that was attempted, in order, refused ones included. */
  readonly attempted: BudgetKind[];
};

export function inMemoryBudgetStore(
  initial: Partial<Record<BudgetKind, number>> = {}
): InMemoryBudgetStore {
  const counts: Record<BudgetKind, number> = {
    generation: initial.generation ?? 0,
    embedding: initial.embedding ?? 0,
  };
  const attempted: BudgetKind[] = [];

  return {
    counts,
    attempted,
    async charge(kind, _day, limit) {
      attempted.push(kind);

      if (counts[kind] >= limit) return null;

      counts[kind] += 1;

      return counts[kind];
    },
    async peek(kind) {
      return counts[kind];
    },
  };
}
