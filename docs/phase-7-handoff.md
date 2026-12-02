# Phase 7 handoff — state after M4.8, Phase 7 complete

Read this first. It is written for an agent starting with **no conversation
history**: it records what is done, what is decided, what is verified, and what
remains. The plan it implements is `docs/phase-7-audit.md`; the deployment
manual it produces is `docs/deployment.md`; the closing record is
`docs/phase-7-report.md`.

- Repository: `github.com/Clive-bixby/AI-ops-copilot`, branch `main`.
  `main` and `origin/main` are level at `bc09d8b` (2026-12-01). Three doc files
  are still edited and **uncommitted on purpose** ("Uncommitted doc edits"
  below); nothing else is committed or pushed without being asked.
- Phase 7 covers **M4.1–M4.8** (`docs/phase-7-audit.md` §10) and **all eight are
  done.** M4.1–M4.5 are in the pushed commits through `f39a6f6`; M4.6–M4.8 are
  in `bc09d8b`. The API runs on Render and the web app on Cloudflare Pages, both
  free tier, and the live API answers `/ai/ask` with citations against the Neon
  production branch.
- **The sign-in blocker is cleared** (verified 2026-12-01). `CORS_ORIGINS` on
  Render names the Pages origin, the Pages bundle was rebuilt with the real API
  URL, and a browser sign-up from the Pages origin reaches the dashboard. **The
  sign-in blocker (cleared)** below keeps the values and the evidence in case
  either setting regresses.
- Last verification (M4.8, 2026-12-01): `cd apps/api && npm test` → **348/348**;
  `npm run typecheck` → exit 0; `cd apps/web && npm test` → 17/17;
  `node scripts/smoke-deployed.mjs` → **23/23 performed cases pass, 3 recorded as
  not performed**; `cd e2e && npx playwright test` → **2 passed (24.1 s)** against
  the deployed site. The full record is `docs/phase-7-report.md`.

## Live deployment (verified 2026-12-01)

| Piece | Where | State |
|---|---|---|
| API | `https://opspilot-api-7sw4.onrender.com` — Render service `opspilot-api`, region Ohio, free plan | **up and correct**: `/health` healthy; `/ai/health` → `gemini` / `gemini-embedding-001` / 768; demo login works (role `owner`, org `Northwind Ops (Demo)`); 6/6 documents `processed`; `/ai/ask` → 200 with citations; CORS preflight from the Pages origin now returns `access-control-allow-origin` |
| Web | `https://opspilot-web.pages.dev` — Cloudflare Pages project `opspilot-web` | **live and correct**: serves the post-`f39a6f6` bundle (`index-Vq315BMI.js`, with `demo@opspilot.dev`, the six questions and the Gemini disclosure in it), CSP `connect-src` names the `-7sw4` host, `/copilot` returns the app shell, and browser sign-up lands on the dashboard |
| Database | Neon `production` branch `br-sparkling-meadow-benqxnn9` | seeded by M4.5 |
| Queue | Upstash free tier, TLS | in use; the smoke matrix saw `worker.status: up` and `queue.available: true` |

**The host that is not ours.** `https://opspilot-api.onrender.com` (no
`-7sw4`) is a **different application**, another Render user's. It answers
`/health` with `{"status":"ok","service":"aqyron-api",…}`, returns FastAPI
`404 {"detail":"Not Found"}` for `/ai/health` and `/ready`, and rejects every
origin with a CORS 400. The real service URL is the `-7sw4` host and it must be
**copied from the Render dashboard**, never derived from the service name in
`render.yaml` (Render appends a suffix).

## The sign-in blocker (cleared 2026-12-01)

For the record — these were the two dashboard values, and each is now applied.
Both live outside the repo, so a service recreated from `render.yaml` alone will
not have them:

1. **Render → `CORS_ORIGINS`** = `https://opspilot-web.pages.dev` (exact origin:
   scheme + host, no trailing slash, no path). Render redeploys on save.
   - If the row has no edit control, the service is Blueprint-managed and the
     variable is owned by `render.yaml`. `sync: false` only *prompts* during the
     initial Blueprint creation and is ignored on later syncs, so a value entered
     then cannot be re-entered from a sync. The fix is to give it a literal
     `value:` in `render.yaml` — it is a public origin, not a secret — and push;
     the Blueprint sync applies it. Do that only with the user's OK.
   - If the Environment page has no `CORS_ORIGINS` row at all, the service was
     created as a plain Web Service: use **Add Environment Variable**.
