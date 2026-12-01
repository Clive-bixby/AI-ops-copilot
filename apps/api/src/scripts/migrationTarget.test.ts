import assert from "node:assert/strict";
import test from "node:test";

import { isPooledHost, resolveMigrationTarget } from "./migrationTarget.js";

const DIRECT =
  "postgresql://user:pw@ep-cool-darkness-123456.us-east-2.aws.neon.tech/opspilot?sslmode=require";
const POOLED =
  "postgresql://user:pw@ep-cool-darkness-123456-pooler.us-east-2.aws.neon.tech/opspilot?sslmode=require";

test("falls back to DATABASE_URL and reports where it came from", () => {
  const target = resolveMigrationTarget({ DATABASE_URL: DIRECT });

  assert.equal(target.url, DIRECT);
  assert.equal(target.source, "DATABASE_URL");
  assert.equal(target.host, "ep-cool-darkness-123456.us-east-2.aws.neon.tech");
  assert.equal(target.database, "opspilot");
});

test("prefers MIGRATION_DATABASE_URL over DATABASE_URL", () => {
  const target = resolveMigrationTarget({
    DATABASE_URL: POOLED,
    MIGRATION_DATABASE_URL: DIRECT,
  });

  assert.equal(target.url, DIRECT);
  assert.equal(target.source, "MIGRATION_DATABASE_URL");
});

test("prefers Neon's DATABASE_URL_UNPOOLED over the pooled DATABASE_URL", () => {
  const target = resolveMigrationTarget({
    DATABASE_URL: POOLED,
    DATABASE_URL_UNPOOLED: DIRECT,
  });

  assert.equal(target.url, DIRECT);
  assert.equal(target.source, "DATABASE_URL_UNPOOLED");
});

test("an explicit MIGRATION_DATABASE_URL still wins over DATABASE_URL_UNPOOLED", () => {
  const target = resolveMigrationTarget({
    DATABASE_URL: POOLED,
    DATABASE_URL_UNPOOLED: POOLED,
    MIGRATION_DATABASE_URL: DIRECT,
  });

  assert.equal(target.source, "MIGRATION_DATABASE_URL");
});

test("refuses a pooled host: the session advisory lock would not be safe", () => {
  assert.throws(
    () => resolveMigrationTarget({ DATABASE_URL: POOLED }),
    /Refusing to migrate over the pooled connection/
  );
});

test("still refuses a pooled host when it is the explicit migration URL", () => {
  assert.throws(
    () => resolveMigrationTarget({ MIGRATION_DATABASE_URL: POOLED }),
    /MIGRATION_DATABASE_URL/
  );
});

test("requires a connection string", () => {
  assert.throws(() => resolveMigrationTarget({}), /must be set/);
});

test("reports TLS state without reading a CA file", () => {
  // No CA and no sslmode: encrypted, but not verified.
  assert.equal(
    resolveMigrationTarget({ DATABASE_URL: DIRECT }).tls,
    "encrypted-unverified"
  );
  // A compose host is not loopback, so TLS stays off only when told explicitly.
  assert.equal(
    resolveMigrationTarget({
      DATABASE_URL: "postgres://aiops:aiops@db:5432/aiops",
      DATABASE_SSL: "false",
    }).tls,
    "disabled"
  );
});

test("does not flag a host that merely contains 'pool'", () => {
  assert.equal(isPooledHost("pool.example.com"), false);
  assert.equal(isPooledHost("db-pooler.internal"), true);
  assert.equal(isPooledHost("pooler.example.com"), true);
});
