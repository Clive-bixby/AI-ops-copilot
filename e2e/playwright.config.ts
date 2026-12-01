import { defineConfig, devices } from "@playwright/test";

/**
 * Browser checks against a *running* deployment, not a local dev server.
 *
 * Everything else in this repository tests a layer: unit tests the functions,
 * the integration suite the SQL, `apps/api/e2e/smoke.mjs` the container
 * topology. None of them can see what the browser sees -- whether the built
 * bundle loads under the Content-Security-Policy it ships with, and whether a
 * sign-up submitted from the Pages origin actually reaches the dashboard. Both
 * failures are invisible to every HTTP-level check, and both were real during
 * Phase 7: a stale bundle with the wrong API URL showed a login form that could
 * never succeed.
 *
 * E2E_BASE_URL points it at another deployment (or a local `npm run preview`).
 */
const baseURL = (process.env.E2E_BASE_URL ?? "https://opspilot-web.pages.dev").replace(/\/$/, "");

export default defineConfig({
  testDir: "./tests",
  // A free-tier deployment sleeps: the first request can take a minute to wake
  // Render and Neon before the assertion even starts.
  timeout: 120_000,
  expect: { timeout: 30_000 },
  // Sign-up creates a real organization in the target database, so the two
  // tests do not run in parallel against the same rate-limit bucket.
  fullyParallel: false,
  workers: 1,
  // One retry in CI only: a cold start that exceeds the budget is weather, not
  // a regression, but it must not hide a real failure.
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : [["list"]],
  use: {
    baseURL,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
