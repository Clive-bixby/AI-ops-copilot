import { expect, test } from "@playwright/test";

/**
 * The two things a browser can prove that curl cannot.
 *
 * 1. The deployed page ships a policy that permits its own bundle and the API
 *    it is configured to call. A stale build with the wrong `VITE_API_URL` bakes
 *    the wrong origin into `connect-src` as well as into the JavaScript, so the
 *    header is a cheap, exact witness of which build is being served.
 * 2. A visitor can create an account from the Pages origin and land on the
 *    dashboard. That crosses CORS, the write path, the JWT, the org claim and
 *    every dashboard read in one pass.
 */

const API_URL = (process.env.E2E_API_URL ?? "https://opspilot-api-7sw4.onrender.com").replace(/\/$/, "");

test.describe("deployed web app", () => {
  test("ships a strict CSP whose connect-src is the configured API", async ({ page }) => {
    const response = await page.goto("/login", { waitUntil: "domcontentloaded" });
    expect(response, "the login page did not answer").not.toBeNull();
    expect(response!.status()).toBe(200);

    const headers = await response!.allHeaders();
    const csp = headers["content-security-policy"] ?? "";
    expect(csp, "no Content-Security-Policy header was served").not.toBe("");

    const directives = new Map(
      csp
        .split(";")
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => {
          const [name, ...values] = part.split(/\s+/);
          return [name, values.join(" ")];
        })
    );

    // The API origin is the one baked in at build time; a mismatch is the exact
    // failure that made the deployed login page unable to reach the API.
    expect(directives.get("connect-src"), "connect-src is missing the API origin").toContain(API_URL);

    const scriptSrc = directives.get("script-src") ?? "";
    // The inline theme bootstrap is allowed by hash. If it ever needed
    // 'unsafe-inline', the policy has been loosened and this test should fail.
    expect(scriptSrc).toMatch(/sha256-[A-Za-z0-9+/=]+/);
    expect(scriptSrc).not.toContain("unsafe-inline");

    expect(directives.get("frame-ancestors")).toBe("'none'");
    expect(directives.get("object-src")).toBe("'none'");

    // The bundle ran: the login form is rendered by React, not shipped as HTML.
    await expect(page.getByRole("heading", { name: /sign in to the command center/i })).toBeVisible();
  });

  test("signing up in the browser lands on the dashboard for the new organization", async ({ page }) => {
    const stamp = Date.now();
    const email = `e2e-${stamp}@example.test`;
    const organization = `E2E Browser ${stamp}`;

    await page.goto("/", { waitUntil: "domcontentloaded" });

    // No token: the shell renders the login screen at whatever path was asked
    // for, so a deep link must still start here rather than 404.
    await expect(page.getByRole("heading", { name: /sign in to the command center/i })).toBeVisible();

    await page.getByRole("button", { name: "Create one" }).click();
    await expect(page.getByRole("heading", { name: /create your operations workspace/i })).toBeVisible();

    await page.getByLabel("Work email").fill(email);
    await page.getByLabel("Password").fill("e2e-browser-password");
    await page.getByLabel("Organization name").fill(organization);
    await page.getByRole("button", { name: /create workspace/i }).click();

    // The dashboard reads five endpoints on mount, so this also proves the API
    // calls the browser makes are the ones CORS allows.
    await expect(page.getByRole("heading", { name: /system health/i })).toBeVisible({ timeout: 90_000 });

    // The organization in the header comes from the token the server issued,
    // not from anything the form kept in memory.
    await expect(page.getByText(organization).first()).toBeVisible();

    // A reload keeps the session: the token is restored from storage and the
    // dashboard, not the login page, is what renders.
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { name: /system health/i })).toBeVisible({ timeout: 90_000 });
    await expect(page.getByRole("heading", { name: /sign in to the command center/i })).toHaveCount(0);
  });
});
