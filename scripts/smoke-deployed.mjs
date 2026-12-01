#!/usr/bin/env node
import { randomUUID } from "node:crypto";

/**
 * The M5 smoke matrix, run against a *deployed* instance.
 *
 * `apps/api/e2e/smoke.mjs` proves the deployment topology on a throwaway
 * compose stack. This one is the thing a reviewer actually cares about: the
 * public URL, the real Neon branch, the real Upstash queue and the real Gemini
 * key, driven as two separate organizations so tenant isolation is re-proven on
 * the deployed instance rather than only in CI.
 *
 * Every case is recorded as performed or not performed, with what was observed.
 * A case that cannot be performed honestly on a live deployment (there is no
 * second API instance to take a provider down on) is recorded as not performed
 * instead of being quietly skipped -- a matrix that only lists its successes is
 * a marketing document, not a test report.
 *
 * Usage, against the deployment:
 *
 *   node scripts/smoke-deployed.mjs
 *
 * Or against a local stack:
 *
 *   SMOKE_API_URL=http://127.0.0.1:3210 SMOKE_WEB_URL=http://127.0.0.1:4173 \
 *     node scripts/smoke-deployed.mjs
 *
 * It exits non-zero when a performed case fails. Costs: one upload, two
 * tickets, three log lines, two questions, two searches and one evidence
 * collection, all of which spend free-tier quota.
 */

const API_URL = (process.env.SMOKE_API_URL ?? "https://opspilot-api-7sw4.onrender.com").replace(/\/$/, "");
const WEB_URL = (process.env.SMOKE_WEB_URL ?? "https://opspilot-web.pages.dev").replace(/\/$/, "");
/** The browser origin the API is configured to allow. */
const ORIGIN = process.env.SMOKE_ORIGIN ?? WEB_URL;

/** Render's free plan sleeps after 15 minutes; the wake-up is the slowest path. */
const REQUEST_TIMEOUT_MS = 180_000;
const INGESTION_TIMEOUT_MS = 240_000;
const POLL_INTERVAL_MS = 3_000;

/**
 * Long enough to clear the chunker's minimum, and distinctive enough that a
 * search for its subject should find it in a corpus that also contains the
 * seeded demo runbooks.
 */
const RUNBOOK = `Smoke matrix runbook — bevameter calibration

The bevameter rig is recalibrated at the start of every shift. Zero the load
cell, then run the reference plate three times and record each reading; a spread
wider than two percent between the three runs means the rig is drifting and must
be serviced before any measurement is trusted.

If the spread is inside tolerance, store the calibration constant alongside the
shift identifier. Measurements taken before the constant was stored cannot be
compared with measurements taken after it, because the scale differs.

When a reading looks impossible, do not discard it. Re-run the reference plate
first: an impossible reading that repeats is a real fault in the rig, and an
impossible reading that does not repeat is a sensor or cable problem worth
recording in the maintenance log.

Finally, note the ambient temperature in the shift log. The plate expands with
heat, and the shift supervisor needs that number to decide whether two shifts'
readings are comparable. This runbook exists because that decision was once made
without it.
`;

const cases = [];

