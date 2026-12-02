# Phase 7 — M0 Deployment Audit & M1 Free Hosting Decision

**Repository:** `D:\ai-ops-copilot` (remote `Clive-bixby/AI-ops-copilot`)
**Audit date:** 27 November 2026 · **Mode:** read-only, nothing in the repo was modified
**Status:** approved — Architecture B. M4.1 (pre-deploy hardening) complete.

> This document is the Step 1 deliverable, committed to this path in M4.1 as
> approved. Its findings are as reviewed. Corrections forced by the M4.1 review
> are recorded **separately in §12** rather than edited into the sections above,
> so the audit record stays readable as it was audited.

---

## 1. Executive summary

The project is **closer to deployable than its own docs assume**, and the hosting
landscape moved against several assumptions in `docs/deployment.md` (dated 23 Nov 2026).
Three things are true at once:

1. **The hard engineering is already done.** Uploads no longer require a shared
   filesystem across services (`run-all.mjs` runs API + worker in one container),
   embeddings are pluggable (no Ollama dependency for hosting), migrations are
   checksummed and advisory-locked, `/health` and `/ready` are correctly split,
   the image runs as non-root, and tenant isolation is test-covered. Nothing in the
   application blocks a $0 public deployment.
2. **Two hosting facts in the existing deployment doc are now wrong or unverified.**
   Upstash's 500K-command free tier is *not* "plenty for a BullMQ queue" — an idle
   BullMQ worker plus this app's 15s heartbeat consumes that budget without processing
   a single job. And Fly.io now requires a card for its Free plan, so it cannot be the
   card-free fallback the doc implies.
3. **The single biggest portfolio risk is not hosting, it is the demo's honest
   ceiling.** In `fixture` embedding mode a visitor's own question returns 503. A
   recruiter typing "how do I recover from pool exhaustion?" should not be told the
   demo cannot embed. The fix is free: `EMBEDDING_PROVIDER=gemini` on the same
   no-card AI Studio key already used for generation.

**Recommended architecture (B, "best balance"):**

| Layer | Service | Free allowance | Card |
|---|---|---|---|
| Web (static SPA) | Cloudflare Pages | 500 builds/mo, 20k files, unmetered bandwidth | No |
| API + ingestion worker (one Docker container) | Render free web service | 512 MB / 0.1 CPU, 750 instance-hours/workspace/mo, sleeps after 15 min idle | No |
| PostgreSQL 16 + pgvector | Neon Free | 1 GB storage, 100 CU-hours/project/mo, scale-to-zero after 5 min, 6h restore | No |
| Redis (BullMQ transport) | Redis Cloud Essentials 30 MB | 30 MB, 100 ops/s, 30 connections, no command cap | No |
| Generation + embeddings | Gemini API free tier | flash-lite 15 RPM / 500 RPD; embeddings ~100 RPM / 1000 RPD | No |

**Total recurring cost: ₹0.** No trial credits, no card, no domain purchase (all
providers issue an HTTPS `*.pages.dev` / `*.onrender.com` hostname).

The decision you are being asked to approve is architecture B plus the four small,
enumerated code/config changes in §5.3 — nothing else.

---

## 2. M0 — What actually exists today

### 2.1 Inventory (verified by reading the tree, not assumed)

| Area | Reality |
|---|---|
| Frontend | `apps/web` — React 19 + Vite 5 + Tailwind 3 + React Router 7. Builds to static `dist/`. `public/_redirects` already provides SPA fallback. |
| API | `apps/api` — Express 5 on Node 22, run through `tsx` (no compiled output). 11 route groups. |
| Worker | Separate process `src/workers/ingestion.worker.ts`, BullMQ, heartbeat key with 45s TTL, stale-job sweeper. |
| DB | PostgreSQL 16 + `pgvector`, 10 migrations (`0001`–`0010`), `schema_migrations` with sha256 checksums + advisory lock. |
| Queue | Redis 7 + BullMQ. **Optional at runtime** for reads/writes; required for ingestion only. `/ready` deliberately does not gate on Redis. |
| Containers | `docker-compose.yml` (dev: db, redis, migrate, api, worker, web), `docker-compose.single.yml` (deployment topology: db, redis, migrate, app, web), `docker-compose.e2e.yml` (test overlay with an embedding stub). |
| Images | `apps/api/Dockerfile` single-stage, `USER node`, `/ready` healthcheck, PID 1 = node (signal handling fixed). `apps/web/Dockerfile` multi-stage, runtime has no `node_modules`, `server.mjs` serves `dist` with CSP + gzip + immutable caching. |
| CI | 8 jobs: api unit, audit, dependency-review, integration (pgvector service), investigation eval, retrieval eval, web lint/test/build, image builds, compose E2E + demo seed. Actions pinned to SHAs. |
| Docs | `docs/deployment.md` (35 KB, hosting + verification + troubleshooting), `backup-restore.md`, phase 4/5.5/6 reports, `src/evaluation/README.md`. |
| Scripts | `scripts/seed-demo.mjs` (full synthetic tenant through the real ingestion path, self-verifying, non-zero exit on empty demo), `db-backup.mjs`, `db-restore-verify.mjs`, `pg-cli.mjs`. |

### 2.2 Verified state (commands run during this audit)

| Check | Result |
|---|---|
| `cd apps/api && npm test` | **336 tests, 336 pass, 0 fail** (62 suites, 11.7 s) |
| `cd apps/api && npm run typecheck` | exit 0 |
| `cd apps/web && npm test` | **17 tests, 4 files, all pass** |
| `embeddingFixtures.json` | model `nomic-embed-text`, 768 dims, **159 vectors** — *not* the 81 you were told in Phase 5.5 |
| `apps/api/data/*` | all three files are **0-byte placeholders** — the demo corpus lives inline in `seed-demo.mjs`, uploads are generated at seed time |
| Integration suite / retrieval eval / Docker build | **not run in this audit** (needs a live pgvector + Docker); last recorded green in `docs/phase-6-report.md` |

The corpus discrepancy matters: 159 vectors means the fixture covers the seeded
chunks plus six demo questions plus CI's evaluation texts, so the earlier "81
vectors" figure is stale and must not appear in the README.

### 2.3 Deployment readiness by area

