# Deploying OpsPilot AI

This document covers putting OpsPilot on the internet for **$0 of recurring cost**,
using the architecture that already exists: React, Express, PostgreSQL with
pgvector, Redis with BullMQ, and Docker. Nothing here requires a microservice, a
managed orchestration layer, or a paid API.

It states limits and costs explicitly, because a deployment you cannot reason
about is not production-ready, it is just running.

Free-tier figures were checked against each provider's own pricing and docs on
**2026-11-23**, and re-checked on **2026-11-27** during the Phase 7 audit
(`docs/phase-7-audit.md`), which corrected the Fly.io row. The Redis row was
corrected again on **2026-11-28**: the audit's choice, free Redis Cloud
Essentials, turns out to have no TLS at all, so it was replaced with Upstash.
See §3. They change; re-check before you rely on them.

The Neon and Upstash paths below were then exercised end to end on
**2026-12-01** against real free-tier projects, through this application's own
code rather than a scratch client. §4.2 records what that proved, and §9 what a
cold `/ready` still does while the dependencies wake.

---

## 1. The three things that block a free deployment

Everything else is configuration. These three are structural:

1. **Embeddings needed a local Ollama server.** Ollama runs a model on the host
   CPU and cannot be installed on a free container platform. Solved by
   `EMBEDDING_PROVIDER` (`gemini` | `openai-compatible` | `ollama` | `fixture`) —
   see §5.
2. **The API and the worker shared a filesystem.** The API writes the uploaded
   file; the worker parses it. Split across two platform services, the worker
   gets a path that does not exist. Solved by running both processes in **one**
   container (`apps/api/run-all.mjs`).
3. **Migrations have no pre-deploy hook.** Compose runs them as a gated one-shot
   job; a PaaS gives you a start command. Solved by running `db:migrate`
   explicitly (§7).

---

## 2. Recommended topology

```
                 ┌──────────────────────────────┐
  browser ──────► │ static web (CDN, free)       │  Cloudflare Pages / Netlify
                 │  dist/ from apps/web         │
                 └──────────┬───────────────────┘
                            │ HTTPS + CORS (API origin)
                 ┌──────────▼───────────────────┐
                 │ one application container     │  Render free (Fly needs a card)
                 │  ├─ node src/index.ts  :3000  │
                 │  └─ node src/workers/…        │
                 └───────┬──────────────┬────────┘
                         │              │
              ┌──────────▼───┐   ┌──────▼────────┐
              │ Postgres      │   │ Redis         │
              │ + pgvector    │   │ (BullMQ)      │
              │ Neon free     │   │ Upstash (TLS) │
              └───────────────┘   └───────────────┘
                         │
              ┌──────────▼───────────────┐
              │ embeddings (see §5)       │
              │ Gemini free tier          │
              └──────────────────────────┘
```

Two alternatives, each with a real trade-off:

- **One machine you already own** (home server, NAS) with free Cloudflare Tunnel:
  the full stack including Ollama, no cold starts, no quotas. Costs nothing but
  your hardware being up. Use `docker-compose.yml` unchanged.
- **A split API + worker** on a platform with real shared storage. Correct, but
  it needs a paid disk or object storage; that is out of scope for $0.

---

## 3. Free tiers, as they actually are

| Need | Service | Free allowance | The catch |
|---|---|---|---|
| Postgres + pgvector | **Neon** | 1 GB storage/project, 100 CU-hours/project/month, autoscale to ~2 CU (≈8 GB RAM), ~112 connections on the smallest compute, 6-hour restore window | Compute sleeps after 5 minutes idle and wakes on the next query (fast); 100 CU-hours is roughly **less than 24/7** at the minimum compute unit, so an always-busy instance will suspend for the rest of the month |
| Postgres + pgvector | Supabase | 500 MB/project, 2 projects | Pauses after ~a week idle and needs a manual restore; no backups on free |
| Postgres | Render | 1 GB | The free instance is **deleted after ~30 days**. Do not use it. |
| Redis | **Upstash (Free)** | 250 MB, **500K commands/month**, 10 GB bandwidth/month, TLS (`rediss://`), no card | **Selected.** It is the free tier that encrypts the connection. The catch is a command budget instead of a size limit — arithmetic below |
| Redis | Redis Cloud Essentials (free) | 30 MB, 100 ops/sec, 30 connections, no cap on commands | **Rejected: the free plan cannot do TLS.** Redis's docs are explicit — *"TLS is not available for Free Redis Cloud Essentials plans"* — so `REDIS_URL` would be `redis://` with the password and every queue command in clear text across the public internet. That is a queue anyone on the path can drain or write to, which is exactly what §12 exists to prevent. TLS is on the paid Essentials tier, and this deployment is $0 |
| Container host | **Render (free web service)** | 512 MB RAM, 0.1 CPU | Spins down after 15 minutes with no inbound traffic; ~1 minute cold start; **ephemeral filesystem** |
| Container host | Fly.io "Free" | $5 of usage/month, up to 3 Machines, **a card is required** | Not a card-free fallback: creating the account needs a payment method (a $1, 7-day trial is available without one). It is a credit, not a tier, and the cheapest always-on 256 MB machine is ≈ $2.19 per 30 days, so the credit covers roughly two |
| Static web | Cloudflare Pages / Netlify | Generous free static hosting | None worth mentioning here |
| Container host | Railway | $1 of usage/month or a one-time trial grant | Not a usable free tier |

### The 500K command budget, honestly

An always-on BullMQ worker issues roughly **0.7M commands/month before a single
job runs**: a blocking poll about every 5 s (≈518K), plus this app's heartbeat
every 15 s (≈173K). BullMQ's 30 s stalled-job check pushes an idle month to
≈1.1M. That is why the audit rejected Upstash at first.

What makes it work here is that the container is **not** always on: Render spins
it down after 15 minutes without inbound traffic, so the worker only spends
commands while something is actually happening. A demo that is idle most of the
day stays well inside 500K.

The failure mode is bounded and loud, not a bill: when the allowance is gone
Upstash returns an error, Redis drops out of `/ready`, `/ingestion/health`
reports `queue.available: false`, and uploads are refused with 503 while reads,
search and answers keep working. If the demo ever runs hot for a whole month, the
fix is a paid plan, not a code change.

