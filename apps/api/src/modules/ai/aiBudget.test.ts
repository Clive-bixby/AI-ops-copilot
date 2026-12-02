import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  AIBudgetExceededError,
  assertBudgetAvailable,
  budgetResetAt,
  chargeBudget,
  dailyBudgetLimit,
  setBudgetStoreForTests,
} from "./aiBudget.service.js";
import { inMemoryBudgetStore } from "../../test/budgetTestStore.js";

/**
 * The budget's decisions that can be made without a database.
 *
 * The atomic counter itself needs PostgreSQL to mean anything, and is covered by
 * `src/test/integration/aiBudget.itest.ts`. These cases cover the arithmetic and
 * the guards around it: a wrong default, a reset time in the local timezone, a
 * limit of zero that silently allows spending, or a store failure that lets a
 * request through would each be a real defect here.
 *
 * The counter is not switchable — there is no variable that turns it off — so
 * "counts and refuses correctly" is tested against an in-memory store.
 */

const MANAGED = ["AI_DAILY_BUDGET", "AI_EMBEDDING_DAILY_BUDGET"];
const original = new Map<string, string | undefined>();

beforeEach(() => {
  for (const name of MANAGED) {
    original.set(name, process.env[name]);
    delete process.env[name];
  }
});

afterEach(() => {
  for (const name of MANAGED) {
    const value = original.get(name);

    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }

  // Back to the real store: no case may leave one installed for the next file.
  setBudgetStoreForTests(null);
});

describe("daily budget configuration", () => {
  it("defaults to the published free-tier headroom", () => {
    assert.equal(dailyBudgetLimit("generation"), 300);
    assert.equal(dailyBudgetLimit("embedding"), 700);
  });

  it("reads its own variable per kind", () => {
    process.env.AI_DAILY_BUDGET = "42";
    process.env.AI_EMBEDDING_DAILY_BUDGET = "84";

    assert.equal(dailyBudgetLimit("generation"), 42);
    assert.equal(dailyBudgetLimit("embedding"), 84);
  });

  it("falls back rather than trusting an invalid limit", () => {
    process.env.AI_DAILY_BUDGET = "lots";

    assert.equal(dailyBudgetLimit("generation"), 300);
  });
});

describe("budget reset time", () => {
  it("is the next midnight UTC, not local midnight", () => {
    const reset = budgetResetAt(new Date("2026-12-02T10:00:00.000Z"));

    assert.equal(reset.toISOString(), "2026-12-03T00:00:00.000Z");
  });

  it("rolls over the month and the year", () => {
    const reset = budgetResetAt(new Date("2026-12-31T23:59:59.999Z"));

    assert.equal(reset.toISOString(), "2027-01-01T00:00:00.000Z");
  });

  it("is exactly one second away at 23:59:59", () => {
    const reset = budgetResetAt(new Date("2026-12-02T23:59:59.000Z"));

    assert.equal(reset.getTime() - new Date("2026-12-02T23:59:59.000Z").getTime(), 1000);
  });
});

describe("budget charge", () => {
  it("counts every call and refuses at the limit without counting further", async () => {
    process.env.AI_DAILY_BUDGET = "2";

    const store = inMemoryBudgetStore();
    setBudgetStoreForTests(store);

    assert.equal((await chargeBudget("generation")).used, 1);
    assert.equal((await chargeBudget("generation")).used, 2);

    const error = await chargeBudget("generation").then(
      () => null,
      (reason: unknown) => reason
    );

    assert.ok(error instanceof AIBudgetExceededError);
    assert.equal(error.kind, "generation");
    assert.equal(error.limit, 2);
    // A refused request must not push the counter past its own limit.
    assert.equal(store.counts.generation, 2);
  });

  it("gives a client a real time to retry at", async () => {
    process.env.AI_DAILY_BUDGET = "1";

    setBudgetStoreForTests(inMemoryBudgetStore({ generation: 1 }));

    const error = await chargeBudget("generation").then(
      () => null,
      (reason: unknown) => reason
    );

    assert.ok(error instanceof AIBudgetExceededError);
    assert.equal(error.resetAt.toISOString(), budgetResetAt().toISOString());
    assert.ok(error.retryAfterSeconds >= 1);
    assert.match(error.message, /daily AI generation budget is spent/);
    assert.match(error.message, /resets at/);
  });

  it("refuses when the counter cannot be incremented, rather than allowing", async () => {
    setBudgetStoreForTests({
      async charge() {
        throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
      },
      async peek() {
        return 0;
      },
    });

    // Failing closed is the whole design: an unreachable counter is not a
    // permission to call the provider.
    await assert.rejects(() => chargeBudget("generation"), /ECONNREFUSED/);
  });

  it("refuses a zero limit without querying", async () => {
    process.env.AI_DAILY_BUDGET = "0";

    const store = inMemoryBudgetStore();
    setBudgetStoreForTests(store);

    const error = await chargeBudget("generation").then(
      () => null,
      (reason: unknown) => reason
    );

    assert.ok(error instanceof AIBudgetExceededError);
    assert.equal(error.used, 0);
    assert.equal(error.limit, 0);
    assert.equal(store.attempted.length, 0);
  });
});

describe("budget peek", () => {
  it("refuses a full day without counting anything", async () => {
    process.env.AI_EMBEDDING_DAILY_BUDGET = "1";

    const store = inMemoryBudgetStore({ embedding: 1 });
    setBudgetStoreForTests(store);

    const error = await assertBudgetAvailable("embedding").then(
      () => null,
      (reason: unknown) => reason
    );

    assert.ok(error instanceof AIBudgetExceededError);
    assert.equal(error.kind, "embedding");
    assert.equal(error.used, 1);
    // The peek is a read: the upload it refuses must leave the counters alone.
    assert.equal(store.counts.embedding, 1);
    assert.equal(store.attempted.length, 0);
  });

  it("allows a day that is not full, and counts nothing", async () => {
    process.env.AI_EMBEDDING_DAILY_BUDGET = "2";

    const store = inMemoryBudgetStore({ embedding: 1 });
    setBudgetStoreForTests(store);

    await assertBudgetAvailable("embedding");

    assert.equal(store.counts.embedding, 1);
  });
});
