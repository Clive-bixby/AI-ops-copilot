# Phase 7 handoff — state after M4.3 image verification

Read this first. It is written for an agent starting with **no conversation
history**: it records what is done, what is decided, what is verified, and what
remains. The plan it implements is `docs/phase-7-audit.md`; the deployment
manual it produces is `docs/deployment.md`.

- Repository: `github.com/Clive-bixby/AI-ops-copilot`, branch `main`.
  `main` and `origin/main` are level at `d3b1e28` (2026-12-01) for everything
  except the M4.5 work described below, which is **uncommitted** on purpose
  (nothing is committed without being asked).
- Phase 7 covers **M4.1–M4.8** (the milestones in `docs/phase-7-audit.md` §10).
  M4.1 and M4.2 are committed. The `apps/api` image is built and verified
  against the real Neon and Upstash services (**M4.3 preparation**). The Render
  service itself is **not created**. **M4.4** has been prepared (the web build
  is verified against the Render API origin and the Pages settings are in
  `docs/deployment.md` §6) but the Pages project is **  not created**; M4.5
  has been done against the seeded database (uncommitted); M4.6–M4.8 have not
  started.
- Last verification (M4.5): the demo organization `Northwind Ops (Demo)` is
  seeded on the Neon production branch from the running stack — 6/6 documents
  `processed`, 14 tickets, 32 log events, 3 investigations, all six canned
  questions answered with 1–7 citations. `cd apps/api && npm test` → **348/348**;
  `npm run typecheck` → exit 0; `cd apps/web && npm test` → 17/17;
  `VITE_API_URL=https://opspilot-api.onrender.com npm run build` → exit 0.
- Nothing is committed or pushed without being asked.

## What M4.5 changed (uncommitted)

| File | Change |
|---|---|
| `scripts/seed-demo.mjs` | Six-question gate (`verifyCannedQuestions`, `POST /ai/ask`, needs ≥1 citation and a non-empty answer); retries a 503 upload once after deleting the half-stored row; replaces `failed` documents; fails verification when any document ends `failed`; warns when a ticket got no ingestion job |
| `apps/api/src/scripts/recordDemoFixtures.ts` | `DEMO_QUESTIONS` replaced with the six the corpus can ground |
| `apps/api/src/scripts/recordDemoFixtures.test.ts` | Same list, so the fixture/drift test pins the new questions |
| `apps/api/src/evaluation/embeddingFixtures.json` | +4 vectors (3 questions + 1 chunk) recorded with `ollama` / `nomic-embed-text`, the fixture's own model — never gemini, which would mix vector spaces |
| `apps/web/src/pages/Copilot.tsx`, `Dashboard.tsx` | The six questions replace the four/four unproven suggestions |
| `apps/web/src/pages/Login.tsx` | Demo notice: seeded credentials, "not for production work", Gemini free-tier disclosure, shared workspace warning |
| `README.md`, `docs/deployment.md` §8 | The §12.5 privacy disclosure; the six questions; the seed's repair and gate behaviour; corrected the claim that the public demo runs `fixture` (it runs `gemini`, per `render.yaml`) |

**Two real defects the first seed run exposed.** Two uploads answered `503
Document was stored but could not be queued for indexing` — Upstash did not
answer within 1500 ms on a cold connection — and the script still exited 0,
because verification only counted rows. Both runbooks were missing from the
corpus (`postgres-capacity-and-pgvector.md`,
`access-control-and-onboarding.md`) while `documents: 6` looked correct. The
script now retries once, deletes the orphaned row before retrying, replaces
terminal `failed` documents on a re-run, and fails when any document is
`failed`. Re-run: 6/6 `processed`.

**Open finding, needs a decision.** The vector arm returns nothing for a
paraphrased question even when the corpus answers it: "How much replication lag
should we expect on the read replica…" cited one keyword chunk and the model
replied "No reliable operational context found.", while "Read replicas lag by
up to 400 ms under normal load." returns two vector hits at 0.736 and 0.666. All
42 chunk vectors are `gemini-embedding-001` / 768 — no model mismatch — and
related chunks score 0.754, so the space is healthy; the floor is 0.65
(`retrieval.service` `DEFAULT_MIN_SIMILARITY`) and every canned question is in
the `low` confidence band (medium needs best ≥ 0.78 **and** average ≥ 0.75).
Lowering the floor is a retrieval-behaviour change, and `getRAGMinSimilarity()`
clamps to `Math.max(configured, DEFAULT)`, so the ask path cannot be tuned by
environment variable at all. Not changed without the user.

