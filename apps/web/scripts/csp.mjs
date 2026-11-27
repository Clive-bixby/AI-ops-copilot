import { createHash } from "node:crypto";

/**
 * The single definition of the web app's Content-Security-Policy.
 *
 * Two hosts serve the same `dist`: `server.mjs` in the container, and a static
 * CDN (Cloudflare Pages) through a generated `_headers` file. A policy written
 * twice drifts, and the first symptom of drift is a theme that boots in one
 * environment and not the other. Both read it from here instead.
 */

/**
 * The API origin the bundle was built against.
 *
 * The CSP has to name it explicitly, so it is read from the same variable the
 * build inlined (`VITE_API_URL`) and required to be an absolute origin: a
 * malformed value would block every API call in the browser instead, and a
 * silent fallback would hide the mismatch.
 */
export function apiOrigin(raw) {
  const value = (raw ?? "http://localhost:3000").trim().replace(/\/+$/, "");

  try {
    const parsed = new URL(value);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.origin;
    }
  } catch {
    // Reported below with the value, so the operator can see what was set.
  }

  throw new Error(
    `VITE_API_URL must be an absolute http(s) URL for the CSP connect-src (got "${value}").`
  );
}

/**
 * SHA-256 of every inline script in the built shell.
 *
 * `index.html` boots the saved theme before React mounts. Its hash is computed
 * from the built file instead of being hard-coded, so changing the snippet
 * cannot leave the CSP pointing at the previous one. External scripts (the
 * module bundle) stay covered by `'self'`.
 */
export function inlineScriptHashes(html) {
  const hashes = [];

  for (const match of html.matchAll(
    /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi
  )) {
    hashes.push(createHash("sha256").update(match[1]).digest("base64"));
  }

  return hashes;
}

/**
 * Scripts are same-origin plus the shell's one hashed inline bootstrap, with no
 * `'unsafe-inline'`. Inline styles stay allowed because the UI sets React
 * `style` attributes, and the Google Fonts hosts are named because it loads them.
 */
export function contentSecurityPolicy({ hashes, apiOrigin: origin }) {
  return [
    "default-src 'self'",
    ["script-src 'self'", ...hashes.map((hash) => `'sha256-${hash}'`)].join(" "),
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    `connect-src 'self' ${origin}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}