**512 MB is the real constraint** for the application container: `tsx`, Node, the
pg pool and `pdf-parse` all live there. It is enough for a demo, not for
sustained ingestion of large PDFs. Lower `MAX_DOCUMENT_BYTES` (currently 10 MB)
if you see OOM restarts.

Before you commit to Neon, read the arithmetic honestly: 100 CU-hours/month over
730 hours is ~0.137 CU average, and the smallest compute unit is 0.25 CU. A
database that is never idle will exhaust the allowance and be suspended until
the next month. Scale-to-zero is what makes the free plan work for a demo.

---

## 4. Environment

`apps/api/.env.example` is the full reference. For a hosted deployment these are
the values that matter:

| Variable | Required | Production value | Why |
|---|---|---|---|
| `DATABASE_URL` | yes | Neon **pooled** connection string | Neon's own string carries `?sslmode=require`. The app strips `sslmode` (and `sslrootcert`/`sslcert`/`sslkey`) before handing the string to `pg`, because `pg` lets the URL's mode replace the `ssl` object — the CA below was silently ignored until that was fixed. Keep everything else (`channel_binding`) as Neon writes it |
| `MIGRATION_DATABASE_URL` | when `DATABASE_URL` is pooled | the provider's **direct** (unpooled) string | Migrations take a session-level advisory lock, which a transaction-mode pooler cannot hold. Optional on Neon: `migrate.ts` falls back to `DATABASE_URL_UNPOOLED` (the name `neon env pull` writes) before `DATABASE_URL`. See §7 |
| `DATABASE_SSL` | no | leave unset | TLS is inferred: loopback off, remote on |
| `DATABASE_SSL_CA` | yes in production | `/app/certs/isrg-root-x1.pem` (shipped in the image, set by `render.yaml`) | Turns verification on (`rejectUnauthorized: true`). Without it TLS is encrypted but **unverified**: an attacker between the API and Postgres can present any certificate, and the API logs `db.tls_without_ca` once at startup. Neon's endpoints chain to Let's Encrypt's **ISRG Root X1**, which is the PEM in the image (`apps/api/certs/isrg-root-x1.pem`, sha256 `96:BC:EC:…:08:C6`, valid to 2035-06-04) — a provider with a different CA needs its own file here instead. An unreadable path stops the process. `DATABASE_SSL=false` still wins |
| `REDIS_URL` | yes | Upstash's `rediss://` URL, token included | Ingestion queue; the API degrades without it. The `rediss://` scheme is not optional — §12 |
| `JWT_SECRET` | yes | `openssl rand -hex 32` | The compose default is a placeholder |
| `JWT_EXPIRES_IN` | no | `1d` | The token cannot be revoked, so keep it short |
| `CORS_ORIGINS` | yes | the exact web origin, e.g. `https://opspilot.pages.dev` | Empty means **no** cross-origin browser access in production |
| `TRUST_PROXY` | yes (behind a router) | `1` | Without it the rate limiters key every client on the proxy's IP |
| `EMBEDDING_PROVIDER` | yes | `gemini` | The free-tier key already used for generation; see §5 |
| `EMBEDDING_MODEL` | no | `gemini-embedding-001` | The provider's default, pinned: changing it re-indexes the corpus, because vectors from two models are not comparable |
| `GEMINI_API_KEY` | for analysis | your own key | `/ai/ask`, investigation analysis and follow-ups |
| `LLM_MODEL` | no | `gemini-3.5-flash-lite` | The measured default (`docs/phase-5.5-decision.md`); `GEMINI_MODEL` is the older alias |
| `ENABLE_DEV_ENDPOINTS` | no | `false` | `/ai/test-*` stay dark |
| `HEALTH_DETAIL` | no | `false` | `true` adds dependency errors to `/ready` |
| `DB_POOL_MAX` | no | `5` on a 512 MB host | Neon caps connections; a smaller pool is safer |
| `DB_STATEMENT_TIMEOUT_MS` | no | leave the default | Not sent on a pooled connection: Neon's pooler rejects the startup parameter (`08P01`). A transaction-mode pooler cannot enforce a session GUC either, so the ceiling applies to direct and self-hosted connections only |
| `INGESTION_CONCURRENCY` | no | `1` on a 512 MB host | Each concurrent job holds a parse + embed in memory |
| `AI_DAILY_BUDGET` | no | `300` | Project-wide ceiling on generation requests per UTC day: `/ai/ask`, investigation analysis and follow-ups. The free tier allows 500/day, so the default leaves room for the deploy seed, retries and the last visitor of the day — §4.3 |
| `AI_EMBEDDING_DAILY_BUDGET` | no | `700` | The same ceiling for embedding requests: ingestion batches, the query embedding on every `/ai/ask` and `/ai/search`, the dev test routes. The free tier allows ~1000/day |

`PORT` defaults to 3000. The web build needs `VITE_API_URL` **at build time** —
it is inlined by Vite, so changing the API URL means rebuilding the web image.
The web container also needs the same value at **run time**: `server.mjs` puts
it in the `Content-Security-Policy` `connect-src`, so a mismatch lets the page
load but blocks every API call. `docker-compose.yml` passes it to both stages.

### 4.1 Data handling — what leaves the deployment

| Path | Leaves the deployment | Terms to accept |
|---|---|---|
| Generation (`/ai/ask`, analysis, follow-ups) | the question and up to 12 evidence excerpts (≤ 1 200 chars each) | **The Gemini free tier is an "Unpaid Service"**: Google may use inputs and outputs to improve its products, and reviewers may read them. The paid tier does not. |
| Embeddings, `gemini` (**public demo default**) | every chunk at ingest, and every search query | the same Unpaid Service terms as generation: Google may use inputs and the resulting text to improve its products |
| Embeddings, `ollama` or a self-hosted `openai-compatible` | nothing off the machine | your own |
| Embeddings, hosted `openai-compatible` | every chunk, at ingest and at search | that provider's terms — verify before ingesting anything private |
| Logs and metrics | no prompt or response text | `aiMetrics` records counts, lengths, model and timing |

Publish one sentence wherever the demo is announced: *"This demo sends questions, uploaded document text and
evidence excerpts to Google's Gemini API on the free tier, which may use them to improve its products — do not
paste real credentials or customer data."*

