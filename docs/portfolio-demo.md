# OpsPilot AI — portfolio demo guide

A short guide to the running demo: what it is, what to click, what it costs to
run, and what it honestly does not do. `docs/deployment.md` is the operator
manual; `docs/phase-7-report.md` is the engineering record.

---

## What it is

An AI operations copilot. It ingests the three things an on-call engineer
actually reads — runbooks, tickets, logs — chunks and embeds them into Postgres
with pgvector, and answers operational questions with citations back to the
exact chunks the answer was built from. When nothing in the corpus supports an
answer it says **"No reliable operational context found."** instead of inventing
one.

Around that core: multi-tenant auth, investigations with evidence that is
retrieved and graded rather than pasted, human-verified hypotheses, follow-up
questions scoped to one investigation, and action items with an append-only
event history.

## Live demo

| Piece | URL |
|---|---|
| Web app | <https://opspilot-web.pages.dev> |
| API | <https://opspilot-api-7sw4.onrender.com> |
| Liveness | <https://opspilot-api-7sw4.onrender.com/health> |
| AI provider health | <https://opspilot-api-7sw4.onrender.com/ai/health> |

Two of the three are on free tiers that sleep. **The first request after an idle
period can take up to a minute** — that is the platform, not the app. Liveness
answers the question "is the process running"; readiness (`/ready`) checks
Postgres and returns 503 for the first seconds after a Neon wake-up, which is
why the platform probes `/health`.

Sign in with the seeded demo workspace, or create your own organization:

```
demo@opspilot.dev / OpsPilot!Demo2026
```

The workspace is called `Northwind Ops (Demo)` and contains synthetic data about
a fictional company: 6 runbooks, 14 tickets, 32 log events and 3 investigations.

## What to try, in about three minutes

1. **Sign in** and look at the dashboard. The counts, the operational feed and
   the health strip are read from this organization only.
2. **Ask a canned question** from the copilot console — for example *"How do we
   recover from PostgreSQL connection pool exhaustion?"* The answer arrives with
   citations; open one and read the chunk it came from.
3. **Ask something the corpus cannot support** — *"What is our refund policy for
   enterprise customers?"* The honest refusal is the feature.
4. **Upload a document** (Documents → upload a `.md` or `.txt`). Watch it go
   `pending` → `processing` → `processed`, then search for a phrase from it and
   ask a question about it. This is a live embedding round trip, not a fixture.
5. **Open an investigation.** The evidence list was collected by retrieval, each
   row graded `direct` / `historical` / `related` with the reason it was kept.
   Add a comment, ask a follow-up, create an action item, watch the timeline.
6. **Create a second organization** in another browser window and confirm that
   neither workspace can see the other's documents, tickets or investigations.

## Architecture, in one screen

```
browser ──► Cloudflare Pages (static build, strict CSP)
              │  HTTPS + CORS, exact origin allowlist
              ▼
        Render (one container, 512 MB)
          ├─ Express 5 API   :3000
          └─ BullMQ worker   (same filesystem as the API)
              │                    │
              ▼                    ▼
        Neon Postgres          Upstash Redis
        (pgvector, prod        (rediss://, TLS)
         branch)
              │
              ▼
        Gemini free tier (generation + embeddings)
```

Why one container: the API writes the uploaded file and the worker parses it. On
two services the worker gets a path that does not exist. Running both in one
process tree on one filesystem is the whole point of `run-all.mjs`.

## Data handling, before anyone uploads anything

**This is a demo.** It runs on free tiers for evaluation, not for production
work.

- **Do not submit confidential, personal, customer or production information** —
  not in uploads, tickets, logs, comments or questions.
- Questions and the retrieved evidence excerpts go to Google's **Gemini API on
  the free tier**, an *Unpaid Service*: Google may use inputs and outputs to
  improve its products, and human reviewers may read them.
- The preloaded workspace is **synthetic**.
- The **shared demo workspace is public to every visitor** and may be reset
  without notice. Your own organization is isolated from other tenants, but it is
  still demo infrastructure and still not private.

## What it honestly does not do

These are stated because a demo that hides them is a sales page:

- **It sleeps.** Free tiers spin down. Cold start is up to a minute.
- **Retrieval has a similarity floor of 0.65.** A question phrased far from the
  corpus wording can be refused even when the answer exists — measured at 1 in 8
  paraphrases on the seeded corpus. Raising the corpus is the real fix; lowering
  the floor trades refusals for topically-adjacent citations.
- **One shared daily AI quota.** Generation is roughly 500 requests/day on the
  free tier, counted per project. Rate limits are per IP, so a burst of visitors
  can spend the day's allowance for everyone. There is no project-wide budget yet
  (`docs/phase-7-audit.md` §12.4).
- **Reads keep working without Redis; ingestion does not.** `/ingestion/health`
  distinguishes "queue unreachable" from "no worker is alive".
- **Sessions are bearer tokens in `localStorage`** with no revocation beyond
  rotating the signing key, and **no password reset, MFA or email verification.**
- **No backups you control** beyond Neon's 6-hour restore window.

## Engineering decisions worth a question

If this is being walked through in an interview, these are the parts with real
trade-offs behind them:

| Decision | Why |
|---|---|
| Migrations run before start, over a **direct** connection | A `pg_advisory_lock` is session-level; a transaction-mode pooler cannot hold it, so `migrate.ts` refuses a pooled host rather than run with a lock it cannot guarantee |
| `sslmode` is stripped from the connection string | `pg` parses the URL after the options object and lets it win, which silently discarded the shipped CA; with the CA honoured, TLS is actually verified against ISRG Root X1 |
| Strict CSP with a hash, not `'unsafe-inline'` | One definition of the policy in `csp.mjs`, emitted into `_headers` for Pages and served by `server.mjs` for the container; the browser test asserts it |
| `connect-src` is generated from `VITE_API_URL` at build time | A wrong API URL fails the build instead of shipping a login page that cannot call the API |
| The tenant id comes from the token claim, never the body | Every query is scoped by membership; a spoofed `x-organization-id` is a 403, a foreign id is a 404 (see the smoke matrix) |
| Evidence is graded, not just retrieved | `direct` / `historical` / `related` with an inclusion reason, so "why is this in the case file" has an answer |

## Walkthrough outline (3–5 minutes)

| Time | Beat | What is on screen |
|---|---|---|
| 0:00–0:30 | The problem | "On-call engineers read runbooks, tickets and logs. Answers without citations are guesses." |
| 0:30–1:15 | Ask a grounded question | Copilot → pool-exhaustion question → answer with citations → open a citation and read the chunk |
| 1:15–1:45 | The refusal | Ask the refund-policy question → "No reliable operational context found." — the honest boundary |
| 1:45–2:45 | Live ingestion | Upload a short runbook → status to `processed` → search a phrase from it → ask about it |
| 2:45–3:45 | Investigation | Evidence collected by retrieval with grades and reasons → comment → follow-up → action item → timeline |
| 3:45–4:15 | Isolation | Second org, same API, nothing visible across tenants |
| 4:15–4:45 | Deployment honesty | Four free providers, one container, cold start, strict CSP, migrations ledger — and the limits listed above |