| Area | State | Evidence / gap |
|---|---|---|
| API startup | **Ready** | `assertUsableJwtSecret()` refuses production start with a placeholder/`<32`-char secret; `PORT` honoured; logs `allowedOrigins`. |
| Env config | **Ready** | Single dotenv loader (`config/env.ts`), documented in `apps/api/.env.example` (≈90 lines with rationale). |
| Production build | **Ready** | No compile step; `tsx` runs TS directly and is a devDependency installed with `--include=dev` in the image. |
| Migrations | **Ready, needs a trigger** | Advisory lock + checksum guard make concurrent runs safe, but a PaaS has no pre-deploy hook for us (see §2.4). |
| Health endpoints | **Ready** | `/health` liveness (no I/O), `/ready` gates on Postgres only, reports Redis degraded. |
| Graceful shutdown | **Ready** | 10s drain, `server.closeIdleConnections()`, `closeQueues()`, `pool.end()`; supervisor forwards SIGTERM to both children and kills the container if either dies. |
| Background jobs | **Ready** | Same container as the API by design; stale-job sweeper recovers rows abandoned by a spin-down. |
| Redis | **Optional but load-bearing for ingestion** | Needs a placement decision (§5): free tiers differ by *billing model*, not size. |
| Uploads | **Ready** | Multer; originals deleted after text extraction; a lost scratch file on spin-down is a recorded failure with reprocess semantics. |
| CORS | **Ready** | Explicit origin list, no wildcard, empty in production blocks cross-origin. |
| TLS | **Ready** | `core/databaseSsl.ts` infers loopback-off/remote-on; optional `DATABASE_SSL_CA` for real verification. |
| Logging | **Ready** | JSON lines, `x-request-id` correlation, no prompt/response text. |
| Secrets | **Ready** | Env only; nothing committed; `.gitignore` covers `.env*`. |
| Frontend build | **Ready** | `tsc -b && vite build`; `VITE_API_URL` inlined at build time. |
| SPA fallback | **Ready** | `_redirects` (`/* /index.html 200`) for CDN hosts; `server.mjs` does it for the container. |
| CSP | **Ready — with one hosting consequence** | `server.mjs` computes the SHA-256 of the built inline theme bootstrap and emits `script-src 'self' 'sha256-…'`. A CDN host cannot compute that at request time (§5.3, change C3). |
| Auth/session | **Ready for a single instance** | JWT in `localStorage`; no refresh/revocation. Documented trade-off, unchanged by deployment. |
| Demo data | **Ready** | `seed-demo.mjs` creates account → org → 6 runbooks → tickets → logs → 3 investigations → 4 action items, then verifies and exits non-zero if empty. |
| Backups | **Ready, manual** | `db-backup.mjs` / `db-restore-verify.mjs`; drill executed in Phase 6. No scheduler (Render cron is paid-only). |
| Browser E2E | **Missing** | No Playwright; the compose E2E is HTTP-only (`apps/api/e2e/smoke.mjs`). This is M6's job. |

### 2.4 Deployment blockers (all bounded, none architectural)

| # | Blocker | Impact | Fix (scope) |
|---|---|---|---|
| **B1** | No hosting platform runs a pre-deploy hook we can use — Render's pre-deploy command is **paid-plan only** | A fresh deploy against an unmigrated DB serves 500s | Run `migrate.ts` as the first command of the container start path (advisory lock makes it safe on restart), or migrate once from your machine. Config-only. |
| **B2** | Fixture embeddings cannot answer a visitor's own question (503 by design) | The demo's headline feature looks broken to exactly the audience it targets | `EMBEDDING_PROVIDER=gemini` (768 dims, already implemented, same key as generation). **Env change only, no code.** |
| **B3** | Strict CSP is generated per-build by `server.mjs`; a static CDN cannot run it | Hosting the SPA on Pages/Netlify either loses the CSP or needs `'unsafe-inline'` | ~40-line postbuild step that writes `dist/_headers` with the same hash-derived policy. Preserves the Phase 6 guarantee. |
| **B4** | Free container is 512 MB / 0.1 CPU; `tsx` + Node + `pdf-parse` + a worker all share it | Large PDF ingestion can OOM-restart | `INGESTION_CONCURRENCY=1`, `DB_POOL_MAX=5`, document a 2–5 MB upload ceiling for the demo. Docs only. |
| **B5** | Postgres is remote and sleeps (Neon scale-to-zero ~5 min) | First request after a quiet hour may exceed a 5s health-check window | Point the platform probe at `/health` (liveness), keep `/ready` for humans/monitoring. Config only. |
| **B6** | Redis free tiers are billed per **command** (Upstash) or per **ops/sec** (Redis Cloud) | Wrong choice stalls ingestion mid-month with no error until the quota trips | Choose Redis Cloud Essentials 30 MB (no command cap). See §3.4 arithmetic. |
| **B7** | No scheduler for backups or keep-warm on a free plan | DB recovery limited to Neon's 6h window | Optional GitHub Actions scheduled workflow: nightly `pg_dump` artefact. Costs nothing, repo-scope. |
| **B8** | Open registration on a public URL | Quota/abuse: anyone can create orgs and spend your Gemini RPD | Existing per-IP auth (20/15 min) and AI (20/min) limits; document RPD ceiling; optional `DEMO_*` cap if you want a hard stop. |
| **B9** | `docs/deployment.md` contains two outdated claims (Upstash adequacy, Fly.io as card-free) | A reader following it picks a configuration that fails mid-month | Correct the doc in M4. |

---

## 3. M1 — Free hosting research (checked 27 Nov 2026)

Method: each row below comes from the provider's own pricing/limits page or docs,
cross-checked against at least one independent reading of the same page. Anything I
could not confirm is marked **assumption** in §9 and will be re-checked at signup, not
asserted as fact.

### 3.1 Container / API hosts

| Provider | Free offer, as it is today | Sleep | Card | Verdict |
|---|---|---|---|---|
| **Render** (free web service) | 512 MB / 0.1 CPU, **750 instance-hours per workspace/month**, Docker or native, TLS on `*.onrender.com`, health-check path configurable. Static sites free. | Spins down after **15 min** idle, ~1 min to wake, browser sees a loading page. Restartable at any time. No persistent disk; files lost on restart. | **No** | **Selected.** The only card-free Docker host with published, sustainable limits. |
| Render free Postgres | 1 GB, **expires 30 days after creation** (+14-day grace, then deleted). No backups. | — | No | **Rejected** — a demo DB that dies monthly is not a demo. |
| Render free Key Value | In-memory only; a restart wipes it; upgrading loses it. | — | No | **Rejected** for a job queue. |
| **Fly.io** | New "Free" plan (23 Nov 2026): **$5 of usage/month**, up to 3 Machines — but **a card is required**; new accounts get $1 trial credit for 7 days without one. Cheapest always-on 256 MB machine ≈ $2.19/30 days. | No (paid compute) | **Yes** | Rejected under constraint 7. Reconsider only if you ever accept a card. |
| **Koyeb** | No free compute for new accounts since Feb 2026 (paid from $29/mo); only a 5-hours/month serverless Postgres tier. Third-party pages still claim a 512 MB free instance — that is stale. | — | Yes | **Rejected.** |
| **Railway** | Free plan: **$1 of usage/month**, 0.5 GB RAM/1 vCPU per service, 0.5 GB volume, 1 project; 30-day $5 trial first. No card. | Services stop when credit runs out, not sleep | No | **Rejected as primary** — $1/mo cannot keep a 512 MB service up; it is a trial by another name. |
| **Hugging Face Spaces** | CPU Basic 2 vCPU / 16 GB is still listed as free hardware, **but creating a Docker or Gradio Space on compute now requires a paid plan (PRO $9/mo)**; only Static Spaces are free for everyone. | 48 h inactivity | Yes (for compute) | **Rejected** — the free Docker Space is gone. |
| **Northflank Sandbox** | 2 services + 1 DB, **always on, no sleeping**, up to $20/mo of resources | Never | **Valid payment method required** | Strong technically, rejected on the card constraint; keep as the "one card, no sleep" upgrade path. |
| **Oracle Cloud Always Free** | Up to 4 Arm OCPU / 24 GB, always on, effectively a free VPS | Never | **Yes** (verification, plus capacity scarcity) | Rejected under constraint 7; genuinely the best free performance if you ever accept a card. |
| **Google Cloud Run / Azure Container Apps / AWS** | Monthly free allowances exist (Cloud Run ~2M requests, 180k vCPU-s) | Scale to zero | **Yes** (billing account) | Rejected under constraint 7. |
| **Zeabur / Back4App / SnapDeploy / Miget** | Small free tiers, auto-sleep, no card claimed | 15–30 min | No | Not selected: too small (256 MB) or too new to trust a portfolio link to. Listed as fallbacks. |