The $0 demo therefore runs `EMBEDDING_PROVIDER=gemini` on that same key: the seeded corpus, an uploaded
document and a visitor's own question all embed for real, which is the only way the demo can answer something it
was not seeded with. `fixture` stays in the codebase for CI, where recorded vectors keep a run deterministic; it
is not the demo setting. A self-hosted `ollama` or `openai-compatible` endpoint keeps everything on your machine
if the free tier's terms are unacceptable — the cost is the machine.

### 4.2 Verified against the real services (2026-12-01)

Section 3 quotes provider docs. This section is what actually happened against a
free Neon project (Postgres 17, `pgvector`) and a free Upstash database, using
the running API and worker.

| Step | What was observed |
|---|---|
| Provisioning | `neon init` linked the branch; `neon deploy` pulled five variables — `DATABASE_URL` (pooled), `DATABASE_URL_UNPOOLED`, `NEON_BRANCH`, `NEON_BRANCH_ID`, `NEON_FUNCTION_HOST_SUFFIX` — with no duplicate keys and without touching the other variables already in `.env` |
| Migrations | `db:migrate` logged `migrate.target` with the **direct** host (`ep-….neon.tech`, no `-pooler`), `source: DATABASE_URL_UNPOOLED`, `tls: encrypted-unverified`, then applied 10 migrations; `schema_migrations` and every application table were present afterwards |
| Readiness | `/ready` 200 with `database.up` at 265–282 ms warm and `redis.up` at 1265 ms on the first probe after connecting |
| Auth | `POST /auth/register` 201, `GET /auth/me` 200, `GET /organization/members` 200 with the owner membership registration created |
| Ingest | `POST /tickets/ingest` 201 → `count 2`, `jobsQueued 2`, `indexingError null` |
| Worker | `worker.started` (concurrency 2), then `ingestion.ticket_indexed` twice with `embeddingModel: gemini-embedding-001`, `embeddingDimensions: 768`, and `worker.job_completed` twice; `GET /ingestion/jobs` reported `succeeded` for both |
| Queue drain | Upstash `bull:*` keys afterwards: `wait 0`, `active 0`, `completed 2`, `failed 0` |
| Retrieval | `POST /ai/search` 200, one hit from the ingested ticket — the vector round-tripped through pgvector and came back through the app's own hybrid search |
| Upstash transport | TLS handshake plus `PING` through the app's `redis` client: `PONG`, Redis 8.4.0, 1.35 s for the first one on a fresh connection |

Two connection facts this run made concrete, both now encoded in the code:

- **The pooler rejects `options=`.** Sending `statement_timeout` as a startup
  parameter fails with `08P01 unsupported startup parameter in options:
  statement_timeout`. `core/db.ts` therefore omits `DB_STATEMENT_TIMEOUT_MS` on a
  pooled host (see the §4 table), which is correct anyway: a transaction-mode
  pooler cannot hold a session GUC.
- **`dotenv` never overrides the process environment.** A variable already
  exported by the shell shadows the same key in `.env`, silently. The first run
  here listened on a random port because the shell exported `PORT=0` while
  `.env` said `PORT=3210`, and the log line read `"port":0`. If the API is not
  on the port you expect, compare `process.env` with the file before editing
  anything else.

What this did **not** prove: a deploy on Render itself, a certificate-verified
TLS connection (`DATABASE_SSL_CA` was unset at the time, so the connection was
encrypted but unverified), or retrieval quality — the single search hit was a
smoke test of the round trip, not a measurement. The CA gap is closed since: the
image ships ISRG Root X1 and the container connected with verification on and no
`db.tls_without_ca` (M4.3).

### 4.3 The daily AI budget, and the 429 it returns

Both quotas are per **project**, not per IP: one Gemini key serves generation and
embeddings, and the free tier's ceiling is per day per key. A per-IP limiter
cannot bound that — its counter lives in one process, and a deployment is one
process that can be restarted. `ai_budget_daily` (migration `0011`) therefore
holds one row per UTC day with `generation_count` and `embedding_count`, and a
single statement both decides and increments, so two concurrent requests cannot
both read "299 of 300" and both proceed.

The two variables above are the only knobs. They are read per request, so
changing one is a variable change and a restart, not a deploy.

| Charged where | What it covers |
|---|---|
| `chargeBudget("generation")` before retrieval in `answerQuestion` | every `/ai/ask` question, one charge each, before the query embedding is spent |
| `chargeBudget("generation")` in `generateJsonResponse` | investigation analysis and follow-up questions |
| `chargeBudget("embedding")` in `generateEmbeddings` | ingestion batches, the query embedding on `/ai/ask` and `/ai/search`, the dev test routes |
| `assertBudgetAvailable("embedding")` before hashing in the upload route | refuses an upload that would only fail in the background; a peek, so it counts nothing |

An exhausted budget is a **429**, not a provider error: the provider did nothing
wrong, and `502` would send an operator looking for an outage.

```http
HTTP/1.1 429 Too Many Requests
Retry-After: 35913
Content-Type: application/json
```

```json
{
  "error": "The daily AI generation budget is spent (300 of 300 used since 00:00 UTC). It resets at 2026-12-03T00:00:00.000Z.",
  "budget": {
    "kind": "generation",
    "used": 300,
    "limit": 300,
    "resetAt": "2026-12-03T00:00:00.000Z"
  },
  "requestId": "6f1c…"
}
```

`Retry-After` is whole seconds until the counters reset, at the next midnight
UTC. That is deliberately early: the provider resets at midnight Pacific, so the
budget cannot outlive the quota it protects, even across a daylight-saving
change. `requestId` is present when the process assigned one, as on every other
error. Neither the message nor the body names the API key or the provider host.

The counters are never decremented — a timeout, a malformed response or a retry
still spends the provider's quota, so refunding would make the budget lie. The
per-IP limiters are unchanged and still apply first. Two failure modes are
closed on purpose: a limit of `0` or less refuses every request instead of
silently allowing them, and a database error propagates, so an unreachable
counter refuses the provider call rather than permitting it.

An ingestion job that meets a spent budget is not failed: it returns to `queued`
with its attempt refunded, logs `ingestion.job_deferred_budget`, and BullMQ's
backoff retries it after the reset. The document is worth indexing tomorrow; a
failed job and a wasted upload are not.