## Commits (pushed)

| Commit | Milestone |
|---|---|
| `0271a03` | M4.1 — make the free deployment reproducible (render.yaml, migrate-on-boot, shared CSP + `_headers` emitter) |
| `ef260b7` | M4.1 follow-up — move the queue to Upstash, because free Redis Cloud cannot do TLS (docs only) |
| `a7b7669` | M4.2 — talk to Neon's pooler without breaking either pool (pooled `options=` fix, `DATABASE_URL_UNPOOLED` migration precedence, `docs/deployment.md` §4.2) |
| `77d5bc1` | Track the Neon CLI's project config (`neon.ts`, `@neon/*` at the root, `.neon` ignored) |
| `86d94d5` | M4.3 — verify the database's certificate with a CA shipped in the image |
| `5cabd00` | Rewrite this handoff to the pushed state |
| `83ae46f` | Pin the Render service to Ohio (`us-east-2`), the same region as Neon |
| `d3b1e28` | M4.4 — prepare the Pages build (`apps/web/.nvmrc`, the Pages settings table, the CORS-origin rule) |

## What M4.3 changed (this commit)

`DATABASE_SSL_CA` was unset, so a remote connection was TLS but **unverified**
and the API logged `db.tls_without_ca`. The decision is to verify, not to accept
the risk:

| File | Change |
|---|---|
| `apps/api/certs/isrg-root-x1.pem` (new) | Let's Encrypt's ISRG Root X1 root, 1939 bytes, sha256 `22b557a27055b33606b6559f37703928d3e4ad79f110b407d04986e1843543d1`, downloaded from `https://letsencrypt.org/certs/isrgrootx1.pem`, valid to 2035-06-04 |
| `apps/api/Dockerfile` | `COPY certs ./certs` |
| `render.yaml` | `DATABASE_SSL_CA=/app/certs/isrg-root-x1.pem` (a plain value, not a secret) |
| `apps/api/src/core/databaseSsl.ts` | New `stripSslParams()`: removes `sslmode`/`sslrootcert`/`sslcert`/`sslkey`/`uselibpqcompat` from a connection string |
| `apps/api/src/core/db.ts`, `src/scripts/migrate.ts` | Hand `pg` the stripped string, so the CA settings are the ones actually used |
| `apps/api/src/core/databaseSsl.test.ts` | +3 tests (strip behaviour, untouched input, `pg` keeps the explicit CA) → 348 total |
| `docs/deployment.md` | §4 rows for `DATABASE_URL` / `DATABASE_SSL_CA`; §4.2 no longer lists the CA as an open gap |

**Why the strip was necessary.** `pg` 8.20 (`pg-connection-string` 2.12) parses
the connection string *after* the options object and lets it win: with
`sslmode=require` present, `config.ssl` becomes `{}` and the caller's `ssl`
object — the CA, `rejectUnauthorized` — is discarded. Measured inside the built
image against the real Neon endpoint, a **deliberately wrong CA still
connected**, which is how the bug was found. Node's bundled roots then verified
the chain instead, so the connection was not actually insecure, but
`DATABASE_SSL_CA` was inert and the `db.tls_without_ca` warning was wrong. The
strip makes the variable real: with the shipped CA the connection verifies, with
a wrong CA it fails.

**Why ISRG Root X1, not a Neon-specific bundle.** Neon has no private CA. Its
endpoints present `CN=*.c-9.us-east-2.aws.neon.tech` from Let's Encrypt's `YR2`
intermediate, chaining to ISRG Root X1 — checked with `openssl s_client
-starttls postgres -verify_hostname` against both the pooled and the direct host
(TLS 1.3, `Verify return code: 0 (ok)`). One root is shipped rather than a system
store so verification is anchored to exactly the CA this deployment expects. If
Neon moves to another root, the deploy fails loudly with
`unable to get local issuer certificate`, and the fix is to replace the PEM and
its row in `docs/deployment.md`.