### 3.2 PostgreSQL + pgvector

| Provider | Free allowance | Persistence | Pause behaviour | Card | Verdict |
|---|---|---|---|---|---|
| **Neon Free** | **100 projects**, **1 GB storage/project** (20 GB account cap), **100 CU-hours/project/month**, autoscale to 2 CU (≈8 GB RAM), 10 branches, 5 GB egress/project/mo, **6-hour instant restore**, 1 manual snapshot. Permanent, not a trial. | Yes | Compute suspends after **5 min** idle; resumes in a few hundred ms on the next query; **no CU-hours accrue while suspended**. If the monthly CU budget is exhausted, compute is suspended until the next period (no charge). | **No** | **Selected.** `pgvector` is a supported extension; the `vector` type and HNSW/IVFFlat indexes are available. |
| Supabase Free | 500 MB DB, 2 active projects, 5 GB egress | Yes | **Paused after ~7 days of low activity**, manual resume, 1-year restore window | No | Rejected as primary (a month-old portfolio link that needs a dashboard click is a broken link); valid as the restore target in architecture C. |
| Tembo / Aiven / Cockroach / Prisma Postgres | Varies; Aiven's free may be powered off after notice; Cockroach is not pgvector-compatible | — | — | — | Not shortlisted: pgvector support is either absent or unverified on their free tiers. |

**CU-hour arithmetic (this is what decides whether Neon survives a demo):** 100 CU-hours
÷ 730 hours in a month = **0.137 CU average**. The smallest compute is 0.25 CU, so a
database that never idles would need ~180 CU-hours and be suspended mid-month. With
scale-to-zero, an idle demo accumulates compute only when it is queried: 3 wake-ups/day
× ~5 minutes × 0.25 CU ≈ **0.06 CU-hours/day ≈ 1.9/month**. A busy interview week
(50 visits/day, 5 min each) is still ≈ 31 CU-hours. The budget is comfortable **as long
as nothing polls the database 24/7** — which is exactly why a keep-warm ping must hit
`/health`, never `/ready` or the dashboard.

### 3.3 Redis / queue transport

| Provider | Free allowance | Model | Card | Fit for BullMQ |
|---|---|---|---|---|
| **Redis Cloud Essentials (30 MB free)** | 30 MB in 1 database, **100 ops/sec**, 30 concurrent connections, 5 GB bandwidth/mo, no persistence, no replication | Rate-limited | **No** | **Selected.** No command cap; an idle worker's ~2 ops/s is far below 100/s. Queue data is ephemeral by design — the ledger is in Postgres. |
| Upstash Redis Free | 250 MB, **500K commands/month**, 10 GB bandwidth, 10k commands/s, persistence | Per command | **No** | **Rejected as primary.** See §3.4. Upstash's own docs recommend a paid Fixed plan for BullMQ. |
| Self-hosted Redis in the same container | 0 | — | — | 512 MB is already tight (Node + tsx + worker + `pdf-parse`); not worth it, and it removes the "Redis optional" property. |

> **Superseded 2026-11-28.** Redis documents that *"TLS is not available for Free
> Redis Cloud Essentials plans"* — only the paid Essentials and Pro tiers, or the
> Pro private endpoint, can encrypt. The free tier's `REDIS_URL` would therefore
> be `redis://`, carrying its password and every queue command in clear text over
> the public internet, which is the exposure §12 of `docs/deployment.md` exists to
> prevent. A command cap is the smaller problem, so the deployment now uses
> Upstash free over `rediss://`. The selection above stands as decided.

### 3.4 Why Upstash's 500K commands is the wrong budget for this app

A measured BullMQ run (Nov 2026) reports an **idle worker issuing ~26 app commands per
minute** and ~110 server-side commands per minute once Lua script internals are counted —
≈1.1M app commands/month if it never sleeps. Upstash bills a script as one command plus
one per internal call, and BullMQ's own docs steer Fanout/queue users to Fixed plans.

Two things soften this for us, and one makes it fragile:

- Softening 1: our container sleeps, so the worker is not awake 24/7.
- Softening 2: this app's queue is low-volume (a handful of ingestion jobs).
- Fragility: a visitor who keeps the dashboard open keeps the container awake, and the
  worker's idle chatter then runs at full rate. On a free tier that failure mode is
  "ingestion silently stops mid-month because commands return errors" — during the
  interview, not during setup.

The app also adds its own **worker heartbeat every 15s** (86,400 commands/month on
Upstash) and health probes. Redis Cloud's ops/sec budget has no such cliff. This is a
correction to `docs/deployment.md` §3, which currently says Upstash is "plenty".

> **Superseded 2026-11-28 — the premise, not the arithmetic.** The numbers above
> hold for a worker that never sleeps, and the fragility named here is real. What
> changed is the premise: free Redis Cloud cannot do TLS (§3.3), so the choice
> became a command cap with encryption or no cap without it, and `docs/deployment.md`
> §3 now takes the cap. Two details that soften it further: on Render the container
> spins down after 15 idle minutes, so this chatter is paid only while something is
> happening, and exhausting the allowance fails loudly in the queue while reads,
> search and answers keep working — nothing is billed. One figure above is also
> wrong on its own: a 15 s heartbeat is ≈173,000 commands/month, not 86,400 (which
> corresponds to 30 s).

### 3.5 Static web

| Provider | Free | Notes | Card |
|---|---|---|---|
| **Cloudflare Pages** | 500 builds/mo, 1 concurrent, 20-min timeout, 20,000 files, 25 MiB/file, **unmetered bandwidth, static requests free and unlimited**, 100 custom domains/project, preview deployments | `_redirects` gives SPA fallback; **`_headers` emits a real `Content-Security-Policy` including `frame-ancestors`** (not possible in a meta tag). Monorepo root directory supported → `apps/web`. | **No** |
| Netlify | 300 credits/month since Sept 2025 (builds + bandwidth + functions share one pool) | Works, tighter and less predictable | No |
| Render static sites | Free, CDN | Simplest if you want one provider, but no `_headers` file → CSP would need a different mechanism | No |
| GitHub Pages | Free | No custom response headers at all → cannot keep the CSP | No |

### 3.6 AI providers (free, no card, no local model)

| Need | Choice | Verified free-tier facts | Terms |
|---|---|---|---|
| **Generation** | Gemini API, `gemini-3.5-flash-lite` (the model Phase 5.5 measured) | AI Studio key needs **no card**; free tier for flash-lite reported as **15 RPM / 250k input TPM / 500 RPD**; limits are per **project**, reset midnight Pacific, and Google says they are not guaranteed | Free tier = **Unpaid Service**: Google may use inputs/outputs to improve products; human reviewers may read them. Must be disclosed. In the EEA/CH/UK the paid-data terms apply and free keys may not be used to serve users — not applicable to you in India, but state it. |
| **Embeddings** | `gemini-embedding-001` via `EMBEDDING_PROVIDER=gemini` | **Free of charge on the free tier**, `outputDimensionality: 768` matches the existing `VECTOR(768)` column; task types (`RETRIEVAL_DOCUMENT`/`RETRIEVAL_QUERY`) already implemented; provider L2-normalises below 3072 dims; **no schema change, no index rebuild**; ~100 RPM / 1000 RPD reported | Same Unpaid-Service terms |
| Alternative embedder | Any `openai-compatible` API | Groq/Cerebras/OpenRouter free tiers exist but embedding support and dimensions vary; would need 768 dims | Varies |