2. **Pages → `VITE_API_URL`** = `https://opspilot-api-7sw4.onrender.com`
   (production). It is baked in at **build time**, so saving the variable
   rebuilds nothing — the deployment had to be retried.

Checked, with the result each time:

| Check | Result (2026-12-01) |
|---|---|
| `OPTIONS /auth/register` with `Origin: https://opspilot-web.pages.dev` | **204** with `access-control-allow-origin: https://opspilot-web.pages.dev` (previously 200 with no header — the browser blocks on that, not on the status) |
| The served bundle's API origin | `opspilot-api-7sw4.onrender.com`, once; the demo-credentials block is in the JS, so this is the M4.5 bundle, not the stale one |
| CSP on `/` | `connect-src 'self' https://opspilot-api-7sw4.onrender.com`; `script-src` keeps `sha256-yg84r5/YreL6ARAdsa70ABlTzIO08wg7/kmKm/yFrWg=`; no `'unsafe-inline'` |
| `POST /auth/register` from the Pages origin | **201**, allow-origin echoed |
| `GET /copilot` | **200** with the app shell, not a 404 |
| The same sign-up in a browser | `e2e/tests/deployed.spec.ts` passes: dashboard reached, session survives a reload |

To re-check after any redeploy: `node scripts/smoke-deployed.mjs` covers P2 (CORS
and the CSP) and A0 (sign-up), and `cd e2e && npx playwright test` covers the
browser path.

`_headers` is a Pages *configuration* file, not a served asset — requesting it
returns the SPA shell. Read the CSP from a response header instead.

The old documented trap still applies: copying the service name instead of the
URL gives the other application's host, and the failure looks like "the API is
down" in the browser.

## What M4.5 changed (`f39a6f6`)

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

## What M4.6–M4.8 added (`bc09d8b`)

| File | Change |
|---|---|
| `scripts/smoke-deployed.mjs` (new) | The M5 matrix against any deployment: 23 cases recorded performed/not performed, exits non-zero on a performed failure. `SMOKE_API_URL` / `SMOKE_WEB_URL` / `SMOKE_ORIGIN` point it elsewhere |
| `e2e/` (new) | `@playwright/test` 1.65.1, one Chromium project, one spec: the served CSP (strict, hash, `connect-src` = the baked API origin) and a browser sign-up that reaches the dashboard and survives a reload |
| `.github/workflows/ci.yml` | A `browser` job, gated `if: github.event_name == 'push'`, because it needs a deployment and it creates an organization. `E2E_BASE_URL` / `E2E_API_URL` are repo variables with the live URLs as defaults |
| `README.md` | Live demo table with the deployed URLs and seeded credentials; a metric table where every figure names the command that produces it; the browser and smoke commands; a plain list of what the demo does not do |
| `docs/portfolio-demo.md` (new) | Three-minute tour, one-screen architecture, data handling, the decisions worth discussing, and a 3–5 minute walkthrough outline |
| `docs/phase-7-report.md` (new) | The matrix, the browser run, verified-versus-read, the open decisions, and the working-tree inventory |

One honest limitation recorded there rather than smoothed over: the smoke matrix
**creates two organizations per run** in the production Neon branch and the API
has no endpoint that deletes an organization (the §12.3 reset gap).