## Standing rules (do not break these)

1. **Commit only when the user asks; push only when the user asks.** Each
   milestone ends with a report of changed files, commands actually run, real
   output, remaining risks, and a commit recommendation.
2. **Never stage, modify or delete** `.kilo/` or
   `stitch_opspilot_ai_product_redesign/`.
3. No new product features, no schema change, no design redesign, no paid tier.
   Preserve strict CSP, auth, tenant isolation, the migrations ledger and the
   retrieval pipeline. If a step needs something outside the plan, stop and ask.
4. **Never print a secret.** The Neon password, the Upstash token, `JWT_SECRET`
   and `GEMINI_API_KEY` live only in `.env` / provider dashboards. Quote
   hostnames and lengths, never values. `.env` is git-ignored (`.gitignore:2`).
5. Do not weaken or delete tests to make a suite green. Assert behaviour, not
   bare status codes.
6. Distinguish "unit-tested", "verified in a running stack" and "not verified" in
   every report. §4.2 of `docs/deployment.md` exists for this reason.
7. Commit footer: `🤖 Generated with Codebuff` +
   `Co-Authored-By: Codebuff <noreply@codebuff.com>`.

## Decisions already made (do not reopen without the user)

- **Database TLS is verified.** ISRG Root X1 ships in the image and
  `DATABASE_SSL_CA` points at it. Unverified TLS is now only the fallback for a
  host where the variable is unset, and it logs `db.tls_without_ca`.
- **The app, not the URL, decides TLS.** `sslmode` is stripped before the string
  reaches `pg`; see the section above. Keep `channel_binding=require`.
- **Upstash (free) is the queue**, not Redis Cloud Essentials: the free Redis
  Cloud tier cannot do TLS, so `REDIS_URL` would put the token on the wire in
  clear text. The command-budget arithmetic is in `docs/deployment.md` §3.
- **`rediss://` is mandatory** in `REDIS_URL`. Upstash's console prints
  `redis://…:6379` plus a `--cli --tls` flag; copying that line verbatim opens a
  cleartext connection to a TLS port and the queue never connects.
