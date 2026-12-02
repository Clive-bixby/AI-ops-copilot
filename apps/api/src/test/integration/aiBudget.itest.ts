import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import {
  AIBudgetExceededError,
  budgetResetAt,
  chargeBudget,
} from "../../modules/ai/aiBudget.service.js";
import {
  addMembership,
  createOrganization,
  createUser,
  getPool,
  resetDatabase,
  setupTestDatabase,
  startServer,
  tokenFor,
} from "./harness.js";

/**
 * The daily AI budget against a real database.
 *
 * Three properties cannot be tested with a fake: that one statement both decides
 * and counts (so a burst cannot overshoot the limit), that the counter is a
 * single project-wide row rather than a per-tenant one, and that an exhausted
 * budget answers 429 *before* any provider work is attempted.
 */

const LIMIT = 20;

async function budgetRow(day: string): Promise<{ generation: number; embedding: number }> {
  const result = await getPool().query<{ generation: number; embedding: number }>(
    `SELECT generation_count AS generation, embedding_count AS embedding
       FROM ai_budget_daily WHERE day = $1::date`,
    [day]
  );

  return result.rows[0] ?? { generation: 0, embedding: 0 };
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

describe("daily AI budget", () => {
  before(async () => {
    await setupTestDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    process.env.AI_DAILY_BUDGET = String(LIMIT);
    process.env.AI_EMBEDDING_DAILY_BUDGET = String(LIMIT);
  });

  after(async () => {
    delete process.env.AI_DAILY_BUDGET;
    delete process.env.AI_EMBEDDING_DAILY_BUDGET;
    await resetDatabase();
  });

  it("admits exactly the limit when 25 charges arrive at once", async () => {
    const settled = await Promise.allSettled(
      Array.from({ length: 25 }, () => chargeBudget("generation"))
    );

    const admitted = settled.filter((item) => item.status === "fulfilled").length;
    const refused = settled.filter((item) => item.status === "rejected");

    // A read-then-write counter would admit more than 20 here.
    assert.equal(admitted, LIMIT);
    assert.equal(refused.length, 25 - LIMIT);

    for (const item of refused) {
      const reason = (item as PromiseRejectedResult).reason;
      assert.ok(reason instanceof AIBudgetExceededError, "refusal is not a budget error");
      assert.equal(reason.kind, "generation");
      assert.equal(reason.limit, LIMIT);
      assert.ok(reason.retryAfterSeconds >= 1);
      assert.ok(
        Math.abs(reason.resetAt.getTime() - budgetResetAt().getTime()) < 2_000,
        "the refusal does not name the next reset"
      );
    }

    assert.equal((await budgetRow(today())).generation, LIMIT);
  });

  it("keeps one row per day, shared by every tenant", async () => {
    const first = await createOrganization("First Tenant");
    const second = await createOrganization("Second Tenant");
    assert.notEqual(first, second);

    await chargeBudget("generation");
    await chargeBudget("embedding");

    const rows = await getPool().query<{ rows: number; generation: number }>(
      "SELECT count(*)::int AS rows, max(generation_count)::int AS generation FROM ai_budget_daily"
    );

    assert.equal(rows.rows[0]!.rows, 1);
    assert.equal(rows.rows[0]!.generation, 1);
    assert.equal((await budgetRow(today())).embedding, 1);
  });

  it("starts a new day at zero", async () => {
    await chargeBudget("generation");
    await chargeBudget("generation", { now: new Date("2026-01-02T10:00:00.000Z") });

    assert.equal((await budgetRow("2026-01-02")).generation, 1);
    assert.equal((await budgetRow(today())).generation, 1);
    assert.notEqual(today(), "2026-01-02");
  });

  it("answers /ai/ask with 429 and a reset time before spending an embedding", async () => {
    process.env.AI_DAILY_BUDGET = "1";

    const organizationId = await createOrganization("Budget Tenant");
    const userId = await createUser("budget@example.test");
    await addMembership(userId, organizationId, "owner");

    const server = await startServer();

    try {
      // The single unit is spent, so the next question must be refused.
      await chargeBudget("generation");

      const response = await fetch(`${server.url}/ai/ask`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${tokenFor(userId)}`,
          "x-organization-id": organizationId,
        },
        body: JSON.stringify({ question: "How do we roll back a failed deployment?" }),
      });

      const body = (await response.json()) as {
        error?: string;
        budget?: { kind?: string; limit?: number; resetAt?: string };
      };

      assert.equal(response.status, 429);
      assert.ok(Number(response.headers.get("retry-after")) >= 1);
      assert.match(body.error ?? "", /daily AI generation budget is spent/);
      assert.equal(body.budget?.kind, "generation");
      assert.equal(body.budget?.limit, 1);
      assert.ok(
        typeof body.budget?.resetAt === "string" && body.budget.resetAt.endsWith("Z"),
        "the body does not carry an ISO reset time"
      );

      // Nothing was embedded: the refusal came before retrieval, so an exhausted
      // generation budget cannot keep costing the embedding quota.
      assert.equal((await budgetRow(today())).embedding, 0);
    } finally {
      await server.close();
    }
  });
});