---

## 5. Embeddings on a free host

`EMBEDDING_PROVIDER` selects the backend. Ingestion and search do not know which
one is running.

| Mode | What it needs | Use it when |
|---|---|---|
| `gemini` | `GEMINI_API_KEY`, model `gemini-embedding-001` (768 dimensions via `outputDimensionality`) | **The $0 deployment.** Real vectors, so the seeded corpus, an upload and a visitor's own question all work |
| `openai-compatible` | `EMBEDDING_BASE_URL`, usually `EMBEDDING_API_KEY`, a 768-dimension model | Another provider, or a self-hosted endpoint you control |
| `ollama` | a reachable Ollama with `nomic-embed-text` | Local development, or a machine you control |
| `fixture` | the recorded vectors in `apps/api/src/evaluation/embeddingFixtures.json` | **CI and offline tests only.** No service is called, and it cannot embed anything unrecorded |

Two rules that are not negotiable:

- **The width is 768.** `source_chunks.embedding` is `VECTOR(768)`. A model that
  cannot produce 768 dimensions needs a migration first — and switching models
  re-indexes the corpus, because vectors from two models are not comparable.
- **Fixture mode only knows recorded text.** It never invents a vector, so a
  search query or an upload outside `embeddingFixtures.json` fails with an
  explicit error. That is why it is the CI setting and not the demo one. After
  the corpus or the model changes, re-record it with `cd apps/api && npm run
  embed:demo-fixtures` (`-- --dry-run` to preview); it reads the seeded demo
  organization and keeps every existing key, including CI's.

### Demo deployment (recommended for a portfolio link)

```bash
EMBEDDING_PROVIDER=gemini
EMBEDDING_MODEL=gemini-embedding-001   # the provider's default, pinned
GEMINI_API_KEY=…
```

`GET /ai/health` probes both providers and reports the model, the width and the
failure if either is misconfigured, so the state is visible without a request of
your own.

What such a deployment demonstrates: the seeded corpus, uploads, citations and a
question someone types. What it costs: the free tier's quota, shared by every
visitor (§10), and the terms in §4.1.

---

## 6. Building and running

### Single container, one machine (test this locally first)

```bash
JWT_SECRET=$(openssl rand -hex 32) \
APP_PORT=3100 WEB_PORT=4273 \
EMBEDDING_PROVIDER=gemini \
GEMINI_API_KEY='…' \
docker compose -f docker-compose.single.yml up --build
```

- web: http://localhost:4273
- API: http://localhost:3100, readiness at `/ready`

The `app` service runs `node run-all.mjs`: two processes, one container, one
filesystem. Each process drains on SIGTERM; the supervisor forwards the signal to
both and exits non-zero if either dies unexpectedly, so the platform restarts a
half-dead container instead of serving API traffic with a dead worker.

### A platform that expects one container

Build the API image and run it with the platform's environment:

```bash
docker build -t opspilot-api apps/api
docker run -p 3000:3000 \
  -e NODE_ENV=production \
  -e PORT=3000 \
  -e DATABASE_URL='postgres://…:5432/opspilot?sslmode=require' \
  -e REDIS_URL='rediss://…' \
  -e JWT_SECRET="$(openssl rand -hex 32)" \
  -e CORS_ORIGINS='https://your-web-origin' \
  -e TRUST_PROXY=1 \
  -e EMBEDDING_PROVIDER=gemini \
  -e GEMINI_API_KEY='…' \
  -e DB_POOL_MAX=5 \
  -e INGESTION_CONCURRENCY=1 \
  opspilot-api node run-all.mjs
```

That is what the image already does: its `CMD` runs the migrations and only then
starts `run-all.mjs`, so deploying the image is the whole start command. No
custom command is needed, and `render.yaml` in this repository is the
reproducible Render configuration (the blueprint sets no start command and no
dashboard-only setting).

Point the platform's health check at **`/health`**, not `/ready`. `/health` does
no I/O; `/ready` queries Postgres, and a database that scaled to zero can take
longer than a 5-second probe window to answer — failing a deploy that is
actually fine. Keep `/ready` for monitoring and for humans.

On Fly, `fly launch` with the same image, `[http_service] internal_port = 3000`,
and the same `/health` probe. (Fly needs a card; see §3.)

### The web build

`apps/web` builds to static files. Either:

- **CDN (recommended):** build with `VITE_API_URL=https://your-api`, publish
  `apps/web/dist`. `apps/web/public/_redirects` provides the SPA fallback so a
  hard refresh on `/investigations/:id` returns `index.html`.

  Cloudflare Pages settings (dashboard → Workers & Pages → Create → Pages →
  connect the repository):

  | Setting | Value |
  |---|---|
  | Project name | `opspilot-web` (this becomes `https://opspilot-web.pages.dev`) |
  | Production branch | `main` |
  | Framework preset | None |
  | Root directory | `apps/web` |
  | Build command | `npm ci && npm run build` |
  | Build output directory | `dist` |
  | Environment variable | `VITE_API_URL=https://opspilot-api-7sw4.onrender.com` |

  `VITE_API_URL` is **inlined by Vite at build time**, so it is not a runtime
  setting: changing it means a new build. It also becomes the CSP
  `connect-src` origin through `apps/web/scripts/csp.mjs`, so a wrong value
  fails the build rather than silently shipping a page that cannot call the API.
  `apps/web/.nvmrc` pins Node 22 for the build image.

  **Copy the API URL from the Render dashboard; do not derive it from
  `render.yaml`.** The service is named `opspilot-api`, but `onrender.com`
  subdomains are global, so when the name is taken Render appends a suffix — this
  deployment is `https://opspilot-api-7sw4.onrender.com`. Assuming the name
  pointed the first Pages build at another service on that hostname, which
  answered `/health` with its own app and rejected every preflight with a
  missing `access-control-allow-origin`, so the site reported "Cannot reach the
  OpsPilot API" while the API itself was healthy. `CORS_ORIGINS` on Render must
  name the Pages origin exactly (`https://opspilot-web.pages.dev`, no trailing
  slash); when it does not, the preflight still returns 200 but carries no
  `access-control-allow-origin`, which is what the browser blocks on.

  `_headers` is generated by `npm run build` (`scripts/emit-headers.mjs`), not
  committed, and Pages supports the `! ` detach line it uses for
  `Cache-Control`. Cloudflare applies every matching rule, joining duplicate
  header names with a comma, so the `! Cache-Control` under `/assets/*` has to
  stay below the `/*` block.