Consequence: the $0 demo can ingest arbitrary synthetic documents **and** answer a
visitor's free-text question, without Ollama. Only synthetic data is ever sent.

---

## 4. Three architectures

Every option below uses only services whose free tier is **permanent**, **card-free**,
and **publicly reachable over HTTPS**. Nothing depends on a trial credit, on your
laptop, or on a local model.

### Architecture A — Simplest (fewest providers)

```
Browser
  └─ HTTPS ─► Render Static Site  (apps/web/dist, free CDN)
                 └─ fetch ─► Render Free Web Service (Docker)
                               ├─ node src/index.ts      :$PORT
                               ├─ node workers/ingestion.worker.ts
                               ├─ Neon Free            (Postgres 16 + pgvector)
                               ├─ Redis Cloud 30 MB    (BullMQ)
                               └─ Gemini free tier     (generation + embeddings)
```

- **3 accounts** (Render, Neon, Redis Cloud), 2 Render services, one dashboard to watch.
- **Cost:** ₹0. **Cold start:** ~1 min on the API; static site is a CDN, always warm.
- **The catch:** Render static sites do not read a `_headers` file, so the Phase 6 CSP
  cannot be delivered as a response header. You would either accept a weaker policy
  (meta-tag CSP, no `frame-ancestors`) or hand-roll headers. That trades a security
  guarantee for one fewer signup — a bad trade given constraint 11.
- **Also:** Render's free static hosting shares the workspace's bandwidth/build budget
  with the free web service (5 GB / 500 build-minutes per month), which is fine for a
  demo but couples the two.

### Architecture B — Best balance (**recommended**)

```
                        ┌──────────────────────────────────────────────┐
   Browser ──HTTPS────► │ Cloudflare Pages  (apps/web/dist)            │
                        │  • SPA fallback via _redirects               │
                        │  • strict CSP via _headers (hash-pinned)     │
                        │  • unmetered static bandwidth                │
                        └───────────────┬──────────────────────────────┘
                                        │  fetch https://opspilot-api-7sw4.onrender.com
                                        │  CORS: exact Pages origin
                        ┌───────────────▼──────────────────────────────┐
                        │ Render Free Web Service (one Docker image)   │
                        │  run-all.mjs ─┬─ src/index.ts        :$PORT │
                        │               └─ workers/ingestion.worker.ts│
                        │  512 MB · 0.1 CPU · /health probe · 750 h/mo │
                        └───┬───────────────┬───────────────────┬──────┘
                            │               │                   │
             ┌──────────────▼──┐   ┌────────▼─────────┐  ┌──────▼──────────────┐
             │ Neon Free       │   │ Redis Cloud 30MB │  │ Gemini API free tier│
             │ PG16 + pgvector │   │ BullMQ transport │  │ gen + embeddings    │
             │ 1 GB · 100 CU-h │   │ 100 ops/s        │  │ 500 RPD / 1000 RPD  │
             │ scale-to-zero   │   │ no persistence   │  │ Unpaid-Service terms│
             └─────────────────┘   └──────────────────┘  └─────────────────────┘

   Uploads: /app/uploads inside the single container, transient (deleted after text
   extraction). Durable state: Postgres only. No object storage needed at all.
```

- **4 accounts** (Cloudflare, Render, Neon, Redis Cloud). All no-card, all permanent.
- **Why it wins:** keeps the strict CSP the Phase 6 work earned, keeps ingestion in the
  same container as the API (the fix that made deployment possible), puts the two
  stateful services on providers whose free tiers don't expire, and leaves the frontend
  on the host with the most generous free bandwidth.
- **Weak points:** four dashboards; a cold start of ~1 min on the first API call; Gemini
  RPD is the demo's hard ceiling (≈500 generated answers/day per project); 512 MB caps
  the size of a single ingestion.

### Architecture C — Most resilient within ₹0

```
                    Cloudflare Pages  ──(same build, also deployable to Netlify)
                          │
                    Render Free Web Service ──► Neon Free (primary)
                          │                        │
                          │                        └─ nightly pg_dump ─► private GitHub
                          │                                              Actions artefact
                          └─► Redis Cloud 30MB     └─ documented restore to a *second*
                                                      Neon project / Supabase Free
```

Adds, on top of B, all still free:

1. **Nightly logical backup** — GitHub Actions scheduled workflow runs
   `scripts/db-backup.mjs` against Neon (needs `pg_dump`; the runner has it) and stores a
   gzipped artefact with 90-day retention on a private repo. Free minutes are ample; the
   artefact is the off-host copy Neon's 6-hour window does not give you.
2. **A rehearsed restore target** — a second Neon project (100 are free) created from the
   dump and verified with `db-restore-verify.mjs`. Cheap insurance for "Neon suspended my
   compute" or "I exhausted CU-hours".
3. **Provider-swap runbooks** — the same `dist/` deploys to Netlify unchanged; the same
   image runs on Fly.io the day a card exists; Supabase Free is a documented Postgres
   fallback (with its 7-day pause caveat).
4. **Optional keep-warm** — a GitHub Actions cron hitting `/health` every 14 minutes keeps
   the API awake inside the 750-hour budget (720 h/month) and never touches the DB, so
   Neon still scales to zero. **I do not recommend enabling this by default:** it leaves
   a 30-hour monthly margin, so one redeploy-heavy week suspends every free service in
   the workspace until the next month. It is a knob, not a default.

- **Cost:** ₹0. **Extra effort:** one workflow file, one runbook, one restore rehearsal.
- **What it still cannot survive:** a Render workspace suspension, or Neon exhausting its
  CU budget (mitigated by the dump, not prevented).

### Honest comparison

| Criterion | A | B | C |
|---|---|---|---|
| Setup time (first deploy) | ~40 min | ~60 min | ~2 h |
| Accounts to manage | 3 | 4 | 4 + 1 spare project |
| Strict CSP preserved | **No** (or hand-rolled) | **Yes** | **Yes** |
| Independent backup | No | No | **Yes (nightly dump + restore drill)** |
| Provider-swap readiness | Low | Medium | **High** |
| Maintenance per month | ~10 min | ~15 min | ~25 min |
| Failure surface | 1 host + 2 data + AI | 1 host + 2 data + AI | same, with recovery path |
| Portfolio signal | "It's up" | **"It's up, hardened, documented"** | "It's up, hardened, recoverable" |

My recommendation: **build B, and take C's item 1 (nightly dump) in the same phase** — it
is one workflow file and it is the difference between "I lost the demo" and "I restored it
in 8 minutes". Items 2–4 stay documented but unbuilt until you want them.

---

## 5. M2 preview — how architecture B would work

This is the design I will formalise in M2 after approval; it is here so you can judge the
whole picture before saying yes.

### 5.1 Decisions, stated plainly

