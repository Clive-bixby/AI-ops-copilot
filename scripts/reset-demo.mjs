#!/usr/bin/env node
/**
 * Deletes one demo tenant — and only that tenant — so the demo can be seeded
 * again from scratch.
 *
 *   node scripts/reset-demo.mjs --organization-id <uuid> --dry-run
 *   RESET_DEMO_CONFIRM=delete-demo-tenant \
 *     node scripts/reset-demo.mjs --organization-id <uuid>
 *
 * `seed-demo.mjs --force` cannot do this: it repairs and duplicates, it never
 * removes. Deleting an organization is not exposed by the API either, so this is
 * the one place in the project that writes a destructive SQL statement.
 *
 * Every guard exists because the alternative is deleting the wrong customer:
 *
 *   1. the organization is named by id, never by name;
 *   2. that id must belong to the organization `--expect-name` names, so a
 *      mistyped id fails instead of resetting something else;
 *   3. a real run needs `RESET_DEMO_CONFIRM=delete-demo-tenant`; without it the
 *      script refuses before it opens a connection;
 *   4. `--dry-run` prints the plan and the row counts and deletes nothing;
 *   5. the whole delete runs in one transaction under an advisory lock, and it
 *      rolls back if the post-checks do not add up;
 *   6. only rows whose `organization_id` is this organization are touched, and
 *      the only users removed are the ones whose last membership was this
 *      organization.
 *
 * Order matters. `investigations.created_by` and `action_items.created_by` are
 * `REFERENCES users(id)` without a cascade, so the user cannot go first; and a
 * user left behind with no organization cannot sign in (401 no membership) and
 * cannot re-register (409 email taken), which is what makes re-seeding
 * impossible. Organization first, orphaned users second.
 *
 * The connection string is `DATABASE_URL` and nothing else: this script does not
 * read `.env`, so it can only ever act on the database somebody put on the
 * command line. Use the direct (unpooled) Neon URL, as with migrations.
 *
 * Exit codes: 0 success or dry run; 1 refusal or failed verification.
 */

import { createRequire } from "node:module";

/**
 * `pg` is the API's dependency, not this directory's. Resolving it from
 * `apps/api` means one copy and one version, the one the API itself uses.
 */
const require = createRequire(new URL("../apps/api/package.json", import.meta.url));
const { Client } = require("pg");

const CONFIRM_VAR = "RESET_DEMO_CONFIRM";
const CONFIRM_VALUE = "delete-demo-tenant";
const LOCK_KEY = "opspilot:reset-demo";
const DEFAULT_EXPECTED_NAME = process.env.SEED_ORG || "Northwind Ops (Demo)";

/** Tables scoped by `organization_id`, counted for the plan and the summary. */
const TENANT_TABLES = [
  "memberships",
  "action_items",
  "investigation_activity",
  "investigation_hypothesis_evidence",
  "investigation_hypotheses",
  "investigation_analyses",
  "investigation_evidence",
  "investigations",
  "source_chunks",
  "documents",
  "tickets",
  "logs",
  "log_groups",
  "ingestion_jobs",
  "ingest_idempotency",
];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * A guard tripped, or the target is not what the caller said it was.
 *
 * Thrown rather than printed-then-exited: `console.error` followed immediately by
 * `process.exit(1)` can truncate the sentence on a pipe (Windows in particular),
 * and the sentence is the whole value of the refusal. Throwing also lets the
 * connection close on every path.
 */
class Refusal extends Error {}

function fail(message) {
  throw new Refusal(message);
}

function parseArgs(argv) {
  const options = {
    organizationId: null,
    expectName: DEFAULT_EXPECTED_NAME,
    dryRun: false,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === "--organization-id") options.organizationId = argv[++index] ?? null;
    else if (arg === "--expect-name") options.expectName = argv[++index] ?? null;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else fail(`unknown argument: ${arg}`);
  }

  return options;
}