- **Container:** `apps/web/Dockerfile` serves `dist` with `server.mjs` — a small
  Node static server with immutable caching for `/assets/*`, `no-cache` for
  `index.html`, gzip for text, and the same SPA fallback. No `node_modules` in
  that image.

### Cloudflare Pages and CORS

The Pages project has two kinds of URL:

- **Production**, `https://<project>.pages.dev` — stable, and the only one the
  API should allow.
- **Preview deployments**, `https://<hash>.<project>.pages.dev` — one per branch
  push, unpredictable. They are *not* in `CORS_ORIGINS`, so API calls from a
  preview URL are blocked by the browser; open the production URL to test.

`CORS_ORIGINS` on Render must be the production origin exactly: scheme and
host, **no trailing slash** (`https://opspilot-web.pages.dev`). Empty means no
cross-origin browser access at all in production. Changing it restarts the
service; the API has no hot reload of the allowlist.
---

## 7. Migrations

`apps/api/migrations/*.sql` is the schema source of truth. Applied files are
recorded in `schema_migrations` with a sha256 checksum; editing an applied
migration is refused, so schema changes always arrive as a new file. A Postgres
advisory lock serialises concurrent runs, so two deploys racing here is safe.

```bash
# against the deployment database
DATABASE_URL='postgres://…' npm run db:migrate
```

Where to run it:

- **Compose:** automatic (`migrate` service; `app` waits for it to exit 0).
- **The API image:** automatic. `CMD` is
  `node --import tsx src/scripts/migrate.ts && exec node run-all.mjs`, so a
  deploy migrates first and a failed migration exits non-zero instead of
  starting the API against an old schema. This is what a platform with no
  pre-deploy hook runs.
- **Fly:** `release_command = "node --import tsx src/scripts/migrate.ts"` in
  `fly.toml`, or `fly ssh console -C "npm run db:migrate"`.
- **By hand, against the deployment:** `DATABASE_URL=… npm run db:migrate`.

### The migration connection must not be pooled

`pg_advisory_lock` is a **session-level** lock: Postgres releases it when the
session ends, and another session cannot see it. A transaction-mode pooler hands
a backend to whichever transaction needs one next, so the lock can be taken on
one backend and the unlock issued on another — the lock leaks, and two deploys
racing are no longer serialised. Neon's pooled endpoint (`…-pooler…`) is
PgBouncer in transaction mode, and Neon's own docs list session-level advisory
locks as unsupported there and schema migrations as a direct-connection use case.

So the application uses the pooled `DATABASE_URL` and migrations use
`MIGRATION_DATABASE_URL` when it is set. On Neon that is the same string without
the `-pooler` suffix. `migrate.ts` **refuses to run against a pooled host**
rather than run with a lock it cannot guarantee, and it logs `migrate.target`
(host, database, which variable, TLS state — never the credentials) before the
first statement, so the database being changed is on the record.

A fresh database needs nothing else: `0001` creates the extensions
(`uuid-ossp`, `vector`). On a managed Postgres, the `vector` extension must be
available — Neon and Supabase both provide it.

---

## 8. Seed data for a demo

A fresh deployment is empty, and an empty product demonstrates nothing. Register
once — that creates the user, the organization and an owner membership — then
ingest. Two details cost an hour if you do not know them: the register response
is only `{ token }`, and every tenant-scoped route needs the organization id in
an `x-organization-id` header (the middleware does not fall back to the token).

The repository ships `scripts/seed-demo.mjs`, which does the whole job against a
running deployment — account, six runbooks, tickets, logs and three
investigations — and finishes with a verification summary. It exits non-zero when
a check in that summary fails, so CI treats an empty demo as a failure:

```bash
API_URL=https://your-api node scripts/seed-demo.mjs
```

The demo offers six canned questions. They are the ones the copilot console and
the dashboard show as one-click suggestions, the ones
`apps/api/src/scripts/recordDemoFixtures.ts` records for fixture mode, and the
ones the seed script asks before it exits 0 — a question that comes back without
a citation fails the run:

1. How do we recover from PostgreSQL connection pool exhaustion?
2. What is the rollback procedure for a failed deployment?
3. Why did checkout return 502s after release 2026.11.19-3?
4. What should we do when the payment gateway times out at peak traffic?
5. What does a missing ingestion worker heartbeat mean?
6. Which open tickets need immediate triage?

Each is answerable from the seeded corpus — six runbooks, 14 tickets, 32 log
events — which is the constraint on changing them. A question the corpus cannot
ground answers "No reliable operational context found.", which on a landing page
reads as a broken demo rather than an honest refusal.

It needs the worker running and an embedding provider that can embed new text —
in this deployment, `gemini`. The curl steps below are the same sequence by
hand, kept because they show exactly where those two mistakes bite, and because
a deploy box may not have the repo.

```bash
API=https://your-api

# node, not jq: a deploy box has node (the app runs on it) and may not have jq.
TOKEN=$(curl -s "$API/auth/register" -H 'content-type: application/json' \
  -d '{"email":"demo@example.com","password":"a-long-password","organizationName":"Demo"}' \
  | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>console.log(JSON.parse(s).token))')

# The organization id is a claim in the token (second segment, base64url).
ORG=$(node -e 'console.log(JSON.parse(Buffer.from(process.argv[1].split(".")[1],"base64url")).organizationId)' "$TOKEN")

# A document. The multipart field name is `file`. Note: the files in
# apps/api/data/ are 0-byte placeholders in this repo, so write your own.
printf '# Checkout runbook\n\nGateway timeouts start with the connection pool.\n' > /tmp/runbook.md
curl -s "$API/documents/upload" \
  -H "authorization: Bearer $TOKEN" -H "x-organization-id: $ORG" \
  -F "file=@/tmp/runbook.md"

# Logs: a JSON array, or {"logs": [...]}. The files in `apps/api/data/` are
# 0-byte placeholders, so send entries inline rather than uploading them.
curl -s "$API/logs/ingest" \
  -H "authorization: Bearer $TOKEN" -H "x-organization-id: $ORG" \
  -H 'content-type: application/json' \
  -d '[{"level":"error","message":"Payment gateway timeout","timestamp":"2026-11-20T09:12:00Z"}]'
```

