import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";

import {
  addMembership,
  createOrganization,
  createUser,
  getPool,
  resetDatabase,
  requireTestDatabaseUrl,
  setupTestDatabase,
} from "./harness.js";

/**
 * `scripts/reset-demo.mjs` against two real tenants.
 *
 * The point is not that the demo organization disappears -- the cascade would do
 * that on its own -- but that the *other* tenant is untouched: same rows, same
 * counts, same owner. A reset that is one `WHERE` away from deleting a customer
 * is exactly the kind of code that needs a second tenant in the fixture.
 *
 * The script is run as a child process, as an operator would run it. The guards
 * that stop before connecting are covered without a database by
 * `src/scripts/resetDemoGuards.test.ts`.
 */

const SCRIPT = fileURLToPath(new URL("../../../../../scripts/reset-demo.mjs", import.meta.url));
const DEMO_NAME = "Northwind Ops (Demo)";
const OTHER_NAME = "Other Tenant Ltd";

type Tenant = {
  orgId: string;
  userId: string;
  documentId: string;
  ticketId: string;
  logId: string;
  investigationId: string;
  actionItemId: string;
};

/** Tenant-scoped tables, so "unaffected" can be asserted table by table. */
const TABLES = [
  "memberships",
  "documents",
  "source_chunks",
  "tickets",
  "logs",
  "investigations",
  "action_items",
] as const;

async function seedTenant(name: string, email: string): Promise<Tenant> {
  const pool = getPool();
  const orgId = await createOrganization(name);
  const userId = await createUser(email);
  await addMembership(userId, orgId, "owner");

  const document = await pool.query<{ id: string }>(
    "INSERT INTO documents (organization_id, filename, content, processing_status, processed_at) VALUES ($1, 'runbook.md', 'The rollback procedure.', 'processed', NOW()) RETURNING id",
    [orgId]
  );
  const documentId = document.rows[0]!.id;

  // A real 768-dimension vector: the column type is what the reset has to carry
  // through, and a NULL would not prove it.
  const embedding = `[${Array.from({ length: 768 }, () => "0.03").join(",")}]`;
  await pool.query(
    `INSERT INTO source_chunks
       (organization_id, source_type, source_id, chunk_index, content,
        embedding, embedding_model, embedding_dimensions, chunk_hash)
     VALUES ($1, 'document', $2, 0, 'The rollback procedure.', $3::vector, 'test-model', 768, md5('The rollback procedure.'))`,
    [orgId, documentId, embedding]
  );

  const ticket = await pool.query<{ id: string }>(
    "INSERT INTO tickets (organization_id, title, description, status, priority) VALUES ($1, 'Checkout returns 502 after the deploy', 'Payment step fails immediately.', 'open', 'urgent') RETURNING id",
    [orgId]
  );

  const log = await pool.query<{ id: string }>(
    "INSERT INTO logs (organization_id, level, message, timestamp) VALUES ($1, 'error', 'upstream timeout', NOW()) RETURNING id",
    [orgId]
  );

  const investigation = await pool.query<{ id: string }>(
    "INSERT INTO investigations (organization_id, title, description, created_by) VALUES ($1, 'Checkout 502s after release', 'Customers saw 502s on the payment step.', $2) RETURNING id",
    [orgId, userId]
  );
  const investigationId = investigation.rows[0]!.id;

  // `created_by` is RESTRICT, which is why the organization has to go before the
  // user: this row is what makes the wrong order fail instead of silently
  // leaving a tenant behind.
  const actionItem = await pool.query<{ id: string }>(
    "INSERT INTO action_items (organization_id, investigation_id, title, created_by) VALUES ($1, $2, 'Agree the retry budget', $3) RETURNING id",
    [orgId, investigationId, userId]
  );

  return {
    orgId,
    userId,
    documentId,
    ticketId: ticket.rows[0]!.id,
    logId: log.rows[0]!.id,
    investigationId,
    actionItemId: actionItem.rows[0]!.id,
  };
}