| Question | Decision | Why |
|---|---|---|
| Frontend host | **Cloudflare Pages**, root `apps/web`, build `npm ci && npm run build`, output `dist`, env `VITE_API_URL=https://opspilot-api-7sw4.onrender.com` | Only free host that serves a real CSP header via `_headers`; unlimited requests; `_redirects` already in the repo |
| API + worker host | **Render free web service**, Docker, `apps/api` context, start `sh -c "node --import tsx src/scripts/migrate.ts && node run-all.mjs"` | One container keeps the upload hand-off working; migration-as-start avoids the paid pre-deploy hook (B1); advisory lock makes reruns safe |
| Postgres | **Neon Free**, `DATABASE_URL` = pooled string, `DATABASE_SSL_CA` set | pgvector supported, permanent, scale-to-zero, no card |
| Redis | **Redis Cloud Essentials 30 MB**, `REDIS_URL=rediss://…` | No command cap; BullMQ idle chatter is free of quota risk (§3.4) |
| Redis removable? | **No — but it can be made non-blocking.** The app already degrades: reads/writes work, ingestion stalls, `/ready` stays green, `/ingestion/health` reports `queue.available:false` | Preserves the architecture; no code change |
| File storage | **None.** Uploads are a transient hand-off inside the container, deleted after extraction | Matches existing design; avoids paid object storage |
| Background jobs | Same container, second process (`run-all.mjs`), `INGESTION_CONCURRENCY=1` | 512 MB constraint (B4) |
| Migrations | Start command, plus a documented manual path (`DATABASE_URL=… npm run db:migrate`) | No platform hook on free tier |
| Env/secrets | Render environment group (secrets) + Cloudflare Pages build env | Never committed; `VITE_API_URL` is the only frontend var and is public by nature |
| HTTPS | Provider TLS (`*.pages.dev`, `*.onrender.com`) | No domain purchase needed |
| CORS | `CORS_ORIGINS=https://<project>.pages.dev`, `TRUST_PROXY=1` | Exact origin; proxy-aware rate limiting |
| Auth | Unchanged (JWT, org scoping, RBAC) | Constraint 11 |
| Backups | Nightly `pg_dump` artefact from GitHub Actions + Neon 6h restore | C's item 1 |
| Demo data | `scripts/seed-demo.mjs` against the deployed API, then a reset procedure | Already exists and self-verifies |
| Health | Platform probe → `/health`; humans/monitoring → `/ready`, `/ai/health`, `/ingestion/health` | Render's probe fails a deploy if `/ready` is slow while Neon wakes (B5) |
| Logging | Render log stream (JSON lines, `x-request-id`) | Free, and correlated errors remain possible |
| Monitoring | A GitHub Actions uptime check on `/health` + a manual checklist | No paid APM; free synthetic check |
| Deploy workflow | Push to `main` → Render auto-deploy + Pages build; CI gates must pass first | Reproducible, documented |

### 5.2 Deployment order (each step reversible)

1. Neon project → copy pooled URL + CA → run `db:migrate` **from your machine** against it (verified target, per your rule).
2. Redis Cloud 30 MB → copy `rediss://` URL.
3. Render: create environment group (`DATABASE_URL`, `DATABASE_SSL_CA`, `REDIS_URL`, `JWT_SECRET`, `GEMINI_API_KEY`, `GEMINI_MODEL`, `EMBEDDING_PROVIDER=gemini`, `CORS_ORIGINS`, `TRUST_PROXY=1`, `DB_POOL_MAX=5`, `INGESTION_CONCURRENCY=1`, `NODE_ENV=production`) → create the Docker web service from `render.yaml`.
4. Smoke-test the API on its `onrender.com` hostname (§7).
5. Cloudflare Pages project from `apps/web` with `VITE_API_URL` → deploy → set `CORS_ORIGINS` to the final `pages.dev` origin → redeploy the API.
6. Seed the demo tenant against the deployment; record the visited URLs in `docs/phase-7-report.md`.
7. Browser smoke (M6), then documentation (M7, M8).

### 5.3 The only code/config changes being proposed (nothing else)

| # | Change | Files | Why it is necessary | Risk |
|---|---|---|---|---|
| **C1** | `render.yaml` blueprint (one Docker web service, health check `/health`, env group references, `dockerCommand`) | `render.yaml` (new) | Reproducible deploys, documented in the repo, no dashboard-only settings | None at runtime |
| **C2** | Optional `startCommand` script for migrate-then-run | `apps/api/Dockerfile` **or** `render.yaml` only (no app code) | B1 | A failed migration blocks the boot — which is the correct behaviour, and is logged |
| **C3** | Postbuild step that writes `dist/_headers` with the same hash-derived CSP `server.mjs` computes, sharing the policy string | `apps/web/scripts/emit-headers.mjs` (new, ~40 lines), `apps/web/package.json` `build` script | B3 — keeps the Phase 6 CSP on a CDN | A stale hash breaks the theme bootstrap; covered by asserting the header in the smoke test |
| **C4** | Playwright smoke spec + one CI job | `e2e/` (new), `.github/workflows/ci.yml` (+ a `DEPLOYED_URL`-gated job), `package.json` | M6, which Phase 6 explicitly left open | Flaky against a cold start → generous timeouts, one retry, skipped when the secret is absent |

Everything else is configuration and documentation. **No schema change, no new dependency
in the API, no change to auth, tenancy, retrieval or the prompt pipeline.**

---

## 6. M3 preview — the public demo

### 6.1 What the demo data actually is (audited)

- `scripts/seed-demo.mjs` creates one tenant **through the public API**, so every row takes
  the production path: register → org → 6 markdown runbooks uploaded as multipart →
  tickets ingested → logs ingested → 3 investigations (critical/high/medium) → 4 action
  items across statuses → comments/notes. It then prints a verification summary and
  **exits non-zero if the demo is empty**.
- Default credentials in the script: `demo@opspilot.dev` / `OpsPilot!Demo2026`, org
  `Northwind Ops (Demo)`. These are synthetic and already in the repo; they are not secrets,
  but they are also not a security boundary.
- All corpus text is synthetic (checkout service, pool exhaustion, Kafka lag, gateway
  timeouts). No customer data, no credentials, no real documents.
- `apps/api/data/*` are 0-byte placeholders, so the demo **must** be seeded by the script,
  not by uploading those files.
- `npm run embed:demo-fixtures` records vectors for the seeded corpus + 6 canned questions
  into `embeddingFixtures.json` (**159 vectors today**), used by CI and by `fixture`-mode
  demos. With `EMBEDDING_PROVIDER=gemini` on the deployment this recording is **not needed
  for the live demo** — the deployment embeds for real, and the fixture stays as CI's
  deterministic replay.

### 6.2 Options considered

| Option | Visitor experience | Isolation | Abuse/quota risk | Verdict |
|---|---|---|---|---|
| Read-only demo (one account, writes disabled) | Rich | n/a | Low | Needs a `DEMO_READONLY` feature → **out of scope** (no new product features) |
| **Preloaded workspace with published demo credentials** | Rich immediately | One synthetic org; every visitor sees the same data | Medium: visitors can edit/delete demo rows; Gemini RPD is shared | **Recommended as the front door** |
| Disposable accounts (self-register) | Empty workspace, must ingest to see value | **True isolation per org (already implemented)** | Low per visitor, bounded by auth/AI rate limits | **Recommended as the second door** — zero code, real RBAC story |
| Controlled registration (invite/allowlist) | Same as above but gated | Isolated | Lowest | Needs a feature; optional later |