An upload whose chunks cannot be embedded is accepted (202) and only fails once
the worker picks up the job — a missing key or a spent quota surfaces there.
Check `GET /documents`, where the document shows `processingStatus: failed` and
the reason. Until the last retry, the uploaded original is kept so a retry can
re-read it; it is deleted when parsing succeeds or the attempts run out, so a
document that failed for good must be uploaded again, not reprocessed.

Seeding needs the worker running and an embedder that accepts new text — in this
deployment, the same Gemini key as generation. Copying a corpus embedded
elsewhere does not carry over: a query is embedded at search time, so it must be
embedded by the model that produced the stored vectors.

---

## 9. Verification checklist

Run these against the deployment, in order. Each one catches a different class of
failure. They assume `jq` is installed.

```bash
# 1. Process is alive (no I/O)
curl -fsS https://your-api/health

# 2. Database reachable, Redis status visible
curl -fsS https://your-api/ready | jq

# 3. Embeddings configured, and generation not retired/unset (503 if either is)
curl -fsS https://your-api/ai/health | jq '{healthy, provider, model, dimensions, generation}'

# 4. CORS actually allows the web origin (a preflight, not a direct GET)
curl -s -o /dev/null -D - -X OPTIONS https://your-api/auth/login \
  -H 'Origin: https://your-web' \
  -H 'Access-Control-Request-Method: POST' | grep -i access-control-allow-origin

# 5. The web build is serving the app shell with a revalidating cache header
curl -sI https://your-web/ | grep -i 'cache-control'

# 6. Deep links work (SPA fallback, not a host 404)
curl -s -o /dev/null -w '%{http_code}\n' https://your-web/investigations/anything

# 7. Sign in, then a tenant-scoped read
curl -s https://your-api/auth/login -H 'content-type: application/json' \
  -d '{"email":"demo@example.com","password":"…"}'

# 8. Ingestion is actually being worked on (worker alive, nothing stuck)
curl -fsS https://your-api/ingestion/health \
  -H "Authorization: Bearer $TOKEN" \
  -H "x-organization-id: $ORG" | jq '{jobs, queue, worker}'
```

`worker.status` must be `up` and `jobs.stuckRunning` must be 0 on a healthy
deployment. See §14 for what those numbers mean.

Then in a browser: sign in, check the embeddings badge in the top bar, open
Operations, and run one search. A 200 from `/ready` proves the process and the
database; it does not prove retrieval.

### `/ready` answers 503 for the first seconds after a cold start

Both readiness probes have a hard budget, and a suspended database or a fresh TLS
connection blows through it before it warms up. Measured on the free tier on
2026-12-01:

| Probe | Budget | Cold | Warm |
|---|---|---|---|
| Postgres (Neon after autosuspend) | 2000 ms (`app.ts`) | ~3.3 s to open the first pooled connection | 265–282 ms |
| Redis (Upstash, TLS handshake) | 1500 ms (`core/queue.ts`) | 1.27–1.35 s for one `PING` | tens of ms once connected |

So the first `/ready` calls after a deploy — or after the container and the
database have both been idle — can legitimately return **503** with
`checks.database.down` or `checks.redis.down`, log `health.database_probe_failed`
or `health.redis_probe_failed`, and then return 200 two seconds later with
nothing wrong. Two consequences:

- **Never use `/ready` as the platform health check.** Render probes `/health`
  (`render.yaml`), which performs no I/O. A cold 503 from `/ready` fails a deploy
  that would otherwise have started fine.
- **Retry in monitoring before alerting** — a few attempts over ~10 s — and read
  the payload, not just the status: `database.up` / `redis.up` with their
  latencies is the signal worth paging on.

Raising the budgets is the wrong fix on a free host. They exist so a wedged
dependency is reported in seconds instead of holding a request until the
platform's own timeout.

---

## 10. What $0 does not buy

State these on the product itself rather than discovering them in a demo:

- **Cold starts.** After 15 minutes idle the first request takes ~1 minute. The
  UI shows a spinner; there is no way around it on a free web service.
- **Ephemeral storage.** An upload that arrives just as the container sleeps can
  lose its scratch file. The job is marked failed with a reason and can be
  reprocessed (`POST /documents/:id/reprocess`).
- **One instance.** No zero-downtime deploys, no horizontal scaling. A restart is
  a short outage.
- **Database ceilings.** 100 CU-hours/month and 1 GB on Neon; compute scales to
  zero between requests and takes a moment to wake.
- **No point-in-time recovery** beyond Neon's 6-hour window, and **no backups you
  control**. Export what matters if the data matters.
- **No log search.** One log stream, JSON lines, and `x-request-id` to correlate a
  user-reported error with the line that caused it.
- **A shared, daily AI quota.** The Gemini free tier is counted per project, not
  per visitor: roughly 500 generation requests a day on `gemini-3.5-flash-lite`,
  with embeddings on a separate allowance. The only limits in the code are
  per-IP rate limiters, so a burst of visitors — or one visitor on several
  networks — can spend the day's quota and leave everyone after them with a
  provider error. That is a demo-wide outage until the quota resets.
- **Shared CPU.** Analysis and ingestion are slow; `INGESTION_CONCURRENCY=1` is
  the honest setting.

---