function usage() {
  console.log(`Usage: node scripts/reset-demo.mjs --organization-id <uuid> [--expect-name <name>] [--dry-run]

  --organization-id   The organization to delete. Required; there is no default.
  --expect-name       Name that id must have (default: "${DEFAULT_EXPECTED_NAME}").
                      A mismatch refuses, so a wrong id cannot delete another tenant.
  --dry-run           Print the plan and the row counts, delete nothing.

A real run also needs ${CONFIRM_VAR}=${CONFIRM_VALUE} in the environment.

The database is DATABASE_URL (direct, not pooled). After a reset, run
scripts/seed-demo.mjs to recreate the demo account and its data.`);
}

/** Row counts for every tenant-scoped table. Table names come from the list above. */
async function countTenantRows(client, organizationId) {
  const counts = {};

  for (const table of TENANT_TABLES) {
    const { rows } = await client.query(
      `SELECT count(*)::int AS n FROM ${table} WHERE organization_id = $1`,
      [organizationId]
    );

    counts[table] = rows[0].n;
  }

  return counts;
}

/**
 * Members of this organization whose only membership is this organization.
 * Read before the delete and again inside it: a membership added between the two
 * would otherwise leave a user that can no longer sign in.
 */
async function orphanedMembers(client, organizationId) {
  const { rows } = await client.query(
    `SELECT u.id, u.email
       FROM users u
       JOIN memberships m ON m.user_id = u.id
      WHERE m.organization_id = $1
        AND NOT EXISTS (
          SELECT 1 FROM memberships other
           WHERE other.user_id = u.id AND other.organization_id <> $1
        )
      ORDER BY u.email`,
    [organizationId]
  );

  return rows;
}