The CI `browser` job **ran on the push that carried `bc09d8b`** (CI run #31) and
passed, so M4.7 is verified in CI as well as locally. That run as a whole is
**red**, but not because of this work: the only failing job is `End-to-end
(compose stack, both images)`, at the step `Seed the demo tenant`, and the same
job fails the same way on `1e2a202` — a README-only commit pushed before this
milestone. See "Known gaps" below; it was not touched, because nothing in
M4.6–M4.8 changes the API, the seed script or the compose stack.

## The 0.65 similarity floor — measured, decision open

All 42 chunk vectors are `gemini-embedding-001` / 768 (no model mismatch) and
related chunks score 0.754, so the index is healthy. At the time of this
measurement every canned question sat in the `low` confidence band, because the
bands then required best ≥ 0.78 **and** average ≥ 0.75 — numbers tuned for
nomic-embed-text, which no `gemini-embedding-001` answer could reach. They were
recalibrated on 2026-12-02 to `0.80` / `0.68` on the best hit alone, and the six
canned questions now read five `medium` and one `high` on the deployed app (see
`docs/phase-5.5-ai-provider-evaluation.md` §1.5); the floor below is unchanged.
The floor is `DEFAULT_MIN_SIMILARITY = 0.65`, clamped in two places —
`normalizeMinSimilarity()` and `getRAGMinSimilarity()`, both
`Math.max(configured, 0.65)` — so no environment variable can lower it, for
`/ai/search` or `/ai/ask`.

Measured with `apps/api/.eval/floor-probe.ts` (gitignored; embeds with the real
`query` role, because Gemini's query and document task types do not share a
geometry — probing with the document role scored every question at 0.80+ and
measured nothing) against the seeded demo org, then end to end by overriding
both clamps to 0.60 and restarting the stack:

| | floor 0.65 | floor 0.60 |
|---|---|---|
| 8 paraphrased questions answered | **7 / 8** | **8 / 8** |
| …"How much replication lag should we expect…" | refused, 1 source | answered, 2 sources |
| canned questions answered | 6 / 6 | 6 / 6 |
| chunks per question (of 42) | 1–8 | 2–8 |

The one refusal was not a broken vector arm: its answer-bearing chunk
(`postgres-capacity-and-pgvector.md`) scores **0.644**, six thousandths below
the floor, while the top hit was a 0.724 postgres log with a single event. At
0.60 the answer quotes the 400 ms figure and the write-then-read rule from that
chunk, each cited. So the floor costs exactly the near-miss chunks — but the
band it unlocks is thin: for the canned questions, 0.60–0.65 admits
checkout-api fatal logs and SEV1 postmortem tickets beside the right document
(pool exhaustion 3 → 8 chunks, rollback 1 → 4, retry storm 2 → 8), and at 0.55
every question matches all 8 chunks, so the floor stops discriminating on a
42-chunk corpus.

**Still the user's decision, and unchanged by M4.6–M4.8.** The smoke matrix added
one more data point to weigh: a paraphrased question about a freshly uploaded
one-chunk runbook was answered with 5 sources, while an investigation phrased
further from the corpus had every candidate withheld by the evidence gate
(`added 0`, then a manual link succeeded). Neither result changes the table
above.

Options, not applied:
1. **0.60** — turns the measured refusal into a correct answer; costs a handful
   of topically-adjacent logs/tickets. Needs the clamp changed in both places
   (or one shared constant), and a re-run of the six-question gate.
2. **Leave 0.65**, and accept that a visitor's phrasing decides whether the demo
   answers — 1 in 8 in this sample.
3. **Raise the corpus** instead (more chunks, better chunking) — the real cause
   is that one document's best chunk scores 0.644 against a question it answers.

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
| `f39a6f6` | M4.5 — seed a demo that answers the questions it advertises, six grounded questions, the §12.5 privacy disclosure |
| `1e2a202` | README author note (pushed separately, before this milestone) |
| `bc09d8b` | M4.6–M4.8 — the deployed smoke matrix, the browser suite and its CI job, the README/portfolio/report docs |

### Uncommitted doc edits (working tree, 2026-12-01)

| File | Change |
|---|---|
| `docs/deployment.md` | Corrected the API URL to the `-7sw4` host; added "copy it from the dashboard" and the missing-`access-control-allow-origin` note |
| `docs/phase-7-audit.md` | Same URL correction |
| `docs/phase-7-handoff.md` | This rewrite (Phase 7 complete, the blocker cleared, M4.6–M4.8 recorded) |

Not committed because the user has not asked. Review them before any commit.

## What M4.3 changed (`86d94d5`)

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
- **The similarity floor stays at 0.65 until the user decides otherwise.** The
  measurement and the options are above; no code or environment change has been
  made for it.
- **The browser suite runs against the deployment on push to `main` only.** It
  needs a deployment to exist and it writes a real organization; a pull request
  has neither.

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
- `e2e/` needs `npm ci && npx playwright install chromium` once on a new
  machine; Chromium is ~200 MB and lives outside the repo.

## Remaining work

### 1. Leftover housekeeping

1. Confirm Upstash eviction is off; revoke the Neon API key (`neon api-keys
   revoke 3594363`) once the CLI is no longer needed.
2. Decide the similarity floor (0.65 vs 0.60 vs a bigger corpus) — **the
   user's call**, measurement above.
3. Decide whether the three uncommitted doc edits are ready to commit.
4. `docs/phase-7-report.md` §4 records that the README has **no screenshots**:
   the M4.8 criteria mention them and they were left out deliberately, because a
   captured UI goes stale. Add them only if the user asks.

### Remaining milestones

| Milestone | Scope | Status |
|---|---|---|
| **M4.1 — Pre-deploy hardening** | `render.yaml`, migrate-on-boot, `_headers` emitter | **done** (`0271a03`, `ef260b7`) |
| **M4.2 — Data plane** | Neon + Upstash, verify the target, migrate, record the CA | **done** (`a7b7669`, `77d5bc1`) |
| **M4.3 — API deploy** | Render service + env, `/health` probe | **done** — service healthy at the `-7sw4` host; `/health`, `/ai/health`, login and `/ai/ask` verified. `CORS_ORIGINS` now names the Pages origin, so the blocker this row used to record is closed (`86d94d5`, `83ae46f`) |
| **M4.4 — Web deploy** | Cloudflare Pages, `VITE_API_URL` at build time, CORS round-trip | **done** — preflight returns the allow-origin header, the bundle carries the right host, `/copilot` serves the shell, the CSP keeps its `sha256-` hash (`d3b1e28`) |
| **M4.5 — Demo data** | Seed, six canned questions, landing copy with the privacy disclosure | **done** (`f39a6f6`). One open decision — the 0.65 floor refuses 1 of 8 sampled paraphrases |
| **M4.6 — M5 smoke matrix** | ~15 cases performed/not-performed, tenant isolation re-proven with two orgs | **done** (`bc09d8b`): 23/23 performed cases pass, 3 recorded not performed (provider-down, logout, expired token); two real orgs, foreign reads 404, spoofed org header 403 |
| **M4.7 — M6 browser E2E** | One Playwright spec + CI job (CSP header, post-login dashboard) | **done** (`bc09d8b`): 2 passed locally against the deployment, and the `Browser (deployed app)` job **passed in CI run #31** on the push that carried the commit |
| **M4.8 — M7/M8 docs** | README refresh, portfolio doc, phase report, walkthrough | **done** (`bc09d8b`): README with live URLs and a traceable metric table, `docs/portfolio-demo.md` with the 3–5 minute outline, `docs/phase-7-report.md`. Screenshots omitted on purpose |

### Approved pre-launch gates (partially built)

- **Nightly encrypted backup** (`docs/phase-7-audit.md` §12.2): `.github/workflows/backup.yml`
  is in place — `age`-encrypted before upload, 14-day artefacts, a no-secret
  restore drill, and a production job that only runs on explicit dispatch. The
  `schedule:` trigger is deliberately still absent and no secret exists yet; see
  `docs/backup-restore.md` §7.
- **`scripts/reset-demo.mjs`** (§12.3): `seed-demo.mjs --force` only duplicates;
  it cannot reset a vandalised demo org. M4.6 made this concrete — every smoke
  run registers two organizations and nothing in the app can delete one.
- **Project-wide AI daily budget** (§12.4): today only per-IP, in-process limits
  exist, so a handful of visitors can spend the daily Gemini quota. Proposed fix
  is a Postgres counter, `429` with `budgetResetAt`, `AI_DAILY_BUDGET` default 300.
  This is a code change and needs explicit approval.
- **Privacy disclosure** (§12.5): published in `f39a6f6` — README §12.5 and the
  login page. `docs/portfolio-demo.md` now repeats it.

## Verification commands (run before reporting any milestone)

```bash
cd apps/api && npm run typecheck
cd apps/api && npm test                    # 348 expected
cd apps/web && npm test                    # 17 expected
cd apps/web && VITE_API_URL=http://localhost:3210 npm run build   # emits dist/_headers
```

Against the deployment:

```bash
node scripts/smoke-deployed.mjs            # 23/23 performed, exit 0
cd e2e && npx playwright test              # 2 passed
```

Against the running stack (`node run-all.mjs`, see above):

```bash
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3210/health   # 200
curl -s http://127.0.0.1:3210/ready                                     # database.up, redis.up
```

`/ready` may return 503 for the first seconds after a cold start — expected, and
documented in `docs/deployment.md` §9. Do not "fix" it by raising the probe
budgets.

The smoke matrix spends real free-tier quota (one upload, two tickets, three log
lines, two questions, two searches, one evidence collection) and leaves two
organizations behind on the production branch. That is why it is a manual check
and not part of CI.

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
- The demo database now carries the smoke matrix's test organizations, and no
  endpoint deletes an organization; they are invisible to visitors but they are
  rows. See the reset-demo gap above.
- **CI was red on `main` from `f39a6f6` to this fix, and it was a regression, not
  pre-existing.** `End-to-end (compose stack, both images)` failed at `Seed the
  demo tenant`. `f39a6f6` added `verifyCannedQuestions()`, which asks the six
  canned questions through `POST /ai/ask`; the compose overlay had an embedding
  stub but no generation provider, and `GEMINI_API_KEY` is empty in CI, so all six
  returned `502 {"error":"GEMINI_API_KEY is required to generate an answer"}` and the
  seed exited 1. Run `46617995158` (`d3b1e28`, before `f39a6f6`) is green, so the
  step had worked until that commit. Fixed by adding `apps/api/e2e/llm-stub.mjs` —
  an OpenAI-compatible chat stub — to `docker-compose.e2e.yml`, with
  `LLM_PROVIDER=openai-compatible`; the six-question gate is unchanged and still
  fails the job when a canned question cannot cite anything. Not yet observed
  green in CI: the next push is the verification.

## Prompt for the next chat

Paste the block below at the start of a new chat in this workspace.

```text
Read docs/phase-7-handoff.md first, then docs/phase-7-audit.md §10 and
docs/deployment.md. You are continuing OpsPilot AI (this repo, main) on a $0
budget: API on Render, web on Cloudflare Pages, database on Neon's production
branch, queue on Upstash.

State: Phase 7 is complete. M4.1-M4.5 are in f39a6f6 and M4.6-M4.8 (the deployed
smoke matrix, the Playwright suite and its CI job, the README/portfolio/report
docs) are in bc09d8b. Both dashboard settings that blocked sign-in are live, and
sign-up works in a real browser: the API allows https://opspilot-web.pages.dev
and the Pages bundle was rebuilt with VITE_API_URL =
https://opspilot-api-7sw4.onrender.com. The handoff records the evidence.

Three doc files are still edited and uncommitted on purpose: this handoff,
docs/deployment.md and docs/phase-7-audit.md. Nothing else is committed or
pushed without being asked.

Open items, all the user's call: the similarity floor (0.65 vs 0.60 vs a bigger
corpus -- measured in the handoff, do not change it unasked), whether to build
the approved-but-unbuilt gates (nightly encrypted backup, scripts/reset-demo.mjs,
a project-wide AI daily budget), and whether the three doc edits should be
committed. Two housekeeping items: confirm Upstash eviction is off, and revoke
the Neon CLI API key 3594363 once the CLI is no longer needed.

Rules: never commit or push until I ask; never touch .kilo/ or
stitch_opspilot_ai_product_redesign/; never print a secret; no new features, no
schema change, no paid tier; preserve the CSP, auth, tenant isolation, the
migrations ledger and the retrieval pipeline; do not weaken tests; tell me
plainly what you verified versus what you only read.

The one red job on main ("End-to-end (compose stack, both images)", step "Seed
the demo tenant") was a regression from f39a6f6, not pre-existing: that commit
made the seed ask its six canned questions through /ai/ask, and the compose
overlay had no generation provider, so every question was a 502
("GEMINI_API_KEY is required to generate an answer") and the seed exited 1.
It is fixed with apps/api/e2e/llm-stub.mjs and LLM_PROVIDER=openai-compatible
in docker-compose.e2e.yml; the six-question gate is unchanged. Check the next
CI run before trusting that it is green.
```