## 11. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `/ready` 503 in the first seconds after a cold start, 200 shortly after | The cold probe exceeded its budget (2000 ms Postgres, 1500 ms Redis/TLS) | Expected. Probe `/health` for liveness and retry `/ready`; see §9 |
| `/ready` 503 | Database unreachable, wrong TLS mode, or pool exhausted | Set `DATABASE_SSL` / `?sslmode=require`; lower `DB_POOL_MAX`; check Neon is not suspended |
| Log says `"server.started","port":0` and nothing answers on the expected port | A shell variable shadowed `PORT`; `dotenv` never overrides the process environment | Unset it, or start with `PORT=3210` in front of the command |
| `/ready` 200 but `checks.redis.down` | Redis unreachable | Ingestion stops, the rest works. Check `REDIS_URL` is the provider's `rediss://` URL |
| `Refusing to migrate over the pooled connection` | Migrations were pointed at a transaction-mode pooler | Set `MIGRATION_DATABASE_URL` to the direct string (§7) |
| `/ai/health` 503, "EMBEDDING_BASE_URL is required" | `EMBEDDING_PROVIDER=openai-compatible` without a URL | Set `EMBEDDING_BASE_URL`, or switch to `gemini` |
| `/ai/health` 503, `generation.error` says "was shut down by Google" | `LLM_MODEL` / `GEMINI_MODEL` names a retired model, so every analysis would 404 | Set a current model; `docs/phase-5.5-decision.md` names the one measured here |
| `/ai/health` 503, `generation.model` is `unconfigured` | Unknown `LLM_PROVIDER`, or `openai-compatible` with no `LLM_MODEL` | Fix `LLM_PROVIDER`; set `LLM_MODEL` |
| "has not been recorded" on upload or search | `EMBEDDING_PROVIDER=fixture` is set and the text was never recorded | Fixture is the CI setting. Set `gemini` (or another live provider); see §5 |
| Ingestion stops and `queue.available: false`, with an Upstash quota error in the log | The 500K/month free command allowance is spent | Reads, search and answers keep working. Wait for the monthly reset or move to a paid plan (§3); nothing is billed either way |
| Browser blocks every request (CORS) | `CORS_ORIGINS` does not contain the exact origin | Set it to the scheme+host with no trailing slash, then redeploy |
| Everyone gets 429 at once | `TRUST_PROXY` unset behind a platform router | Set `TRUST_PROXY=1` |
| Uploads fail right after a quiet period | Container was asleep and the scratch file was lost | Retry the upload; see §10 |
| `Migration … changed after it was applied` | An applied migration file was edited | Revert the edit and add a new migration |
| Jobs sit on `running` after a restart | The worker was killed mid-job; the ledger row outlives it | Wait for one sweep (`INGESTION_STALE_JOB_MS`, 10 min by default) or restart the container; check `jobs.stuckRunning` in `/ingestion/health` |
| `/ingestion/health` reports `worker.status: missing` | No worker has beaten for 45 s: the worker process died, or only the API is running | Check the container log for `worker.started`; both processes run in one container (§3) |
| `/ingestion/health` reports `queue.available: false` | Redis unreachable, so ingestion is stopped while the rest of the API works | Check `REDIS_URL`; recovered jobs stay queued until Redis returns |
| Reprocess answers 409 `source_file_unavailable` | The upload was deleted before any text was extracted; there is nothing to re-index | Upload the file again. See §14 |
| Upload accepted but the document never leaves `pending` | No worker: nothing consumes the queue | `/ingestion/health` shows `worker.status: missing`; restart the container |
| Deploy fails its health check while the log shows `server.started` | The platform is probing `/ready` and the database is still waking | Probe `/health` (liveness); keep `/ready` for monitoring |
| Analysis, search or ingestion fails with a provider error | `GEMINI_API_KEY` missing or out of quota (generation and embeddings are separate quotas) | Set the key; a free-tier quota resets daily |

---

## 12. Security settings that are not optional in production

- `JWT_SECRET` must be at least 32 characters and not a placeholder. The API now
  **refuses to start** in production otherwise, because a known signing key lets
  anyone mint a token for any user. Generate one with `openssl rand -hex 32`.
- `JWT_EXPIRES_IN` defaults to `1d`. A token cannot be revoked before it expires,
  so a long lifetime is a long window for a stolen one.
- `CORS_ORIGINS` is an explicit list. There is no wildcard support, and an empty
  value blocks all cross-origin browser access.
- `TRUST_PROXY` takes a **hop count** (`1` for one platform router) or an address
  list. Without it every client shares the proxy's IP, so one rate-limit bucket
  covers everyone. `TRUST_PROXY=true` is refused on purpose: it would trust a
  client-supplied `X-Forwarded-For` and let anyone skip the limiter.
- `REDIS_URL` must be `rediss://` with the provider's token (the URL embeds it), and its port must not be published. `docker-compose.yml` binds it to `127.0.0.1` for exactly this reason: an unauthenticated Redis reachable from a network is a queue anyone can drain or write to, and this one carries ingestion jobs. This is also why the deployment uses Upstash rather than the free Redis Cloud tier: the free tier has no TLS, so its `redis://` URL would put that token on the wire in clear text.
- `ENABLE_DEV_ENDPOINTS=false`. The `/ai/test-*` routes stay dark.
- `HEALTH_DETAIL=false` unless you are debugging: the detail can name internal
  hosts and ports.
- Keep `DB_POOL_MAX` below the provider's connection cap.
- Rotate `JWT_SECRET` by redeploying: every existing session is invalidated, which
  is the intended effect and the only revocation mechanism today.

---

## 13. Known security limitations

Stated plainly so nobody assumes a guarantee this system does not make:

- **The browser keeps the token in `localStorage`.** Any script that runs on the
  page can read it. Helmet and a static bundle with no third-party scripts reduce
  the exposure; moving the token to an `HttpOnly` cookie is the real fix and it
  changes the CSRF story, so it is a decided trade-off, not an oversight.
- **No revocation, no refresh tokens.** A token is valid until it expires (one day
  by default). Disabling an account does not invalidate the tokens already issued
  to it; rotating `JWT_SECRET` invalidates all of them.
- **No MFA, no password reset, no email verification.** Registration is open to
  anyone who can reach the API. That is deliberate for a demo deployment; a real
  one needs an invitation or a verified domain in front of it.
- **Rate limits are per process.** One instance means one bucket; two instances
  behind a balancer would each allow the full budget. A shared store (Redis) is
  the fix when that matters.
- **No WAF, no IP reputation, no request signing.** The API trusts the transport
  and the platform's TLS. Upload size, JSON body size and query length are
  bounded, which is the part that protects memory, not availability.
- **Uploads are validated by extension, not content.** A `.pdf` that is not a PDF
  fails in the parser with a recorded reason; it is not executed or served back.

---

## 14. When an ingestion job dies with the process

