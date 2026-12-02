import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

/**
 * The resistance of `scripts/reset-demo.mjs` to being pointed at the wrong
 * database, tested without a database.
 *
 * Every case below stops before the script opens a connection, which is the
 * property being asserted: a refusal that only happens after connecting is a
 * refusal that has already read production. The two-tenant proof that the
 * delete is scoped is `src/test/integration/resetDemo.itest.ts`, which needs a
 * disposable PostgreSQL.
 */

const SCRIPT = fileURLToPath(new URL("../../../../scripts/reset-demo.mjs", import.meta.url));
const DEMO_ID = "8f2c1d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";

type Run = { code: number | null; stdout: string; stderr: string };

function runReset(args: string[], env: Record<string, string> = {}): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      env: {
        // Stripped on purpose: no connection string, no confirmation. A case
        // that needed either would be testing the wrong guard.
        PATH: process.env.PATH ?? "",
        ...env,
      },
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

describe("scripts/reset-demo.mjs guards", () => {
  it("refuses to run without an organization id", async () => {
    const result = await runReset([]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /--organization-id is required/);
  });

  it("refuses an id that is not a UUID", async () => {
    const result = await runReset(["--organization-id", "../etc/passwd"]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /not a UUID/);
  });

  it("refuses an unknown argument instead of ignoring it", async () => {
    const result = await runReset(["--organization-id", DEMO_ID, "--force"]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /unknown argument: --force/);
  });

  it("refuses an empty expected name", async () => {
    const result = await runReset(["--organization-id", DEMO_ID, "--expect-name", "  "]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /--expect-name must not be empty/);
  });

  it("demands the confirmation flag before it would open a connection", async () => {
    const result = await runReset(["--organization-id", DEMO_ID]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /RESET_DEMO_CONFIRM=delete-demo-tenant/);
    // The order is the point: it refused for the missing flag, not for the
    // missing connection string, so nothing was contacted.
    assert.doesNotMatch(result.stderr, /no DATABASE_URL/);
  });

  it("lets a dry run through the confirmation check and stops at the connection", async () => {
    const result = await runReset(["--organization-id", DEMO_ID, "--dry-run"]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /no DATABASE_URL/);
    assert.doesNotMatch(result.stderr, /RESET_DEMO_CONFIRM/);
  });

  it("documents itself without touching anything", async () => {
    const result = await runReset(["--help"]);

    assert.equal(result.code, 0);
    assert.match(result.stdout, /RESET_DEMO_CONFIRM=delete-demo-tenant/);
    assert.match(result.stdout, /--dry-run/);
  });
});