- **Driver stays `pg`.** Pooled `DATABASE_URL` for app traffic, direct
  `DATABASE_URL_UNPOOLED` (Neon's own name) for migrations. A session-level
  `pg_advisory_lock` cannot survive a transaction-mode pooler, so `migrate.ts`
  refuses a pooled host.
- **`options=` is never sent to a pooled host.** Neon answers
  `08P01 unsupported startup parameter in options: statement_timeout`.
- **Demo embeddings are `gemini` / `gemini-embedding-001`** (768 dims), matching
  `render.yaml`; `fixture` is CI-only.
- **Health checks stay on `/health`**, never `/ready` (cold dependencies make
  `/ready` return 503 for the first seconds — `docs/deployment.md` §9).
- **`dotenv` does not override the process environment.** A shell-exported
  variable shadows `.env`. This already bit one run: the shell exported `PORT=0`,
  the API listened on a random port, and the log read `"port":0`.

## What M4.3 proved (in the built image, against the real services)

Image `opspilot-api:m4.3`, built with `docker build -t opspilot-api:m4.3
./apps/api` (same context and Dockerfile as `render.yaml`), 709 MB, run with a
CR-stripped copy of `.env` plus `PORT=3210`, `INGESTION_CONCURRENCY=1`,
`DATABASE_SSL_CA=/app/certs/isrg-root-x1.pem`:

- `migrate.target` → direct host, `source: DATABASE_URL_UNPOOLED`,
  `tls: verify-full`; 10 migrations skipped; `Database schema is up to date.`
- Then `worker.started` (`concurrency: 1`) and `server.started` (`port: 3210`),
  no `db.tls_without_ca`. PID 1 is `node run-all.mjs`, children are the API and
  the worker, `uid=1000(node)`.
- `/health` → 200. First `/ready` → **503** (`database.down`, 2000 ms), then
  **200** with `database.up` 274–296 ms and `redis.up` ~1.2 s. That first 503 is
  why the Render probe is `/health`.
- Negative, wrong CA (`DATABASE_SSL_CA` = a self-signed CA): migration exits
  **1** with `unable to get local issuer certificate`. Verification is real.
- Negative, `DATABASE_SSL_CA` unset: `tls: encrypted-unverified`, migration
  succeeds. The documented fallback still works.
- Negative, `MIGRATION_DATABASE_URL` = the pooled string: exits **1** with
  `Refusing to migrate over the pooled connection …-pooler.…`.
- SIGTERM: `supervisor.stopping` → `server.stopped` → `worker.drained` (0
  waiting, 0 active, 0 failed) → exit 0.

**Not proven:** anything on Render itself, memory behaviour under the free
plan's 512 MB, and retrieval quality (the M4.2 search hit was a smoke test).

## Environment facts (this machine, 2026-12-01)

- Windows host, commands run in **Git Bash**. Node 22.22.2. Docker Desktop
  works (server 29.2.0, compose v5.0.2); no `psql`, no `pg_dump`.
- **Neon**: project `cold-frog-66280999` ("AI ops copilot"), org
  `org-royal-hat-23261622`, region `aws-us-east-2`, branch `production`
  (`br-sparkling-meadow-benqxnn9`), database `neondb`. Direct host
  `ep-polished-feather-be023vtd.c-9.us-east-2.aws.neon.tech`; the pooled form
  adds `-pooler` after the endpoint id. CLI installed globally (`neon` 9.10.0).
- **Upstash**: free tier, TLS enabled, endpoint
  `allowed-oriole-83567.upstash.io:6379`, Redis 8.4.0. **Check in the console
  that eviction is disabled** (the free tier defaults to on).
- **`.env` at the repo root** is the file the API reads, in sections:
  `POSTGRES_PORT`, `PORT=3210`, the Neon block (`DATABASE_URL`,
  `DATABASE_URL_UNPOOLED`, `NEON_BRANCH`, `NEON_BRANCH_ID`,
  `NEON_FUNCTION_HOST_SUFFIX`), `REDIS_URL`, `JWT_SECRET`,
  `CORS_ORIGINS` (10 local origins), `GEMINI_API_KEY`,
  `EMBEDDING_PROVIDER=gemini`, `EMBEDDING_MODEL=gemini-embedding-001`,
  `LLM_MODEL=gemini-3.5-flash-lite`. It has no `DATABASE_SSL_CA`: local
  container runs pass the path explicitly.
- Running the image the way `render.yaml` will (values come from `.env`, which
  is CRLF and quotes its values, so `docker run --env-file .env` needs a
  CR-stripped, unquoted copy):
  ```bash
  docker build -t opspilot-api:m4.3 ./apps/api
  docker run --rm -p 3213:3210 --env-file /tmp/clean.env \
    -e DATABASE_SSL_CA=/app/certs/isrg-root-x1.pem opspilot-api:m4.3
  ```
- Running the stack without Docker (API **and** worker in one process tree):
  ```bash
  cd apps/api
  PORT=3210 DOTENV_CONFIG_PATH="D:/ai-ops-copilot/.env" node run-all.mjs
  ```
  Node needs the Windows form of the path; Bash uses `/d/ai-ops-copilot/.env`.
  `PORT=3210` in front is not decoration — see the `dotenv` decision above.
- **An account-wide Neon API key is still active**, minted by `neon init`:
  id `3594363` (`neon-cli-mcp-20261130T131627Z-5e71`). Revoke with
  `neon api-keys revoke 3594363` when the CLI is no longer needed. The app does
  not use it.

## Remaining work

### M4.2/M4.3 leftovers

1. Confirm Upstash eviction is off; revoke the Neon API key.
2. Nothing else: the CA gap is closed, the handoff is current.

### Remaining milestones

| Milestone | Scope | Status |
|---|---|---|
| **M4.3 — API deploy** | Create `opspilot-api` on Render from `render.yaml`; enter `DATABASE_URL`, `MIGRATION_DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, `GEMINI_API_KEY` as `sync: false` secrets and `CORS_ORIGINS` = the Pages origin; `/health` probe | image verified, service **not created** |
| **M4.4 — Web deploy** | Cloudflare Pages from `apps/web/dist`; `VITE_API_URL` is baked in at **build time**; then CORS preflight from the Pages origin, SPA deep link, CSP header with the `sha256-` script hash | web build verified for the Render API origin; Pages project **not created** (settings in `docs/deployment.md` §6) |
| **M4.5 — Demo data** | `scripts/seed-demo.mjs`, six canned questions with citations, one live visitor question; landing copy including the privacy disclosure | **done against the Neon production branch**: seeded, all six questions cited, disclosure in README + login page. One open decision — a paraphrased visitor question can fall under the 0.65 similarity floor and be refused |
| **M4.6 — M5 smoke matrix** | ~15 cases recorded performed/not-performed (auth, dashboard, ingestion, retrieval, ask, investigation, evidence, follow-up, action item, comment, logout, plus 401/403/429/provider-down/empty/cold-start); tenant isolation re-proven on the deployed instance with two orgs | not started |
| **M4.7 — M6 browser E2E** | One Playwright spec + CI job asserting the CSP header and the post-login dashboard; needs a push to `main` | not started |
| **M4.8 — M7/M8 docs** | README refresh (live URL, real metrics, screenshots, assumptions), `docs/portfolio-demo.md`, `docs/phase-7-report.md`, 3–5 min walkthrough | not started |

### Approved but not built (pre-launch gates)

- **Nightly encrypted backup** (`docs/phase-7-audit.md` §12.2): `pg_dump` over a
  **direct** connection, `age`-encrypted before upload, 14-day retention,
  independent restore drill with `scripts/db-restore-verify.mjs`.
- **`scripts/reset-demo.mjs`** (§12.3): `seed-demo.mjs --force` only duplicates;
  it cannot reset a vandalised demo org.
- **Project-wide AI daily budget** (§12.4): today only per-IP, in-process limits
  exist, so a handful of visitors can spend the daily Gemini quota. Proposed fix
  is a Postgres counter, `429` with `budgetResetAt`, `AI_DAILY_BUDGET` default 300.
  This is a code change and needs explicit approval.
- **Privacy disclosure** (§12.5): text written, not yet published; belongs in
  M4.5/M4.8 copy.

## Verification commands (run before reporting any milestone)

```bash
cd apps/api && npm run typecheck
cd apps/api && npm test                    # 348 expected
cd apps/web && npm test
cd apps/web && VITE_API_URL=http://localhost:3210 npm run build   # emits dist/_headers
```

Against the running stack (`node run-all.mjs`, see above):

```bash
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3210/health   # 200
curl -s http://127.0.0.1:3210/ready                                     # database.up, redis.up
```

`/ready` may return 503 for the first seconds after a cold start — expected, and
documented in `docs/deployment.md` §9. Do not "fix" it by raising the probe
budgets.

## Known gaps that are documented, not bugs

- Pooled Neon connections cannot take `DB_STATEMENT_TIMEOUT_MS`.
- `pg` prints `SECURITY WARNING: sslmode 'require' treated as verify-full` on
  every run; harmless, upstream behaviour. (The app strips `sslmode` before `pg`
  sees it, so this only appears where something else supplies the string.)
- Free-tier cold start: first pool connection ≈3.3 s, first Upstash `PING`
  ≈1.3 s; `/ready` budgets are 2000 ms and 1500 ms by design.
- Render sleeps after 15 minutes idle; `/health` is the only correct probe.
- The shipped CA expires 2035-06-04, and a Neon CA change would fail the deploy
  loudly rather than silently — both are recorded in `docs/deployment.md` §4.

## Suggested next step

Create `opspilot-api` on Render from `render.yaml` (runtime docker, free plan,
`dockerContext: ./apps/api`, health check `/health`), enter the five secrets plus
`CORS_ORIGINS`, and confirm the first deploy logs `migrate.target` with
`tls: verify-full`, then `/health` 200 and a cold `/ready` reaching 200.