async function countsFor(orgId: string): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};

  for (const table of TABLES) {
    const result = await getPool().query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${table} WHERE organization_id = $1`,
      [orgId]
    );
    counts[table] = result.rows[0]!.n;
  }

  return counts;
}

async function usersExist(ids: string[]): Promise<number> {
  const result = await getPool().query<{ n: number }>(
    "SELECT count(*)::int AS n FROM users WHERE id = ANY($1::uuid[])",
    [ids]
  );

  return result.rows[0]!.n;
}

type Run = { code: number | null; stdout: string; stderr: string };

function runReset(args: string[], env: Record<string, string>): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      env: { PATH: process.env.PATH ?? "", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.on("data", (chunk: string) => (stderr += chunk));

    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("scripts/reset-demo.mjs", () => {
  let demo: Tenant;
  let other: Tenant;
  let otherBefore: Record<string, number>;

  before(async () => {
    await setupTestDatabase();
    await resetDatabase();

    demo = await seedTenant(DEMO_NAME, "demo-reset@example.test");
    other = await seedTenant(OTHER_NAME, "other-tenant@example.test");

    otherBefore = await countsFor(other.orgId);
  });

  after(async () => {
    await resetDatabase();
  });

  it("changes nothing on a dry run", async () => {
    const result = await runReset(
      ["--organization-id", demo.orgId, "--expect-name", DEMO_NAME, "--dry-run"],
      { DATABASE_URL: requireTestDatabaseUrl() }
    );

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /dry run: nothing was deleted/);
    // Literal, not a RegExp: "(Demo)" would be a capture group.
    assert.ok(result.stdout.includes(DEMO_NAME), `the plan did not name ${DEMO_NAME}`);

    assert.equal(await usersExist([demo.userId]), 1);
    assert.deepEqual(await countsFor(other.orgId), otherBefore);
  });

  it("refuses another tenant's id, and deletes nothing", async () => {
    const result = await runReset(
      ["--organization-id", other.orgId, "--expect-name", DEMO_NAME],
      { DATABASE_URL: requireTestDatabaseUrl(), RESET_DEMO_CONFIRM: "delete-demo-tenant" }
    );

    assert.equal(result.code, 1);
    assert.match(result.stderr, /not "Northwind Ops \(Demo\)"/);

    assert.equal(await usersExist([demo.userId, other.userId]), 2);
    assert.deepEqual(await countsFor(other.orgId), otherBefore);
  });

  it("deletes the demo tenant and leaves the other tenant intact", async () => {
    const result = await runReset(
      ["--organization-id", demo.orgId, "--expect-name", DEMO_NAME],
      { DATABASE_URL: requireTestDatabaseUrl(), RESET_DEMO_CONFIRM: "delete-demo-tenant" }
    );

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /source_chunks deleted explicitly: 1/);
    assert.match(result.stdout, /users deleted: 1/);

    // The demo tenant is gone: rows, chunks, and the user that could no longer
    // sign in -- which is what makes seed-demo.mjs able to register again.
    const demoCounts = await countsFor(demo.orgId);
    for (const table of TABLES) {
      assert.equal(demoCounts[table], 0, `${table} rows survived the reset`);
    }
    assert.equal(await usersExist([demo.userId]), 0);

    // The other tenant is byte-for-byte the same set of rows it was.
    const organizations = await getPool().query<{ id: string }>(
      "SELECT id FROM organizations WHERE id = $1",
      [other.orgId]
    );
    assert.equal(organizations.rowCount, 1);
    assert.equal(await usersExist([other.userId]), 1);
    assert.deepEqual(await countsFor(other.orgId), otherBefore);
  });

  it("refuses to run twice for the same organization", async () => {
    const result = await runReset(
      ["--organization-id", demo.orgId, "--expect-name", DEMO_NAME],
      { DATABASE_URL: requireTestDatabaseUrl(), RESET_DEMO_CONFIRM: "delete-demo-tenant" }
    );

    assert.equal(result.code, 1);
    assert.match(result.stderr, /no organization with id/);
  });
});