A free host restarts on its own schedule: a deploy, an idle spin-down, an OOM
kill. The worker can be killed between "this job started" and "this job
finished", which leaves a row in `ingestion_jobs` marked `running` with nothing
alive that could move it. The UI showed "processing" indefinitely.

The worker sweeps for that state. At start, and every
`INGESTION_RECOVERY_INTERVAL_MS` (60 s), it looks for rows left in `queued` or
`running` that have not changed for `INGESTION_STALE_JOB_MS` (10 min) and:

- **attempts remain** — the job goes back to the queue under the **same** job id,
  so BullMQ cannot run the same source twice at once. The document is parsed
  from the original upload when that file is still on disk; the ledger stores the
  path for exactly this case.
- **attempts are used up** — the job becomes `failed` with the reason, and a
  document source stops showing `processing` and records the same reason.

Nothing is requeued while BullMQ still owns the job (waiting, delayed or
active), so a slow-but-alive run is never duplicated. A Redis outage leaves the
row untouched and retries on the next sweep rather than declaring work failed.

### The uploaded original is not kept

The file is deleted once its text is extracted, or when the last attempt fails.
Reprocessing therefore re-reads the extracted text, not the upload:

- **stored text exists** — `POST /documents/:id/reprocess` re-chunks and
  re-embeds it. This is how a document is re-indexed after a provider change.
- **no stored text, nothing running** — the request answers **409**
  (`code: source_file_unavailable`). The file was deleted before anything was
  extracted, so there is nothing to index: upload it again. It used to answer
  202 and then fail with "Document has no extracted text", which made an
  impossible request look accepted.
- **a job is still queued or running** — the request is accepted and returns that
  job (deduplicated), because the file may still be on disk and about to be
  parsed.

### One read for "is ingestion working?"

`GET /ingestion/health` (auth + `x-organization-id`) answers what used to need
three places:

```json
{
  "generatedAt": "2026-11-23T12:00:00.000Z",
  "staleAfterSeconds": 600,
  "jobs": {
    "counts": { "queued": 0, "running": 1, "succeeded": 12, "failed": 1, "skipped": 0 },
    "total": 14,
    "stuckRunning": 0,
    "oldestQueuedSeconds": null
  },
  "queue": {
    "available": true,
    "counts": { "waiting": 0, "active": 1, "delayed": 0, "failed": 0, "completed": 40 }
  },
  "worker": { "status": "up", "lastHeartbeatSecondsAgo": 3 }
}
```

- `jobs` is this tenant's ledger. `stuckRunning` uses the sweep's threshold, so a
  non-zero value counts jobs the sweeper is about to handle.
- `queue` is the transport. `available: false` means Redis is unreachable; the
  endpoint still answers, because that is exactly when you need it.
- `worker` comes from a heartbeat key with a 45 s TTL: `up`, `stale`, `missing`
  (no worker has reported) or `unknown` (Redis unreachable). A queue with
  waiting jobs proves nothing about whether anyone is consuming it; this is what
  makes a dead worker visible.

The worker logs `worker.drained` with the remaining queue counts on shutdown, so
"the queue was empty when this stopped" is a recorded fact rather than an
assumption.

## 15. What CI checks before a change reaches a deployment

`.github/workflows/ci.yml` runs six jobs on every pull request and every push to
`main`. Each one exists because a failure it catches is invisible to the others.

| Job | Catches |
| --- | --- |
| API typecheck and unit tests | Logic regressions, without needing a database |
| API integration tests | SQL, migrations and tenant scoping against real pgvector |
| Investigation evaluation | Retrieval quality regressions (recorded vectors, so no model and no key) |
| Web typecheck and build | Front-end type errors and a build that no longer produces `dist` |
| Docker images | A Dockerfile whose `COPY`, lockfile or native dependency no longer resolves |
| End-to-end | The deployed topology: two processes in one container, queue, worker, static web build |

### The dependency audit gate

`audit` fails on moderate or worse, with a different scope per app:

- **API** -- the whole tree. The image installs dev dependencies because `tsx` is
  what runs the service, so "dev" dependencies are installed in production here;
  gating only the production tree would gate the tree that does not ship.
- **Web** -- `--omit=dev`. The runtime image contains the build output and
  `server.mjs`, no `node_modules` at all, so only the build-time tree can ship
  anything.

One advisory is deliberately not gated: Vite 5's development-server path
traversal, which needs a major upgrade to Vite 8. It is a development server that
is never deployed (the image serves `dist` through `server.mjs`), so the upgrade
is a front-end chore rather than a deployment risk. Everything else is clean at
moderate and above; do not lower the threshold to make a run green, and do not
raise it without writing down what is being accepted.

The lockfiles are committed and `npm ci` is used everywhere, so the audit sees
exactly what the images install. `npm audit fix` cleared the direct dependency
advisories (axios, multer, proxy-addr, bullmq) without a breaking change; a future
advisory that needs a major version is a decision, not an automatic bump.

### The end-to-end check

`e2e` starts `docker-compose.single.yml` -- the real deployment topology -- with a
`docker-compose.e2e.yml` overlay that adds a deterministic embedding stub, then
runs `apps/api/e2e/smoke.mjs`. The script signs up, signs in, uploads a document,
waits for the worker to index it, searches for it, and checks that anonymous
requests get 401 and a foreign tenant gets 403. The job then runs
`scripts/seed-demo.mjs` against the same stack, because the demo path — tickets,
logs, investigations and action items — is what a visitor actually sees, and the
seed exits non-zero if its verification summary comes back empty.

The embedding stub returns the same unit vector for every input, so similarity is
always 1.0. That is intentional: the check proves the pipeline (parse, chunk,
embed, store, rank) works, not that embeddings are good -- the evaluation job
measures retrieval quality. It also means the check needs no model download, no
API key and no network beyond the compose project.

To run it locally:

```bash
JWT_SECRET=$(openssl rand -hex 32) \
  docker compose -f docker-compose.single.yml -f docker-compose.e2e.yml up -d --build
node apps/api/e2e/smoke.mjs
docker compose -f docker-compose.single.yml -f docker-compose.e2e.yml down -v
```

`E2E_API_URL` and `E2E_WEB_URL` point the script at another host or port. When it
fails, the CI job prints the last 300 lines from every container before tearing
the stack down.