function printPlan({ organization, counts, orphans, organizationTotal }) {
  console.log(`\ntarget: ${organization.name} (${organization.id})`);
  console.log(`database organizations: ${organizationTotal}`);
  console.log("\nrows to delete:");

  for (const [table, count] of Object.entries(counts)) {
    console.log(`  ${table.padEnd(22)} ${count}`);
  }

  console.log(`\nusers whose last membership is this organization: ${orphans.length}`);

  for (const user of orphans) {
    console.log(`  ${user.email} (${user.id})`);
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));

  if (options.help) {
    usage();
    return;
  }

  if (options.organizationId === null) {
    fail("--organization-id is required. There is no default organization.");
  }

  if (!UUID_PATTERN.test(options.organizationId)) {
    fail(`--organization-id is not a UUID: ${options.organizationId}`);
  }

  const expectedName = (options.expectName ?? "").trim();

  if (expectedName === "") {
    fail("--expect-name must not be empty; it is the check that the id is the demo tenant.");
  }

  // Checked before connecting: a real run without the confirmation flag must not
  // even open a connection to the database.
  if (!options.dryRun && process.env[CONFIRM_VAR] !== CONFIRM_VALUE) {
    fail(
      `refusing to delete without ${CONFIRM_VAR}=${CONFIRM_VALUE}.\n` +
        `  This deletes an organization and every row that belongs to it.\n` +
        `  Run with --dry-run to see exactly what would go.`
    );
  }

  const url = process.env.DATABASE_URL?.trim();

  if (!url) {
    fail("no DATABASE_URL. Use the direct (unpooled) connection string for the target database.");
  }

  const client = new Client({ connectionString: url });
  await client.connect();

  let began = false;

  try {
    const organizationQuery = await client.query(
      "SELECT id, name FROM organizations WHERE id = $1",
      [options.organizationId]
    );

    if (organizationQuery.rowCount === 0) {
      fail(
        `no organization with id ${options.organizationId}.\n` +
          "  A reset is a one-shot: once the organization is gone, run scripts/seed-demo.mjs again."
      );
    }

    const organization = organizationQuery.rows[0];

    if (organization.name.trim() !== expectedName) {
      fail(
        `refusing: ${organization.id} is "${organization.name}", not "${expectedName}".\n` +
          "  Either the id belongs to another tenant, or --expect-name is out of date."
      );
    }

    const totals = await client.query("SELECT count(*)::int AS n FROM organizations");
    const counts = await countTenantRows(client, organization.id);
    const orphans = await orphanedMembers(client, organization.id);

    printPlan({
      organization,
      counts,
      orphans,
      organizationTotal: totals.rows[0].n,
    });

    if (options.dryRun) {
      console.log("\ndry run: nothing was deleted.");
      return;
    }

    await client.query("BEGIN");
    began = true;

    // Two resets, or a reset racing a seed, must not interleave. A transaction
    // lock is released by COMMIT or ROLLBACK, so a crash cannot leave it held.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [LOCK_KEY]);

    // Recomputed inside the lock: a membership added since the plan would
    // otherwise leave behind a user with no organization to sign in to.
    const orphansNow = await orphanedMembers(client, organization.id);
    const orphanIds = orphansNow.map((user) => user.id);

    // Explicit, before the organization, so the summary reports the number of
    // chunks actually removed. The delete triggers in 0003/0004 would also do
    // this on cascade; doing it here means the count is not inferred.
    const chunks = await client.query(
      "DELETE FROM source_chunks WHERE organization_id = $1",
      [organization.id]
    );

    // Cascades: memberships, documents, tickets, logs, log groups, ingestion
    // jobs, idempotency keys, investigations and everything hanging off them
    // (evidence, analyses, hypotheses, activity, action items).
    const deletedOrg = await client.query("DELETE FROM organizations WHERE id = $1", [
      organization.id,
    ]);

    if (deletedOrg.rowCount !== 1) {
      throw new Error(`expected to delete 1 organization, deleted ${deletedOrg.rowCount}`);
    }

    // Only users with no membership left, and only the ids the locked query found.
    const deletedUsers =
      orphanIds.length === 0
        ? { rowCount: 0 }
        : await client.query(
            `DELETE FROM users
              WHERE id = ANY($1::uuid[])
                AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = users.id)`,
            [orphanIds]
          );

    const checks = [];
    const after = await client.query("SELECT count(*)::int AS n FROM organizations");
    checks.push({
      name: "organizations",
      expected: totals.rows[0].n - 1,
      actual: after.rows[0].n,
    });

    const chunkRows = await client.query(
      "SELECT count(*)::int AS n FROM source_chunks WHERE organization_id = $1",
      [organization.id]
    );
    checks.push({ name: "source_chunks", expected: 0, actual: chunkRows.rows[0].n });

    if (orphanIds.length > 0) {
      const userRows = await client.query(
        "SELECT count(*)::int AS n FROM users WHERE id = ANY($1::uuid[])",
        [orphanIds]
      );
      checks.push({ name: "orphaned users", expected: 0, actual: userRows.rows[0].n });
    }

    const failed = checks.filter((check) => check.actual !== check.expected);

    if (failed.length > 0) {
      throw new Error(
        `post-delete verification failed, rolling back: ${JSON.stringify(failed)}`
      );
    }

    await client.query("COMMIT");

    console.log("\nreset:");
    console.log(`  organization ${organization.name} (${organization.id}) deleted`);
    console.log(`  tenant rows removed: ${Object.values(counts).reduce((sum, n) => sum + n, 0)}`);
    console.log(`  source_chunks deleted explicitly: ${chunks.rowCount}`);
    console.log(`  users deleted: ${deletedUsers.rowCount}`);
    console.log(
      `  organizations remaining: ${after.rows[0].n} (was ${totals.rows[0].n}); verification ${checks
        .map((check) => `${check.name} ${check.actual}`)
        .join(", ")}`
    );
    console.log("\nnext: node scripts/seed-demo.mjs");
  } catch (error) {
    // Nothing is committed yet on any failure path above. A refusal raised
    // before BEGIN has no transaction to roll back.
    if (began) {
      await client.query("ROLLBACK").catch(() => undefined);
    }

    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  if (error instanceof Refusal) {
    console.error(`reset-demo: ${error.message}`);
  } else {
    console.error(`\nreset failed: ${error.stack || error.message}`);
  }

  // Setting the code instead of exiting lets the writes above flush and the
  // client finish closing.
  process.exitCode = 1;
});