function record(id, name, state, ok, detail) {
  cases.push({ id, name, state, ok, detail });
  const mark = state === "not-performed" ? "-" : ok ? "PASS" : "FAIL";
  console.log(`  [${mark}] ${id} ${name} — ${detail}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function decodeClaims(token) {
  const [, payload] = token.split(".");
  if (!payload) {
    throw new Error("the server returned a token that is not a JWT");
  }
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
}

async function raw(path, { method = "GET", token, organizationId, body, headers = {}, base = API_URL } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(`${base}${path}`, {
      method,
      signal: controller.signal,
      headers: {
        origin: ORIGIN,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(organizationId ? { "x-organization-id": organizationId } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    const text = await response.text();
    let data = text;
    try {
      data = JSON.parse(text);
    } catch {
      /* html or empty */
    }

    return { status: response.status, headers: response.headers, data };
  } finally {
    clearTimeout(timer);
  }
}

function short(value, limit = 160) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/**
 * One case: run it, record the observation, never let a failure abort the rest
 * of the matrix. A case that throws is a failure with the error text, which is
 * the useful part.
 */
async function step(id, name, run) {
  try {
    const detail = await run();
    record(id, name, "performed", true, detail);
  } catch (error) {
    record(id, name, "performed", false, error instanceof Error ? error.message : String(error));
  }
}

function expect(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

async function register(organizationName) {
  const email = `smoke-${randomUUID()}@example.test`;
  const password = `smoke-${randomUUID()}`;
  const response = await raw("/auth/register", {
    method: "POST",
    body: { email, password, organizationName },
  });

  expect(response.status === 201, `register returned ${response.status}: ${short(response.data)}`);
  const token = response.data.token;
  expect(typeof token === "string" && token.length > 0, "register returned no token");
  const organizationId = decodeClaims(token).organizationId;
  expect(organizationId, "the issued token carries no organizationId");

  return { email, password, token, organizationId };
}

async function waitForProcessed(documentId, token, organizationId) {
  const deadline = Date.now() + INGESTION_TIMEOUT_MS;
  let last = "no response";

  while (Date.now() < deadline) {
    const response = await raw(`/documents/${documentId}`, { token, organizationId });
    if (response.status !== 200) {
      last = `HTTP ${response.status}`;
    } else {
      const status = response.data.processingStatus;
      if (status === "processed" || status === "failed") {
        return response.data;
      }
      last = status;
    }
    await sleep(POLL_INTERVAL_MS);
  }

  throw new Error(`document ${documentId} never left "${last}" within ${INGESTION_TIMEOUT_MS}ms`);
}

async function main() {
  console.log(`\nsmoke matrix — API ${API_URL}\n              web ${WEB_URL}\n              origin ${ORIGIN}\n`);

  // ---------------------------------------------------------------- platform ---

  // 1. Liveness, and the only honest cold-start measurement: a free instance
  //    that was asleep cannot answer quickly, and its own uptime says so.
  let coldStart = "not measured";
  await step("P1", "cold start / liveness (/health)", async () => {
    const started = Date.now();
    const response = await raw("/health");
    const elapsed = Date.now() - started;
    expect(response.status === 200, `/health returned ${response.status}`);
    const uptime = Number(response.data.uptime);
    coldStart = `${elapsed} ms, process uptime ${Math.round(uptime)} s when answered`;
    return coldStart;
  });

  // 2. CORS: the configured browser origin gets an allow header on a real
  //    preflight, and an unrelated origin does not. This is the browser's gate.
  await step("P2", "CORS preflight from the Pages origin", async () => {
    const response = await fetch(`${API_URL}/auth/register`, {
      method: "OPTIONS",
      headers: {
        origin: ORIGIN,
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type",
      },
    });
    const allow = response.headers.get("access-control-allow-origin");
    expect(allow === ORIGIN, `preflight returned ${response.status} with allow-origin ${allow}`);

    const foreign = await fetch(`${API_URL}/auth/register`, {
      method: "OPTIONS",
      headers: { origin: "https://not-configured.example", "access-control-request-method": "POST" },
    });
    expect(
      !foreign.headers.get("access-control-allow-origin"),
      "an unconfigured origin received access-control-allow-origin"
    );
    return `allow-origin ${allow}; unconfigured origin refused`;
  });

  // 3. The static site: the SPA deep link must return the app shell rather than
  //    a 404, and its CSP must be the strict one with the API in connect-src.
  await step("P3", "SPA deep link and CSP on the deployed site", async () => {
    const deep = await fetch(`${WEB_URL}/copilot`);
    const html = await deep.text();
    expect(deep.status === 200, `GET /copilot returned ${deep.status}`);
    expect(html.includes('id="root"'), "/copilot did not return the app shell");

    const shell = await fetch(`${WEB_URL}/`);
    const csp = shell.headers.get("content-security-policy") ?? "";
    expect(csp.includes(`connect-src 'self' ${API_URL}`), `connect-src does not name ${API_URL}`);
    expect(csp.includes("frame-ancestors 'none'"), "frame-ancestors 'none' is missing");
    // The inline theme bootstrap is allowed by hash, never by 'unsafe-inline'.
    // A policy that needed 'unsafe-inline' for scripts would be a loosened CSP.
    const scriptSrc = csp.split("script-src")[1]?.split(";")[0] ?? "";
    expect(!/'unsafe-inline'/.test(scriptSrc), "script-src allows 'unsafe-inline'");
    const hash = /script-src[^;]*sha256-[A-Za-z0-9+/=]+/.exec(csp);
    expect(hash, "script-src has no sha256 hash");
    return `deep link 200 with shell; strict CSP with ${hash[0].split(" ").pop()}`;
  });

  // ---------------------------------------------------------------- identity ---

  const orgA = await register("Smoke A (deployed matrix)");
  record("A0", "sign-up creates a user, org and owner membership", "performed", true, "201 with a token for a new organization");

  await step("A1", "sign-in with the same credentials", async () => {
    const response = await raw("/auth/login", {
      method: "POST",
      body: { email: orgA.email, password: orgA.password },
    });
    expect(response.status === 200, `login returned ${response.status}: ${short(response.data)}`);
    expect(
      decodeClaims(response.data.token).organizationId === orgA.organizationId,
      "login issued a token for a different organization"
    );
    return "200, same organization in the new token";
  });

  await step("A2", "session (/auth/me) and membership list", async () => {
    const me = await raw("/auth/me", { token: orgA.token, organizationId: orgA.organizationId });
    expect(me.status === 200, `/auth/me returned ${me.status}`);
    expect(me.data.organization?.id === orgA.organizationId, "/auth/me returned the wrong organization");

    const members = await raw("/organization/members", { token: orgA.token, organizationId: orgA.organizationId });
    expect(members.status === 200, `/organization/members returned ${members.status}`);
    const list = Array.isArray(members.data) ? members.data : members.data.members ?? [];
    expect(list.length >= 1, "the organization has no members");
    return `me + ${list.length} member(s)`;
  });

  // ------------------------------------------------------- dashboard surface ---

  await step("D1", "dashboard reads (/insights/overview, /insights/operations)", async () => {
    const overview = await raw("/insights/overview", { token: orgA.token, organizationId: orgA.organizationId });
    expect(overview.status === 200, `/insights/overview returned ${overview.status}`);
    const operations = await raw("/insights/operations", { token: orgA.token, organizationId: orgA.organizationId });
    expect(operations.status === 200, `/insights/operations returned ${operations.status}`);
    const queue = await raw("/insights/action-items", { token: orgA.token, organizationId: orgA.organizationId });
    expect(queue.status === 200, `/insights/action-items returned ${queue.status}`);
    return "overview, operations and the action-item queue all 200";
  });

  // --------------------------------------------------------------- ingestion ---

  const ticketResponse = await raw("/tickets/ingest", {
    method: "POST",
    token: orgA.token,
    organizationId: orgA.organizationId,
    body: [
      {
        title: "Bevameter rig drift reported after the night shift",
        description:
          "Two of three reference-plate runs spread 4.1% apart. The rig was serviced and recalibrated; measurements from the night shift are suspect.",
        status: "open",
        priority: "high",
      },
      {
        title: "Missing ambient temperature in the shift log",
        description: "Shifts 14 and 15 logged plate readings with no ambient temperature, so comparability is unknown.",
        status: "in_progress",
        priority: "medium",
      },
    ],
  });

  record(
    "I1",
    "ticket ingestion",
    "performed",
    ticketResponse.status === 201,
    `${ticketResponse.status}, count ${ticketResponse.data?.count}, jobsQueued ${ticketResponse.data?.jobsQueued}`
  );

  const logResponse = await raw("/logs/ingest", {
    method: "POST",
    token: orgA.token,
    organizationId: orgA.organizationId,
    body: [
      { level: "warn", message: "bevameter reference plate spread 4.1% exceeds 2% tolerance", service: "bevameter-rig", environment: "lab", timestamp: new Date().toISOString() },
      { level: "info", message: "bevameter calibration constant stored for shift 16", service: "bevameter-rig", environment: "lab", timestamp: new Date().toISOString() },
      { level: "error", message: "bevameter load cell zeroing failed, retry succeeded", service: "bevameter-rig", environment: "lab", timestamp: new Date().toISOString() },
    ],
  });

  record(
    "I2",
    "log ingestion",
    "performed",
    logResponse.status === 201,
    `${logResponse.status}, count ${logResponse.data?.count}, groupsTouched ${logResponse.data?.groupsTouched}`
  );

  let documentId = null;
  await step("I3", "document upload and worker indexing", async () => {
    const form = new FormData();
    form.set("file", new Blob([RUNBOOK], { type: "text/plain" }), "smoke-matrix-runbook.txt");

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let uploaded;
    try {
      uploaded = await fetch(`${API_URL}/documents/upload`, {
        method: "POST",
        signal: controller.signal,
        headers: {
          origin: ORIGIN,
          authorization: `Bearer ${orgA.token}`,
          "x-organization-id": orgA.organizationId,
        },
        body: form,
      });
    } finally {
      clearTimeout(timer);
    }

    const body = await uploaded.json().catch(() => ({}));
    expect(uploaded.status === 202, `upload returned ${uploaded.status}: ${short(body)}`);
    documentId = body.id;
    expect(documentId, "the upload response carries no document id");

    const document = await waitForProcessed(documentId, orgA.token, orgA.organizationId);
    expect(
      document.processingStatus === "processed",
      `ingestion ended as "${document.processingStatus}": ${document.processingError ?? "no reason"}`
    );
    expect(document.chunkCount >= 1, "processed but no chunks stored");
    return `202 queued, then processed with ${document.chunkCount} chunk(s)`;
  });

  await step("I4", "worker heartbeat (/ingestion/health)", async () => {
    const response = await raw("/ingestion/health", { token: orgA.token, organizationId: orgA.organizationId });
    expect(response.status === 200, `/ingestion/health returned ${response.status}`);
    const worker = response.data.worker?.status;
    expect(worker === "up", `worker heartbeat is "${worker}"`);
    return `worker up, queue available ${response.data.queue?.available}`;
  });

  // -------------------------------------------------------------- retrieval ---

  await step("R1", "retrieval finds the uploaded document (/ai/search)", async () => {
    const response = await raw("/ai/search", {
      method: "POST",
      token: orgA.token,
      organizationId: orgA.organizationId,
      body: { query: "bevameter rig calibration reference plate spread", limit: 5 },
    });
    expect(response.status === 200, `/ai/search returned ${response.status}: ${short(response.data)}`);
    const results = response.data.results ?? [];
    expect(results.length >= 1, "search returned no results");
    expect(
      results.some((result) => result.sourceId === documentId),
      "the uploaded document is not in the results"
    );
    const top = results[0];
    return `${results.length} hit(s), top matchType ${top.matchType}, similarity ${top.similarity}`;
  });

  await step("R2", "empty result is an honest miss, not an error", async () => {
    const response = await raw("/ai/search", {
      method: "POST",
      token: orgA.token,
      organizationId: orgA.organizationId,
      body: { query: "zzzz qqqq xylophonic quasar nonsense terms", limit: 5 },
    });
    expect(response.status === 200, `/ai/search returned ${response.status}`);
    const total = response.data.totalResults ?? (response.data.results ?? []).length;
    expect(total === 0, `a nonsense query returned ${total} result(s)`);
    return "200 with 0 results";
  });

  // ---------------------------------------------------------------- answers ---

  await step("Q1", "RAG answer with citations (/ai/ask)", async () => {
    const response = await raw("/ai/ask", {
      method: "POST",
      token: orgA.token,
      organizationId: orgA.organizationId,
      body: { question: "What does a wide spread between reference plate runs mean for the bevameter rig?" },
    });
    expect(response.status === 200, `/ai/ask returned ${response.status}: ${short(response.data)}`);
    // The route returns `sources` (the web app's RagSource[]), not `citations`.
    const sources = response.data.sources ?? response.data.citations ?? [];
    expect(sources.length >= 1, `the answer carried no sources (keys: ${Object.keys(response.data ?? {}).join(",")})`);
    expect(String(response.data.answer ?? "").trim().length > 0, "the answer was empty");
    return `200, ${sources.length} source(s), confidence ${response.data.confidence ?? "n/a"}`;
  });

  await step("Q2", "ungrounded question is refused rather than invented (/ai/ask)", async () => {
    const response = await raw("/ai/ask", {
      method: "POST",
      token: orgA.token,
      organizationId: orgA.organizationId,
      body: { question: "What is the capital of the fictional planet Zorblax in our runbooks?" },
    });
    expect(response.status === 200, `/ai/ask returned ${response.status}`);
    const answer = String(response.data.answer ?? "");
    const sources = response.data.sources ?? response.data.citations ?? [];
    expect(
      /no reliable operational context/i.test(answer) || sources.length === 0,
      `an ungrounded question was answered with ${sources.length} source(s): ${short(answer)}`
    );
    return short(answer, 90);
  });

  // ------------------------------------------------------------ investigation ---

  let investigationId = null;
  let actionItemId = null;

  await step("V1", "investigation creation with evidence collection", async () => {
    const response = await raw("/investigations", {
      method: "POST",
      token: orgA.token,
      organizationId: orgA.organizationId,
      body: {
        title: `Bevameter drift after the night shift (${new Date().toISOString()})`,
        description:
          "Reference plate spread reached 4.1% against a 2% tolerance on the night shift, so every measurement taken before recalibration is suspect.",
        severity: "high",
        service: "bevameter-rig",
        errorSignature: "reference plate spread above tolerance",
        sourceTypes: ["document", "ticket"],
        collectEvidence: true,
      },
    });
    expect(response.status === 201, `create investigation returned ${response.status}: ${short(response.data)}`);
    investigationId = response.data.investigation?.id ?? response.data.id;
    expect(investigationId, "the response carries no investigation id");
    const collection = response.data.collection;
    return collection
      ? `201, evidence added ${collection.added ?? 0}, queries ${(collection.queries ?? []).length}`
      : "201 (no collection summary)";
  });

  await step("V2", "evidence set and manual link", async () => {
    const detail = await raw(`/investigations/${investigationId}`, {
      token: orgA.token,
      organizationId: orgA.organizationId,
    });
    expect(detail.status === 200, `GET investigation returned ${detail.status}`);
    const evidence = detail.data.evidence ?? [];

    const tickets = await raw("/tickets", { token: orgA.token, organizationId: orgA.organizationId });
    const list = Array.isArray(tickets.data) ? tickets.data : tickets.data.tickets ?? [];
    expect(list.length >= 1, "no ticket to link as evidence");

    const linked = await raw(`/investigations/${investigationId}/evidence`, {
      method: "POST",
      token: orgA.token,
      organizationId: orgA.organizationId,
      body: {
        sourceType: "ticket",
        sourceId: list[0].id,
        reason: "The drift ticket is the trigger for this investigation.",
      },
    });
    expect([200, 201].includes(linked.status), `manual link returned ${linked.status}: ${short(linked.data)}`);
    const after = await raw(`/investigations/${investigationId}`, {
      token: orgA.token,
      organizationId: orgA.organizationId,
    });
    const total = (after.data.evidence ?? []).length;
    expect(total >= 1, "the investigation has no evidence after linking");
    return `${evidence.length} collected, ${total} total after a manual link`;
  });

  await step("V3", "follow-up question answered from this investigation", async () => {
    const response = await raw(`/investigations/${investigationId}/questions`, {
      method: "POST",
      token: orgA.token,
      organizationId: orgA.organizationId,
      body: { question: "Which measurements are still trustworthy after the recalibration?" },
    });
    expect(response.status === 200, `follow-up returned ${response.status}: ${short(response.data)}`);
    const answer = response.data.answer ?? response.data.question?.answer ?? "";
    expect(String(answer).trim().length > 0, "the follow-up returned no answer");

    const listed = await raw(`/investigations/${investigationId}/questions`, {
      token: orgA.token,
      organizationId: orgA.organizationId,
    });
    expect(listed.status === 200, `listing follow-ups returned ${listed.status}`);
    return `answered and stored (${(listed.data.questions ?? []).length} exchange(s))`;
  });

  await step("V4", "timeline and comment", async () => {
    const comment = await raw(`/investigations/${investigationId}/comments`, {
      method: "POST",
      token: orgA.token,
      organizationId: orgA.organizationId,
      body: { body: "Smoke matrix: confirming the rig was serviced and the constant stored." },
    });
    expect(comment.status === 201, `comment returned ${comment.status}: ${short(comment.data)}`);

    const timeline = await raw(`/investigations/${investigationId}/timeline`, {
      token: orgA.token,
      organizationId: orgA.organizationId,
    });
    expect(timeline.status === 200, `timeline returned ${timeline.status}`);
    // The route returns `events` plus a `summary`; `summary.total` is the count
    // it reports, and the events are already in chronological order.
    const events = timeline.data.events ?? timeline.data.entries ?? [];
    expect(events.length >= 1, "the timeline is empty after an activity row was written");
    return `comment 201, timeline ${events.length} event(s)`;
  });

  await step("V5", "action item created and transitioned", async () => {
    const created = await raw(`/investigations/${investigationId}/action-items`, {
      method: "POST",
      token: orgA.token,
      organizationId: orgA.organizationId,
      body: {
        title: "Add the ambient temperature field to the shift log form",
        description: "Two shifts logged readings with no temperature, so comparability is unknown.",
        priority: "high",
        dueAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
    });
    expect(created.status === 201, `create action item returned ${created.status}: ${short(created.data)}`);
    actionItemId = created.data.item?.id ?? created.data.id;
    expect(actionItemId, "the response carries no action item id");

    const patched = await raw(`/investigations/${investigationId}/action-items/${actionItemId}`, {
      method: "PATCH",
      token: orgA.token,
      organizationId: orgA.organizationId,
      body: { status: "in_progress" },
    });
    expect(patched.status === 200, `patch action item returned ${patched.status}: ${short(patched.data)}`);
    const status = (patched.data.item ?? patched.data).status;
    expect(status === "in_progress", `status is "${status}" after the transition`);
    return "201 then 200 with status in_progress";
  });

  // ------------------------------------------------------------ isolation ---

  const orgB = await register("Smoke B (isolation control)");

  await step("S1", "unauthenticated and bad-token access", async () => {
    const anonymous = await raw(`/documents/${documentId ?? randomUUID()}`);
    expect(anonymous.status === 401, `anonymous GET returned ${anonymous.status}`);

    const badToken = await raw("/documents", {
      token: "not.a.token",
      organizationId: orgB.organizationId,
    });
    expect(badToken.status === 401, `a malformed token returned ${badToken.status}`);
    return "401 for both";
  });

  await step("S2", "cross-org reads are refused (two real organizations)", async () => {
    // orgB's own organization id, asking for orgA's resources: the resource is
    // simply not in scope, so it must read as absent, not as forbidden-but-there.
    const foreignInvestigation = await raw(`/investigations/${investigationId}`, {
      token: orgB.token,
      organizationId: orgB.organizationId,
    });
    expect(
      [403, 404].includes(foreignInvestigation.status),
      `a foreign investigation returned ${foreignInvestigation.status}`
    );

    const foreignDocument = await raw(`/documents/${documentId}`, {
      token: orgB.token,
      organizationId: orgB.organizationId,
    });
    expect([403, 404].includes(foreignDocument.status), `a foreign document returned ${foreignDocument.status}`);

    // orgB presenting orgA's id: membership is checked before scope, so this is
    // a 403 -- it must not be allowed to read orgA just by naming it.
    const spoofed = await raw(`/documents/${documentId}`, {
      token: orgB.token,
      organizationId: orgA.organizationId,
    });
    expect([403, 404].includes(spoofed.status), `a spoofed organization header returned ${spoofed.status}`);

    // orgB's own lists must be empty of orgA's data.
    const orgBDocuments = await raw("/documents", { token: orgB.token, organizationId: orgB.organizationId });
    expect(orgBDocuments.status === 200, `orgB /documents returned ${orgBDocuments.status}`);
    const list = Array.isArray(orgBDocuments.data) ? orgBDocuments.data : orgBDocuments.data.documents ?? [];
    expect(list.length === 0, `orgB sees ${list.length} document(s) it does not own`);
    return `investigation ${foreignInvestigation.status}, document ${foreignDocument.status}, spoofed ${spoofed.status}, orgB list empty`;
  });

  // ------------------------------------------------------- failure modes ---

  await step("F1", "rate limit returns 429 (broad per-IP budget)", async () => {
    // Unauthenticated requests count toward the same per-IP bucket and cost no
    // database work: 401 until the window is exhausted, then 429.
    let saw429 = false;
    let attempts = 0;
    for (; attempts < 200 && !saw429; attempts += 1) {
      const response = await raw("/documents");
      if (response.status === 429) {
        saw429 = true;
        break;
      }
    }
    expect(saw429, `no 429 after ${attempts} requests`);
    return `429 after ${attempts + 1} requests in one 60 s window`;
  });

  // Honest "not performed" rows: these cannot be produced on a live free
  // deployment without a second instance or a provider outage.
  record("F2", "provider down (generation fails closed)", "not-performed", true, "needs a controlled provider outage; not induced on the live key");
  record("F3", "logout", "not-performed", true, "logout is a client-side token discard; the API exposes no logout route (auth routes are register, login, me)");
  record("F4", "expired/revoked session", "not-performed", true, "would need to wait out JWT_EXPIRES_IN or rotate JWT_SECRET on the live service");

  // --------------------------------------------------------------- summary ---

  const performed = cases.filter((entry) => entry.state === "performed");
  const failed = performed.filter((entry) => !entry.ok);
  const notPerformed = cases.filter((entry) => entry.state === "not-performed");

  console.log(`\n| # | Case | Result | Observed |`);
  console.log(`|---|---|---|---|`);
  for (const entry of cases) {
    const verdict = entry.state === "not-performed" ? "not performed" : entry.ok ? "performed, pass" : "performed, **fail**";
    console.log(`| ${entry.id} | ${entry.name} | ${verdict} | ${String(entry.detail).replace(/\|/g, "\\|")} |`);
  }

  console.log(
    `\n${performed.length - failed.length}/${performed.length} performed cases passed, ` +
      `${notPerformed.length} recorded as not performed.`
  );
  if (coldStart !== "not measured") {
    console.log(`cold start observation: ${coldStart}`);
  }
  console.log(`organizations used: ${orgA.organizationId} and ${orgB.organizationId} (both disposable smoke tenants)`);

  if (failed.length > 0) {
    console.error(`\nfailed: ${failed.map((entry) => entry.id).join(", ")}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`smoke matrix aborted: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