### 6.3 Recommended demo model

**Two doors, no new features:**

1. **"Explore the demo workspace"** — publish `demo@opspilot.dev` on the landing page. The
   visitor sees six runbooks, tickets, logs, three investigations with evidence/timeline/
   hypotheses, action items and comments, and can ask the six recorded questions *plus any
   question of their own* (because embeddings are live). State on the page that the
   workspace is shared and synthetic, and that edits may be reset.
2. **"Create your own workspace"** — the existing register flow gives every visitor an
   isolated org. That is the tenant-isolation demonstration, and it cannot touch the demo
   data.

**Reset:** re-run `node scripts/seed-demo.mjs --force` (idempotent by filename/title) after
heavy use; document it as a 2-minute operation in `docs/portfolio-demo.md`.

**Abuse controls, all existing:** auth 20 requests/15 min per IP, AI 20/min per IP, upload
size and JSON body limits, per-org scoping on every query. **Documented, not coded:** the
Gemini project's 500 RPD for flash-lite is the real ceiling — roughly 60–80 full analyses
plus Q&A per day. If the demo goes viral it will return provider errors, loudly and
honestly, not silently.

---

## 7. Cost breakdown

| Item | Monthly | Notes |
|---|---|---|
| Cloudflare Pages | **₹0** | Static requests free and unlimited; 500 builds/mo |
| Render free web service | **₹0** | 750 instance-hours/workspace; sleeps when idle |
| Neon Free | **₹0** | 100 CU-hours + 1 GB; suspension rather than billing at the cap |
| Redis Cloud 30 MB | **₹0** | 100 ops/s, no command cap |
| Gemini API free tier | **₹0** | No card on the project; free-tier data terms apply |
| TLS / hostnames | **₹0** | Provider subdomains; no domain purchase |
| CI (GitHub Actions) | **₹0** | Public repo → free minutes; the E2E job already runs there |
| **Total** | **₹0** | No trial credits anywhere |

**Surprise-charge analysis:** every selected provider *suspends* rather than bills on the
free plan. The realistic failure is **unavailability**, not a bill: Render suspends all free
web services for the rest of the month if 750 hours are exceeded; Neon suspends compute
when 100 CU-hours are spent; Redis Cloud rate-limits. No selected service requires a card,
so no accidental upgrade path exists.

---

## 8. Risks and mitigations

| # | Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|---|
| R1 | Cold start (~1 min) makes a recruiter think it's broken | High | Medium | A visible "waking the demo…" state already exists (fetch timeout message); landing copy states it; optional keep-warm knob documented |
| R2 | Gemini free-tier RPD exhausted (500/day) | Medium on a busy day | Medium | AI rate limit 20/min per IP; honest provider-error surface; document the ceiling in README limitations |
| R3 | 512 MB OOM during a large PDF upload | Medium if tested with big files | Low (restart) | `INGESTION_CONCURRENCY=1`, document a 2–5 MB demo upload size, `/ingestion/health` shows failures |
| R4 | Neon CU-hours exhausted → compute suspended | Low with scale-to-zero | High (demo down until next period) | No 24/7 polling; probes hit `/health`; nightly dump + second-project restore path |
| R5 | Redis Cloud free instance evicted/lost | Low | Low | Queue is transport only; Postgres ledger + stale-job sweeper recover; `/ingestion/health` reports it |
| R6 | Render workspace suspension (750 h) | Low | High | Sleep by default; avoid keep-warm unless needed; document the arithmetic |
| R7 | Shared demo data vandalised | Medium | Low | Synthetic data; reset script; isolated self-registration path |
| R8 | Free-tier data terms (Gemini Unpaid Service) misunderstood by a reader | Medium | Reputational | Stated on the landing page, in README, and in the demo walkthrough — no real data in the demo |
| R9 | A provider changes its free tier again mid-phase | Medium | Medium | Architecture B is deliberately swappable: static build → Netlify, image → any Docker host, Postgres → Supabase; each swap documented in M2 |
| R10 | Playwright E2E flaky against sleeps | Medium | Low | One spec, generous timeouts, retry 1, `test.skip` when `DEPLOYED_URL` is unset |

---

## 9. What I did not verify (kept separate from the facts above)

- **Not run in this audit:** integration suite, retrieval evaluation, Docker builds, or any
  request to a live provider. Your rule against consuming quotas was respected — no API
  key was used and no account was created.
- **Assumptions to confirm at signup** (they are the numbers most likely to drift):
  Redis Cloud free tier accepts TLS (`rediss://`) and a native Redis client; Gemini's
  embedding free-tier RPD for `gemini-embedding-001` is ~1000/day (published limits for
  embedding models are not on the public rate-limit page); Render's 750 instance-hours
  accounting for a *sleeping* service (docs say a spun-down service uses none); Neon
  pooled connections tolerate `pg`'s unnamed prepared statements with pgvector operators.
