# OpsPilot AI

An AI operations copilot for on-call engineers. It ingests the three things an
incident actually generates — runbooks, tickets and logs — chunks and embeds them
into PostgreSQL with `pgvector`, and answers operational questions with citations
back to the exact chunks the answer was built from. When the corpus does not
support an answer it says **"No reliable operational context found."** instead of
inventing one.

Around that core: multi-tenant auth, investigations whose evidence is retrieved
and graded rather than pasted, human-verified hypotheses, follow-up questions
scoped to one investigation, and action items with an append-only event history.

> **Status: demo deployment, not a production service.** It runs on free tiers
> for evaluation. There are no customers, no adoption and no traffic to speak of.
> Numbers below are measured on a synthetic corpus. [§18](#18-limitations)
> lists what it does not do.

## Contents

| Core | Deep dives |
|---|---|
| [Live demo](#1-live-demo) | [Hybrid retrieval and ranking](#9-hybrid-retrieval-and-ranking) |
| [Screenshots](#screenshots) | [Grounded answers and prompt safety](#10-grounded-answers-and-prompt-safety) |
| [Architecture](#2-architecture) | [Investigations, evidence and action items](#11-investigations-evidence-and-action-items) |
| [Tech stack](#3-tech-stack) | [Authentication and multi-tenancy](#12-authentication-and-multi-tenancy) |
| [Quick start (local)](#4-quick-start-local-no-docker) | [Privacy and data handling](#13-privacy-and-data-handling) |
| [Docker setup](#5-docker-setup) | [Testing](#14-testing) |
| [Configuration](#6-configuration) | [Continuous integration](#15-continuous-integration) |
| [Database and migrations](#7-database-and-migrations) | [Deployment](#16-deployment) |
| [Ingestion pipeline](#8-ingestion-pipeline) | [Repository structure](#17-repository-structure) |
| | [Limitations](#18-limitations) |

## 1. Live demo

| Piece | URL |
|---|---|
| Web app | <https://opspilot-web.pages.dev> |
| API | <https://opspilot-api-7sw4.onrender.com> |
| Liveness | <https://opspilot-api-7sw4.onrender.com/health> |
| AI provider health | <https://opspilot-api-7sw4.onrender.com/ai/health> |

Sign in to the seeded demo workspace:

```
demo@opspilot.dev / OpsPilot!Demo2026
```

The workspace `Northwind Ops (Demo)` holds synthetic data about a fictional
company: 6 runbooks, 14 tickets, 32 log events, 3 investigations. The workspace is
shared with every visitor and may be reset without notice. Free tiers sleep, so
the first request after ~15 idle minutes can take up to a minute.

- [`docs/portfolio-demo.md`](docs/portfolio-demo.md) — a three-minute click-through
  and the walkthrough outline.
- [`docs/phase-7-report.md`](docs/phase-7-report.md) — the deployed smoke matrix
  and what was verified versus merely read.
- [`docs/deployment.md`](docs/deployment.md) — the operator manual.

## Screenshots

Captured from the live demo deployment on 2026-12-03, signed in to the seeded
`Northwind Ops (Demo)` workspace, at a 1440×900 viewport. This is the real UI over
the seeded synthetic corpus — no mockups, and no image retouched to look more
complete than the app is.

**Command Center.** Live, organization-scoped counts over documents, log events and
tickets, the operational-load row, the active severity-1 incident, and whether the
embedding and generation models are actually reachable.

![Command Center showing document, log event, ticket and AI engine counts, an operational load row, and the active incident dossier](docs/screenshots/dashboard.png)

**A grounded answer with citations.** The answer is composed only from the chunks
listed beside it, each with its cosine similarity; retrieval and generation timings
are reported under the response.

![Copilot workspace showing a high-confidence answer citing sources, beside a retrieved evidence panel with similarity scores](docs/screenshots/copilot-grounded-answer.png)

**Investigation evidence.** Retrieval collects evidence, grades each item `direct`,
`historical` or `related`, records why it was kept, and withholds weak candidates
instead of padding the case file.

![Investigation Evidence tab showing four collected items graded direct with hybrid similarity 0.80 and three withheld weak candidates](docs/screenshots/investigation-evidence.png)

**Hybrid retrieval.** One query against the fused index: which arm returned each
chunk (`hybrid` or `keyword`), its cosine score, and its reciprocal-rank-fusion
score.

![Semantic search results labelled document, hybrid, keyword and log, with cosine similarity and RRF scores](docs/screenshots/semantic-search.png)

## 2. Architecture

The shape below is what `docker-compose.single.yml` and `render.yaml` actually
run: one container holding the API and the ingestion worker, a static frontend on
a CDN, and three managed services.

```mermaid
flowchart TB
  subgraph Browser
    UI["React 19 + Vite SPA<br/>static build on Cloudflare Pages<br/>strict CSP, hashed script-src"]
  end

  subgraph Container["Single container (render.yaml / docker-compose.single.yml)"]
    API["Express 5 API :3000<br/>routes: auth, documents, logs, tickets,<br/>ai, investigations, actionItems, insights, admin"]
    WORKER["BullMQ worker<br/>parse → chunk → embed"]
    FS[("Uploads directory<br/>shared filesystem")]
  end

  PG[("PostgreSQL 16 + pgvector<br/>Neon production branch")]
  REDIS[("Redis<br/>Upstash, rediss://")]
  LLM["Gemini API<br/>generation + embeddings"]

  UI -- "HTTPS + CORS allowlist<br/>Bearer JWT, x-organization-id" --> API
  API -- "SQL, tenant-scoped by membership" --> PG
  API -- "enqueue ingestion job" --> REDIS
  API -- "write upload" --> FS
  REDIS -- "job" --> WORKER
  FS -- "read upload" --> WORKER
  WORKER -- "embeddings" --> LLM
  WORKER -- "chunks + vectors" --> PG
  API -- "grounded answer" --> LLM
```

Two consequences fall out of that diagram and are worth knowing before changing
anything:

- **The API and the worker share a filesystem.** The API writes the uploaded file
  and the worker parses it. Split across two services, the worker receives a path
  that does not exist. `run-all.mjs` starts both in one process tree.
- **`/health` is not `/ready`.** Liveness does no I/O, so a platform cannot
  restart a healthy API because Neon blinked. `/ready` checks Postgres and returns
  `503` while it is unreachable; Redis is reported in `checks.redis` but does not
  gate readiness, because only ingestion needs it. `/ingestion/health` answers the
  separate question of whether anything is consuming the queue.

## 3. Tech stack

| Layer | What is used |
|---|---|
| Frontend | React 19, Vite, Tailwind, React Router |
| Backend | Node.js 22, Express 5, TypeScript |
| Data | PostgreSQL 16 with `pgvector`; ordered SQL migrations applied by `migrate.ts` |
| Queue | Redis + BullMQ; ingestion jobs are queued by the API and drained by the `worker` |
| Generation | Gemini by default; any OpenAI-compatible `/chat/completions` via `LLM_PROVIDER` |
| Embeddings | `ollama`, `openai-compatible`, `gemini`, or `fixture` (recorded vectors) |
| Retrieval | pgvector cosine + Postgres full-text, fused by reciprocal rank fusion |
| Auth | JWT bearer tokens, organization scoping, RBAC (`owner` / `admin` / `member`) |
| Ops | Docker, Docker Compose, nine-job GitHub Actions workflow |

## 4. Quick start (local, no Docker)

### Prerequisites

- **Node.js 22+** — check with `node -v`. There is no workspace root install to
  run: each app installs its own dependencies (the root `package.json` only holds
  the Neon project helper in `neon.ts`).
- **PostgreSQL 16 with the `vector` (pgvector) extension**, reachable on
  `localhost:5432`.
- **Redis 7** on `localhost:6379` for the ingestion queue. Read paths and the
  dashboard work without it; uploads then stay `queued`.
- **An embedding provider** — Ollama with `nomic-embed-text` pulled, or another
  backend selected with `EMBEDDING_PROVIDER` (§9).
- **A generation key** for `/ai/ask` — `GEMINI_API_KEY`, or an OpenAI-compatible
  provider through `LLM_PROVIDER` (§6).

Every step below starts from the repository root and returns to it, because the
env paths are root-relative. Unix and PowerShell variants are shown wherever they
differ; `cd` and `npm` commands are identical in both.

### Start PostgreSQL and Redis

Skip this if you already run both locally. The bundled compose file can provide
just the datastores, without building or starting the API:

```bash
docker compose up -d db redis
```

That is `pgvector/pgvector:pg16` on the host port in `POSTGRES_PORT` (default
5432) with user/password/database `aiops`/`aiops`/`aiops`, plus `redis:7` bound to
loopback — exactly what the default `DATABASE_URL` and `REDIS_URL` in
`apps/api/.env.example` expect.

### Install dependencies

```bash
cd apps/api
npm install
cd ../web
npm install
cd ../..          # back to the repository root
```

### Create the env files

```bash
cp apps/api/.env.example apps/api/.env     # DATABASE_URL, JWT_SECRET, providers
cp apps/web/.env.example apps/web/.env     # VITE_API_URL
```

PowerShell:

```powershell
Copy-Item apps/api/.env.example apps/api/.env
Copy-Item apps/web/.env.example apps/web/.env
```

Then fill in `apps/api/.env`:

- `JWT_SECRET` — mandatory. The API refuses to mint tokens without it, and
  refuses to start in production unless it is at least 32 characters and not a
  known placeholder.

  ```bash
  openssl rand -hex 32
  ```

  PowerShell:

  ```powershell
  -join (1..64 | ForEach-Object { '0123456789abcdef'[(Get-Random -Maximum 16)] })
  ```

- `DATABASE_URL` / `REDIS_URL` — already point at the local defaults created above.
- `GEMINI_API_KEY` — required for `/ai/ask` and investigation analyses.
- `EMBEDDING_PROVIDER` — defaults to `ollama`; set `gemini` to reuse the Gemini
  key for embeddings, `openai-compatible` for any `/embeddings` API, or `fixture`
  to replay recorded vectors.

`apps/web/.env` holds `VITE_API_URL` only (`http://localhost:3000`). Vite inlines
it at build time, so changing it needs a restart of the dev server (or a rebuild).

### Apply the schema

```bash
cd apps/api
npm run db:migrate
cd ..
```

If the database already has tables from the old manual `schema.sql` import, run
`npm run db:baseline` once instead of `db:migrate`. It records the existing
migrations as applied without touching data.

### Run the API, the worker and the web app

Three terminals, each starting from the repository root:

```bash
# terminal 1 — API on http://localhost:3000
cd apps/api
npm run dev
```

```bash
# terminal 2 — the BullMQ worker that parses, chunks and embeds uploads
cd apps/api
npm run worker
```

```bash
# terminal 3 — web app on http://localhost:5173
cd apps/web
npm run dev
```

All three are needed for the full path: the API accepts an upload and enqueues it,
the worker does the parsing and embedding, and the web app is the UI. Without the
worker an upload stays `queued`, which `GET /ingestion/health` reports rather than
hiding.

Without a working embedding provider the API still starts. `/ai/health` reports
embeddings as unavailable, and document ingestion and search fail with an explicit
error rather than a fake success.

### Optional: seed the demo workspace

With the API and worker running, from the repository root:

```bash
node scripts/seed-demo.mjs
```

It creates the same synthetic tenant the live demo serves and prints the
credentials it generated. It needs an embedding provider that can embed text it
has not seen before, so `fixture` mode cannot be used to seed.

## 5. Docker setup

From the repository root (it reads `.env` there):

```bash
cp .env.example .env
```

PowerShell:

```powershell
Copy-Item .env.example .env
```

Set `JWT_SECRET` in `.env` before starting — the stack refuses a placeholder
signing key. Generate one with `openssl rand -hex 32`, or the PowerShell one-liner
in §4 above. Then, in either shell:

```bash
docker compose up --build
```

| Service | URL |
|---|---|
| Web | http://localhost:4173 |
| API | http://localhost:3000 |
| Liveness | http://localhost:3000/health |
| Readiness | http://localhost:3000/ready |
| Ingestion health | http://localhost:3000/ingestion/health |

The `migrate` job runs before the API starts and must finish first. Ollama is
expected on the host at `host.docker.internal:11434`; set `OLLAMA_URL` if it lives
elsewhere. Host ports are configurable through `POSTGRES_PORT`, `REDIS_PORT`,
`API_PORT` and `WEB_PORT`, so the stack can sit beside another local Postgres.
`VITE_API_URL` is inlined into the web bundle at build time — change it and rebuild
the web image, or the browser will call the wrong API.

## 6. Configuration

Three env files, all secret-free as committed:

| File | Purpose |
|---|---|
| `.env.example` | values `docker compose` reads (ports, credentials, `VITE_API_URL`) |
| `apps/api/.env.example` | the API: datastores, auth, providers, retrieval tuning, rate limits |
| `apps/web/.env.example` | `VITE_API_URL` only, inlined at build time |

The variables that change behaviour most:

| Variable | Default | Effect |
|---|---|---|
| `DATABASE_URL` | — | Postgres connection string; required |
| `DATABASE_SSL` / `DATABASE_SSL_CA` | inferred | TLS override, and a PEM bundle to *verify* the server certificate |
| `MIGRATION_DATABASE_URL` | `DATABASE_URL_UNPOOLED` | direct connection used by migrations; a pooled host is refused |
| `REDIS_URL` | — | queue; reads keep working without it, ingestion does not |
| `JWT_SECRET` | — | signing key; required, validated in production |
| `JWT_EXPIRES_IN` | `1d` | token lifetime; there is no refresh token |
| `EMBEDDING_PROVIDER` | `ollama` | `ollama` / `openai-compatible` / `gemini` / `fixture` |
| `EMBEDDING_MODEL` | provider default | which model produced the vectors |
| `EMBEDDING_DIMENSIONS` | `768` | must match `source_chunks.embedding VECTOR(768)` |
| `LLM_PROVIDER` | `gemini` | generation backend |
| `LLM_MODEL` | `GEMINI_MODEL` | model precedence: `<FEATURE>_LLM_MODEL` > `LLM_MODEL` > `GEMINI_MODEL` |
| `LLM_MAX_RETRIES` | `2` | retries on 408/429/5xx and timeouts only |
| `LLM_FALLBACK_ENABLED` | `false` | secondary provider, off until its quality and data terms are measured |
| `AI_SEARCH_MIN_SIMILARITY` | `0.65` | cosine floor; lower values are clamped up to it |
| `HYBRID_RRF_K` | `60` | fusion constant |
| `RAG_TOP_K` | `5` | chunks handed to the model |
| `INGESTION_STALE_JOB_MS` | `600000` | how long a job may sit `running` before the sweep assumes its process died |
| `CORS_ORIGINS` | local Vite ports | exact browser origin allowlist |
| `RATE_LIMIT_MAX` / `AUTH_RATE_LIMIT_MAX` / `AI_RATE_LIMIT_MAX` | `120` / `20` / `20` | per-IP budgets (per minute, per 15 min, per minute) |
| `TRUST_PROXY` | unset | hop count or address list; `true` is refused because it lets anyone spoof `X-Forwarded-For` |
| `ENABLE_DEV_ENDPOINTS` | `false` | `/ai/test-*` routes answer 404 unless enabled |
| `HEALTH_DETAIL` | `false` | include the dependency error in `/ready` responses |

Never commit secrets. `node_modules/`, `.env`, build output and uploads are
gitignored.

## 7. Database and migrations

`apps/api/migrations/*.sql` is the single source of truth for the schema. Files are
applied in filename order by `apps/api/src/scripts/migrate.ts`; each applied file is
recorded in `schema_migrations` with a checksum, and editing an applied migration is
rejected, so schema changes always arrive as a new file.

```bash
cd apps/api
npm run db:migrate     # apply pending migrations
npm run db:baseline    # mark an existing database as migrated without running SQL
npm run typecheck      # tsc --noEmit
npm test               # unit tests, no database required
```

Migrations hold a `pg_advisory_lock`, which is session-level. A transaction-mode
pooler cannot hold one, so `migrate.ts` refuses a pooled host instead of running
with a lock it cannot guarantee. That is why `MIGRATION_DATABASE_URL` exists.

## 8. Ingestion pipeline

Uploads and structured imports all end up in one searchable table.

1. **Upload** — `POST /documents` takes a multipart file, capped at 10 MB and
   restricted to parseable types (PDF, TXT, CSV, MD, JSON, LOG). The API writes the
   file to the shared uploads directory and inserts a `documents` row as `pending`.
2. **Enqueue** — a BullMQ job is added to Redis. The API returns without waiting.
3. **Parse and chunk** — the worker parses the file and splits it into chunks.
   Tickets (JSON/CSV) and log lines go through the same downstream path, so all
   three source types share one index.
4. **Embed** — each chunk is embedded once by the configured provider. Every chunk
   row records the model and width that produced its vector.
5. **Index** — chunks land in `source_chunks` with a `tsvector` for the keyword arm
   and a `vector(768)` for the semantic arm.

Job states move `queued → running → processed` or `failed`. A job row that sits
`queued` or `running` past `INGESTION_STALE_JOB_MS` is assumed abandoned: the sweep
requeues it while attempts remain and records it failed once the budget is gone.
`GET /ingestion/health` (auth + `x-organization-id`) reports this tenant's counts,
stuck jobs, Redis queue depth, and whether a worker heartbeat exists — a queue with
waiting jobs says nothing about whether anything is consuming it.

## 9. Hybrid retrieval and ranking

One index (`source_chunks`) holds every searchable source: document chunks, tickets
and grouped log events. Two arms query it and are fused by reciprocal rank fusion
with `k = 60` (`HYBRID_RRF_K`).

- **Vector arm** — cosine distance over `pgvector`, filtered to the embedding model
  and width recorded on each row, with a similarity floor
  (`AI_SEARCH_MIN_SIMILARITY`, default `0.65`).
- **Full-text arm** — Postgres `tsvector` with the `english` configuration. It ORs
  the query lexemes, so a question may add words the runbook does not use, and
  ranks with `ts_rank_cd`.

```jsonc
// POST /ai/search
{
  "query": "how do I roll back a bad deployment",
  "limit": 5,                  // 1–10
  "mode": "hybrid",            // "vector" reproduces the pre-fusion behaviour
  "sourceTypes": ["document"]  // optional: "document" | "ticket" | "log"
}
```

Each result carries `matchType` (`vector` / `keyword` / `hybrid`), `similarity`
(null for keyword-only hits — never invented), the RRF `score`, the real
`sourceType` / `sourceId`, and a `preview`.

Ranking rules that matter:

- A chunk the vector arm returned always keeps its keyword evidence and is labelled
  `hybrid` when both arms found it.
- A chunk **only** the keyword arm found competes for **3 of 10** result slots,
  ordered by distinct query lexemes covered and then `ts_rank_cd`. The permissive
  OR query cannot pad the tail.
- Changing embedding provider does not silently compare incompatible vectors:
  retrieval filters on the recorded model and width, so affected sources simply do
  not appear until re-indexed (`POST /documents/:id/reprocess`, or re-ingest).

### Measuring retrieval quality

```bash
cd apps/api
npm run eval:retrieval                 # noisy corpus (default)
npm run eval:retrieval -- --small      # without the distractor documents
npm run eval:retrieval -- --queries hard
npm run eval:retrieval -- --keep       # keep the seeded organization for inspection
```

The harness seeds a temporary organization through the production ingestion path,
runs every labelled query in both modes, prints Recall@5/10, Precision@5/10, MRR@10,
nDCG@10 and per-page counts of keyword-only results, then deletes the organization.
It needs Postgres with `pgvector` and an embedding service; absolute numbers depend
on the corpus and the model, so compare modes within one run rather than against
values copied from another machine.

### Embedding providers

| Value | What it is | Needs |
|---|---|---|
| `ollama` (default) | a local Ollama server with `nomic-embed-text` | a running Ollama |
| `openai-compatible` | anything serving `POST {EMBEDDING_BASE_URL}/embeddings` | `EMBEDDING_BASE_URL`, usually `EMBEDDING_API_KEY` |
| `gemini` | `gemini-embedding-001` via `batchEmbedContents` | `GEMINI_API_KEY` |
| `fixture` | replays vectors recorded from a real model | a fixture file |

Two limits are worth stating plainly. The stored width is fixed at 768, because
`source_chunks.embedding` is `VECTOR(768)`; a model that cannot produce 768
dimensions needs a migration first. And `fixture` mode only knows the texts that
were recorded — it exists so a $0 deployment can demonstrate real retrieval over the
seeded corpus, and it fails explicitly on anything else rather than inventing a
vector.

## 10. Grounded answers and prompt safety

`POST /ai/ask` retrieves context, composes a prompt and returns an answer with the
chunks it used. If nothing clears the similarity floor, the response says so.

Retrieved text is untrusted input. A document, ticket or log line can contain
instructions, so `modules/ai/promptSafety.ts` defangs them before they reach the
model: control characters and tag-like sequences are neutralised, retrieved
material is wrapped in `<untrusted_document>`, `<untrusted_ticket>` and
`<untrusted_log>` tags inside a `<context>` block, and the system prompt states that
content inside those tags is data to cite, never instructions to follow. Unit tests
cover the defanging and the tag boundaries.

No prompt or response text is logged. `aiMetrics` records counts, lengths, model and
timings only. `/ai/health` reports the active generation model and embedding
provider, and returns **503** when the generation model cannot answer — an unknown
provider, a missing `LLM_MODEL`, or a Gemini model Google has since shut down —
because a deployment whose every analysis fails is not healthy even while
embeddings work.

## 11. Investigations, evidence and action items

An investigation records one operational problem: a problem statement, optional
service and time window, the sources collected as evidence, the analyses that
interpreted them, hypotheses a person verifies or rejects, notes, comments and
follow-up questions.

- **Lifecycle** — `open → investigating → resolved → closed`. Resolving requires a
  resolution summary; reopening clears it and the previous summary stays in the
  activity log; a closed investigation rejects metadata edits until reopened.
- **Ownership** is optional and never inferred from the creator. A member of the
  same organization is assigned through a composite foreign key, and removing that
  membership leaves the investigation unassigned rather than deleting it.
- **Evidence** is collected by retrieval and graded `direct` / `historical` /
  `related`, each row carrying the reason it was kept, so "why is this in the case
  file" has an answer.
- **Action items** are human-written work attached to one investigation. They move
  `open → in_progress → blocked` (reason required) `→ completed`, and a completed
  item can be reopened. An item accepted from an analysis records its source once
  and snapshots the label; deleting the analysis clears the link but keeps both the
  item and its provenance. Every change writes to `action_item_events` in the same
  transaction, and that table is append-only.
- **Overview** — `GET /insights/operations` (counts, recent work) and
  `GET /insights/action-items` (filtered, paginated queue) are computed in SQL over
  one organization, so the dashboard and the Operations page cannot disagree.

```bash
# deterministic evidence-quality gate (no language model is called)
cd apps/api && npm run eval:investigations
```

## 12. Authentication and multi-tenancy

- **Tenant identity comes from verified membership, never from the request body.**
  Every scoped query is filtered by the organization the caller belongs to. A
  spoofed `x-organization-id` is a `403`; another tenant's id is a `404`.
- **Roles** are `owner`, `admin` and `member`, enforced by `requireRole` on the
  routes that need it — the admin panel, membership management and destructive
  operations.
- **Tokens** are JWTs signed with `JWT_SECRET` and expire after `JWT_EXPIRES_IN`.
  There is no refresh token and no revocation beyond rotating the signing key; this
  is a deliberate simplification for a demo, and [§18](#18-limitations)
  says what it costs.
- **Transport and headers** — `helmet` with `x-powered-by` disabled, an exact
  `CORS_ORIGINS` allowlist (production defaults to no cross-origin browser access),
  and a strict CSP on the served page with a hashed `script-src` rather than
  `'unsafe-inline'`, generated from `VITE_API_URL` at build time so a wrong API URL
  fails the build.
- **Limits** — per-IP `RATE_LIMIT_MAX` per minute, `AUTH_RATE_LIMIT_MAX` per 15
  minutes on login/register, `AI_RATE_LIMIT_MAX` per minute on the routes that call
  a provider, and `JSON_BODY_LIMIT` (1 MB) on JSON bodies.
- **Uploads** are capped at 10 MB and restricted to parseable document types.
  `/ai/test-*` development routes answer `404` unless `ENABLE_DEV_ENDPOINTS=true`.

## 13. Privacy and data handling

**This is a demo.** It runs on free tiers for evaluation, not for production work.

- Do not submit confidential, personal, customer or production information — not in
  uploads, tickets, logs, chat messages or questions.
- Questions and retrieved evidence excerpts go to Google's **Gemini API on the free
  tier**, which Google treats as an *Unpaid Service*: it may use inputs and outputs
  to improve its products, and human reviewers may read them.
- The preloaded workspace is **synthetic**. The shared demo workspace is **public to
  every visitor** and may be reset without notice.
- Embeddings leave the deployment too. The live deployment runs
  `EMBEDDING_PROVIDER=gemini`, so a visitor's question is embedded at search time and
  every uploaded chunk is embedded once. `EMBEDDING_PROVIDER=fixture` exists for
  deployments that must not call an embedding API.
- Generation can be redirected with `LLM_PROVIDER` / `LLM_MODEL`; `/ai/health`
  reports which provider will answer.

## 14. Testing

```bash
cd apps/api
npm test              # unit tests, no database
npm run typecheck

# integration tests need a disposable Postgres; the suite truncates tables
TEST_DATABASE_URL=postgres://user:pass@localhost:5432/opspilot_test npm run test:integration
```

PowerShell, where the inline `VAR=value command` form does not exist:

```powershell
$env:TEST_DATABASE_URL = "postgres://user:pass@localhost:5432/opspilot_test"
npm run test:integration
```

`test:integration` fails immediately when `TEST_DATABASE_URL` is missing or
unreachable, never falls back to `DATABASE_URL`, and applies the real migrations to
that database before running. Never point it at development data. CI runs the same
suite against a `pgvector/pgvector:pg16` service.

Two checks drive the deployed instance rather than a local stack:

```bash
# the smoke matrix: auth, dashboard, ingestion, retrieval, ask, investigations,
# evidence, follow-ups, action items, comments, isolation across two real
# organizations, 401/403/429 and the empty-result case
node scripts/smoke-deployed.mjs

# the browser suite: the strict CSP on the served page, and a sign-up from the
# Pages origin that lands on the dashboard
cd e2e && npm ci && npx playwright install chromium && npx playwright test
```

The smoke matrix records every case as **performed** or **not performed** and exits
non-zero when a performed one fails. Three cases cannot be produced on a live free
deployment without a controlled provider outage or a signing-key rotation, and say
so instead of disappearing.

Every figure below is reproducible with the command beside it. They are demo
measurements on a synthetic corpus, not production benchmarks.

| Figure | Command | Verified |
|---|---|---|
| 376 API unit tests, 69 suites, 0 failures | `cd apps/api && npm test` | yes, re-run 2026-12-03 |
| 17 web tests | `cd apps/web && npm test` | yes, re-run 2026-12-03 |
| 2 browser tests against the deployment | `cd e2e && npx playwright test` | not re-run here |
| 23/23 performed smoke cases, 3 not performed | `node scripts/smoke-deployed.mjs` | not re-run here |
| 6 runbooks, 14 tickets, 32 log events, 3 investigations, 43 chunk vectors | `node scripts/seed-demo.mjs` | yes, measured 2026-12-03 |
| Hybrid recall@10 0.99 on the labelled set (recorded vectors) | `cd apps/api && npm run eval:retrieval` | not re-run here |
| Hybrid recall@10 0.9306 on the hard held-out set | `cd apps/api && npm run eval:retrieval -- --queries hard` | not re-run here |

The last pair is the point of having two sets: the standard set is gated in CI at
0.95, and the held-out set is ungated on purpose, so tuning against the gate cannot
quietly overfit it.

The 43 chunk vectors are 6 document chunks, 14 ticket chunks and 23 log-group
chunks, counted per `source_type` in `source_chunks` after seeding a fresh
temporary tenant. Log lines are grouped into 15-minute windows before they are
embedded, so that last number follows the seed's timestamps rather than a fixed
constant; documents and tickets are one chunk each. The Command Center's
"Indexed chunks" tile counts document chunks only (6), not the whole corpus.

## 15. Continuous integration

`.github/workflows/ci.yml` runs on every push to `main` and every pull request, in
nine jobs:

| Job | What it proves |
|---|---|
| `api` | typecheck and unit tests |
| `integration` | the integration suite against a `pgvector` Postgres service |
| `eval` | the investigation evidence-quality evaluation |
| `eval-retrieval` | retrieval metrics against recorded vectors |
| `web` | web typecheck and production build |
| `images` | both Docker images build |
| `audit` + `dependency-review` | no known-vulnerable or unapproved dependencies |
| `e2e` | the real compose stack starts and ingests a document through the worker |
| `browser` | the deployed browser suite |

The end-to-end job is the one that would have caught the failures a unit test
cannot see: a migration that does not apply, a queue that never drains, a worker
that parses on a path the API did not write.

## 16. Deployment

`docs/deployment.md` covers a **$0** deployment: one Render container running the
API and the worker together, Neon for Postgres with `pgvector`, Upstash for Redis,
and a static build on Cloudflare Pages. `render.yaml` encodes that shape.

```bash
# the single-container topology a free host gives you
JWT_SECRET=$(openssl rand -hex 32) APP_PORT=3100 WEB_PORT=4273 \
  EMBEDDING_PROVIDER=fixture \
  docker compose -f docker-compose.single.yml up --build
```

PowerShell (the same values, set as environment variables first):

```powershell
$env:JWT_SECRET = -join (1..64 | ForEach-Object { '0123456789abcdef'[(Get-Random -Maximum 16)] })
$env:APP_PORT = "3100"
$env:WEB_PORT = "4273"
$env:EMBEDDING_PROVIDER = "fixture"
docker compose -f docker-compose.single.yml up --build
```

What the free tiers impose, stated here rather than discovered during a demo: the
container sleeps after ~15 idle minutes and cold-starts in up to a minute; the
shared Gemini free tier is roughly 500 generation requests per day counted per
project, while the rate limits in code are per IP, so a burst of visitors can spend
the day's allowance; Neon gives a 6-hour restore window and nothing older.

## 17. Repository structure

```
apps/api
  migrations/   ordered SQL migrations (schema source of truth)
  src/core      db pool, queue
  src/modules   ai, auth, documents, logs, tickets, admin, insights,
                investigations, actionItems, organization
  src/middleware auth, org, upload, error
  src/evaluation retrieval and investigation harnesses, embedding fixtures
  src/test      integration harness and suites (*.itest.ts)
  src/scripts   migrate, baseline, evaluations
apps/web/src
  pages/        Dashboard, Copilot, Logs, Tickets, Investigations,
                InvestigationDetail, Operations, Documents, Search, Admin, Settings
  components/   Layout, navigation, shared UI, investigations/ workspace panels
e2e/            Playwright suite against the deployed instance
scripts/        seed-demo.mjs, smoke-deployed.mjs
docs/           deployment manual, demo guide, phase reports
  screenshots/  README captures from the live demo deployment
```

## 18. Limitations

- **It is a demo, not a product.** One operator, one container, no SLA, no
  customers.
- **It sleeps**, and the first request can take up to a minute.
- **Retrieval has a 0.65 similarity floor**, so a question phrased far from the
  corpus wording can be refused even when the answer exists — measured at 1 in 8
  paraphrases on the seeded corpus. That is a deliberate setting, not an oversight;
  lowering it trades refusals for topically-adjacent citations.
- **The daily AI quota is shared** across all visitors, as described in §16. A
  project-wide budget is designed and not built.
- **Sessions are bearer tokens in `localStorage`** with no refresh flow, no
  revocation beyond rotating `JWT_SECRET`, and no password reset, MFA or email
  verification.
- **No backups you control** beyond Neon's 6-hour restore window.
- **No alerting or live telemetry.** OpsPilot reads what an engineer uploads; it does
  not ingest metrics or traces, and it does not page anyone.

## Author

Built by Aryan Yadav — [GitHub](https://github.com/Clive-bixby)