- **Third-party claims** (Upstash/BullMQ command counts, Koyeb's free-tier removal,
  Hugging Face's Docker gating) are corroborated by at least two independent readings but
  are not provider-published in every case; they are used only to *reject* options, never
  to justify the recommendation.
- **Regional availability:** Render/Neon/Redis Cloud free tiers exist in a subset of
  regions; the cheapest sane choice for an India-based audience is Render Singapore (if
  offered on free) or Frankfurt/Oregon, and Neon's closest region. This is a latency
  choice, not a correctness one, and will be settled at signup.

---

## 10. Milestones, scope and acceptance criteria

Each milestone ends with tests run, the real diff reviewed, and a report — and stops for
approval if scope changes.

| Milestone | Scope | Files touched | Acceptance criteria |
|---|---|---|---|
| **M4.1 — Pre-deploy hardening** | C1 `render.yaml`, C2 migrate-on-boot, `_headers` emitter (C3); correct the two stale claims in `docs/deployment.md` | `render.yaml`, `apps/web/scripts/emit-headers.mjs`, `apps/web/package.json`, `docs/deployment.md` | `npm run build` emits `dist/_headers` containing the same CSP as `server.mjs`; a local container with the new start command migrates then serves; `npm test`, web tests and `typecheck` still green |
| **M4.2 — Data plane** | Create Neon + Redis Cloud, verify the target, migrate, record CA | docs + env only | `psql \d` shows the `vector` extension and all 10 migrations recorded; `SELECT count(*) FROM schema_migrations` = 10; API `/ready` 200 against Neon |
| **M4.3 — API deploy** | Render service + env group + `/health` probe | `render.yaml`, provider config | Public `https://…/health` 200; `/ready` shows database up, redis up; `/ai/health` reports gemini + 768 dims; container logs show `server.started` and `worker.started` |
| **M4.4 — Web deploy** | Cloudflare Pages, `VITE_API_URL`, CORS round-trip | provider config + `_headers` output | Pages URL serves the shell; deep link `/investigations/x` returns the app; `Content-Security-Policy` header present with a `sha256-` script hash; preflight from the Pages origin returns `access-control-allow-origin` |
| **M4.5 — Demo data** | Seed + reset procedure + landing copy | `docs/phase-7-report.md`, README | Seed exits 0 with a non-empty verification summary; login works; all six canned questions answer with citations; a brand-new visitor question also answers (proves live embeddings) |
| **M4.6 — M5 smoke matrix** | The full checklist: auth, dashboard, ingestion, retrieval, ask, investigation, evidence, follow-up, action item, comment, logout, plus failure modes (bad token, 401/403, 429, provider down, empty result, cold start) | `docs/phase-7-report.md` | Each test recorded as **performed / not performed** with the observed result; tenant isolation re-proven on the deployed instance (two orgs, cross-org read = 404/403) |
| **M4.7 — M6 browser E2E** | One Playwright spec + CI job | `e2e/`, `.github/workflows/ci.yml` | Spec passes locally against the deployed URL; passes in CI on push to `main`; asserts the CSP header and the post-login dashboard |
| **M4.8 — M7/M8 docs** | README refresh (real metrics, live URL, screenshots, assumptions), `docs/portfolio-demo.md`, `docs/phase-7-report.md` | README, 3 docs, screenshots | Every figure traceable to a command in the repo; metrics labelled synthetic evaluation, not production benchmarks; 3–5 min walkthrough script |

**Out of scope, as instructed:** no new product features, no new AI agents, no Kubernetes,
no IaC framework, no paid tier, no new embedding model, no design redesign. If a step needs
something outside this list I will stop and ask.

**Gate before M4.2 (irreversible-ish):** creating accounts and pointing a migration at a
real database. I will not run any migration until you have confirmed the target.

---

## 11. Decision requested

Approve one of:

- **B + nightly dump** (recommended): 4 card-free providers, strict CSP preserved, ~1 h of first-time setup, ~15 min/month maintenance.
- **A**: 3 providers, CSP weakened — simpler signup, worse security story.
- **C full**: B + restore rehearsal + swap runbooks, ~2 h setup, strongest interview story.
- **B with a paid card exception** (Render $7/mo or Fly free-with-card) if you would rather trade ₹0 for no cold starts and no sleep — this contradicts constraint 1/7, so it is your call, not my default.

On approval I will: write this document to `docs/phase-7-audit.md`, then start **M4.1**
(the three small changes and the doc corrections), run the existing checks, and report the
diff before touching any provider account.

---

## 12. Corrections recorded during M4.1

Everything in §§1–11 is as audited. This section records what the M4.1 review changed
or found, kept separate so the original record is still readable as a record.

### 12.1 Migration connections (§5.1 said "`DATABASE_SSL_CA` set", §2.4/B1 said "advisory lock makes concurrent runs safe")

**Verified, not assumed:** `migrate.ts` serialises runs with `SELECT pg_advisory_lock($1)`,
which is a **session-level** lock — it lives as long as the session and is invisible to
other sessions. Neon's pooled endpoint is PgBouncer in **transaction mode**; Neon's own
documentation lists session-level advisory locks as unsupported on pooled connections and
lists *schema migrations* under direct connections. With a transaction-mode pooler a lock
can be taken on one backend and the unlock issued on another, so the lock leaks and two
deploys racing are no longer serialised.

**Correction:** the advisory lock and the checksum ledger are unchanged, but migrations now
run over a connection they own, built from `MIGRATION_DATABASE_URL` when it is set and
`DATABASE_URL` otherwise, and a **pooled hostname is refused** rather than run with a lock
it cannot guarantee. So `MIGRATION_DATABASE_URL` is *technically necessary*, not a
convenience: the API keeps the pooled string, migrations get the direct one. Implemented in
`apps/api/src/scripts/migrationTarget.ts` (unit-tested) and used by `migrate.ts`, which now
also logs `migrate.target` — host, database, which variable, TLS state, never credentials —
before the first statement.

Migration-before-start is the image's own `CMD`:
`node --import tsx src/scripts/migrate.ts && exec node run-all.mjs`. `exec` keeps
`run-all.mjs` as PID 1, so SIGTERM handling is unchanged; `&&` means a failed migration
exits non-zero and never starts the API.

### 12.2 Nightly backup (approved, deliberately not built in M4.1)

Design agreed for the backup milestone, with the constraints from the review:

- `pg_dump --no-owner --format=custom | gzip | age -r $BACKUP_AGE_RECIPIENT` — encrypted
  **before** anything is uploaded. The age identity (private key) never exists in
  Actions; it is generated once, kept offline, and its recipient (public key) is a
  repository secret.
- Only the `.age` file is uploaded. No plaintext dump, no key, no `set -x`, and the job
  must not print the dump or the connection string. `pg_dump` also needs a **direct**
  connection (Neon documents this), same rule as migrations.
- Retention: 14 daily artefacts, then expiry — limited and written down in
  `docs/backup-restore.md`, which also carries the restore steps and the rehearsal result.
- Restore must work **independently** of the workflow: `age -d` with the offline identity,
  `pg_restore` into a second Neon project, then `scripts/db-restore-verify.mjs`. The drill
  is part of the acceptance criteria, not an afterthought — an untested backup is a claim.

### 12.3 What `seed-demo.mjs --force` actually does (§6.3 called it "idempotent")

Audited line by line. **Correction to an earlier revision of this section:** the script
**does** delete rows. It issues `DELETE /documents/:id` in `uploadOne()`'s 503 retry and
when `uploadDocuments()` replaces a document that ended `failed`. Both delete a document
the script itself uploaded moments earlier; nothing else is removed, and there is no
`TRUNCATE` or org-scoped delete: the org id comes from the script's own token, not from input.

`--force` only bypasses the "tickets already present, skipping" branch. Concretely, a
second run:

| Object | Behaviour on re-run |
|---|---|
| Account / organization | Reused (login), never recreated |
| 6 runbooks | Skipped by filename |
| 14 tickets + 32 logs | **Ingested again** — `--force` adds a duplicate copy |
| 3 investigations | Reused by title |
| 4 action items | Reused by title; status repaired to the target |

So `--force` is a **repair + duplicate**, not a reset: it cannot clean up a vandalised demo
workspace, and repeated use grows the ticket and log lists. **Correction to §6.3:** a real
reset needs an org-scoped delete (a `scripts/reset-demo.mjs` that resolves the demo org by
membership and deletes only that org's rows, or a fresh Neon branch). Proposed for M4.5,
not built here. Until then, the documented reset is "recreate the data plane", and the
landing copy must not promise a clean slate.

Tenant isolation itself is unchanged and still test-covered: the shared demo workspace is
one org whose id is public knowledge, which is why it is labelled shared and synthetic.

### 12.4 AI quota protection — the gap (§2.4/B8 said "existing per-IP limits", which is not enough)

The existing limits, verified:

| Limiter | Window | Limit | Scope |
|---|---|---|---|
| `aiRateLimiter` | 60 s | 20 (`AI_RATE_LIMIT_MAX`) | per IP, **in memory, per process** |
| `apiRateLimiter` | 60 s | 120 (`RATE_LIMIT_MAX`) | per IP |
| `authRateLimiter` | 15 min | 20 (`AUTH_RATE_LIMIT_MAX`) | per IP |

There is **no global counter, no daily cap and no per-organization quota** anywhere in the
codebase. Because these are per-IP buckets held in process memory, a distributed set of
visitors — or one visitor behind rotating addresses, or anyone who registers a second org —
each gets a fresh budget. The Gemini free tier is per **project**: 500 requests/day for
`gemini-3.5-flash-lite`. Twenty-five people asking one question each is a full day's quota,
and a modest burst exhausts it in minutes. The failure is then a provider 429 for every
visitor for the rest of the day, which looks like a broken demo.

**Recommendation (a code change, so it needs your approval and is out of M4.1's scope):**
a single project-wide daily budget checked before any provider call, stored in **Postgres**
(Redis has no persistence on the free tier, so a counter there resets on eviction):

- `AI_DAILY_BUDGET` (default 300, ~60% of the provider ceiling, leaving headroom for
  retries and the canned demo) and `AI_EMBEDDING_DAILY_BUDGET` for query embeddings and
  ingestion, which draw on a separate quota.
- One row per UTC date; incremented atomically before the call, never decremented, so a
  provider timeout still counts against the budget.
- When exhausted: **429 with `{ error, budgetResetAt }`** and a UI message saying the demo
  budget is spent until reset — never a fallback to a paid tier, never a silent retry.
- Ingestion is capped separately (`MAX_DOCUMENTS_PER_ORG`, or a per-day ingestion budget),
  because a single visitor uploading 40 documents burns the embedding quota for everyone.

Proposed milestone: M4.4/M4.5, before the demo is announced. It does not weaken auth,
tenancy or retrieval, and it fails closed for spending and open for the site.

### 12.5 Privacy disclosure — exact text to publish

The following belongs in the README, `docs/portfolio-demo.md`, and the demo landing/staging
copy before launch (M4.5/M4.8):

> **This is a demo.** It runs on free tiers for evaluation and experimentation, not for
> production work.
>
> - **Do not submit confidential, personal, customer or production information** — not in
>   uploads, tickets, logs, chat messages or questions.
> - Questions and retrieved evidence excerpts are sent to Google's **Gemini API on the free
>   tier**, which Google treats as an *Unpaid Service*: it may use inputs and outputs to
>   improve its products, and human reviewers may read them. Google's applicable
>   data-handling terms apply.
> - The preloaded workspace contains **synthetic** data about a fictional company.
> - Data in the **shared demo workspace is public to every visitor** and may be reset or
>   deleted at any time without notice. Registering your own organization gives you an
>   isolated workspace, which is still demo infrastructure and still not private.

### 12.6 Other factual corrections made in M4.1

- **`docs/deployment.md` §11** told operators to point the platform health check at
  `/ready`. That contradicts B5 and fails deploys while Neon wakes; corrected to `/health`.
- **`docs/deployment.md` §3/§4/§12** attributed the queue to Upstash and described its
  command budget as "plenty"; replaced with Redis Cloud Essentials and the per-command
  arithmetic, and made the Fly.io row say plainly that a card is required.
- **`docs/deployment.md` §7** said migrations have to be run by hand on a managed host.
  Now documents migrate-before-start and the direct-connection rule.
- **`DATABASE_SSL_CA` still has no CA file.** The variable is therefore **not** declared in
  `render.yaml`: it is only useful once the PEM ships in the image, and a path to a missing
  file makes the process exit. Until the bundle is added (M4.3), Neon traffic is TLS but
  *unverified*, and the API logs `db.tls_without_ca` once. This is a real gap against §5.1's
  "`DATABASE_SSL_CA` set" and is listed as an M4.3 task.
- **Cloudflare `_headers` semantics:** rules that match a request are **combined**, and a
  header name set by two rules is comma-joined — which for `Cache-Control` produces a
  conflicting value. The emitter therefore sets `Cache-Control` once under `/*` and
  detaches it (`! Cache-Control`) before setting the immutable value for `/assets/*`.
- **`docs/deployment.md` §4.1/§5/§8/§10/§11 described a `fixture`-embedding demo.** Corrected
  in the M4.1 review: the documented deployment is `EMBEDDING_PROVIDER=gemini`, `fixture` is
  presented as the CI setting, and the privacy sentence now names uploaded document text.
  The README and `docs/portfolio-demo.md` still need the same treatment (M4.5).
- **`render.yaml` uses inline `envVars` with `sync: false`** rather than a Render
  environment group, so the blueprint is self-contained and the secrets are still entered
  in the dashboard, never in the file.

### 12.7 M4.1 — what changed and what was actually run

| File | Change |
|---|---|
| `render.yaml` (new) | Free Docker web service, `/health` probe, `EMBEDDING_PROVIDER=gemini`, `DB_POOL_MAX=5`, `INGESTION_CONCURRENCY=1`, secrets as `sync: false`; `DATABASE_SSL_CA` left out until the bundle ships in the image |
| `apps/api/Dockerfile` | `CMD` migrates, then `exec`s the supervisor |
| `apps/api/src/scripts/migrate.ts` | Owns a migration-only pool; logs `migrate.target`; lock and checksums untouched |
| `apps/api/src/scripts/migrationTarget.ts` (new) | Resolves the direct connection, refuses a pooled host |
| `apps/api/src/scripts/migrationTarget.test.ts` (new) | 7 unit tests for the above |
| `apps/web/scripts/csp.mjs` (new) | One definition of the policy, used by both hosts |
| `apps/web/scripts/emit-headers.mjs` (new) | Writes `dist/_headers` at build time |
| `apps/web/server.mjs` | Imports the shared policy instead of defining its own |
| `apps/web/package.json`, `apps/web/Dockerfile` | Run the emitter; ship `csp.mjs` in the runtime image |
| `docs/deployment.md` | Redis/Fly/health-check/migration corrections; `MIGRATION_DATABASE_URL` documented; `fixture`-demo paragraphs rewritten for `EMBEDDING_PROVIDER=gemini` |
| `docs/phase-7-audit.md` (new) | This document |

Verification performed (commands, not claims):

- `cd apps/api && npm test` → **343 tests, 343 pass** (62 suites), including the 7 new ones.
- `cd apps/api && npm run typecheck` → exit 0.
- `cd apps/web && npm test` → 17 tests pass.
- `cd apps/web && VITE_API_URL=… npm run build` → exit 0, emits `dist/_headers`;
  `inlineScripts: 1`.
- Inline shell hash recomputed independently with `node:crypto` and found in `_headers`
  (`sha256-yg84r5/YreL6ARAdsa70ABlTzIO08wg7/kmKm/yFrWg=`), and the policy contains no
  `'unsafe-inline'` for scripts and keeps `frame-ancestors 'none'`.
- `server.mjs` served the **byte-identical** CSP (diffed against the generated file),
  returned 200 for `/investigations/abc` (SPA fallback) and
  `public, max-age=31536000, immutable` for `/assets/*`.
- Built `apps/api` image, ran it against a fresh `pgvector/pgvector:pg16`: `migrate.target`
  logged, 10 migrations applied, `vector` extension present, `server.started` and
  `worker.started` after migration, `/ready` reported database and redis up.
- Unreachable database → container exited **1**, `server.started` absent.
- Pooled `MIGRATION_DATABASE_URL` → container exited **1** with the refusal message and
  nothing migrated.

Not done in M4.1, as instructed: no provider account, no deployment, no migration against
Neon, no credentials created or printed, no demo data seeded publicly, no Gemini request.
The migration above ran against a **local disposable compose database**, which is additive
and idempotent.

---

## 13. Status

M4.1 is complete, reviewed once more and committed as one commit; nothing was pushed. The
review brought the `fixture`-embedding documentation in line with the approved Gemini
deployment and dropped `DATABASE_SSL_CA` from `render.yaml`, which could not work before the
CA bundle ships. M4.2 (Neon + Redis Cloud) has not started: it creates accounts and points a
migration at a real database, and it needs your explicit go-ahead and a confirmed target.
