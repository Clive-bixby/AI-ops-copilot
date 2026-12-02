import { pool } from "../core/db.js";
import { setBudgetStoreForTests } from "../modules/ai/aiBudget.service.js";
import { generateEmbedding } from "../modules/ai/embedding.service.js";
import {
  CONFIDENCE_THRESHOLDS,
  estimateConfidence,
} from "../modules/ai/rag.service.js";
import { inMemoryBudgetStore } from "../test/budgetTestStore.js";

/**
 * Measures the similarity distribution the confidence bands are calibrated
 * against, and prints the label the current bands assign to each question.
 *
 * Why this exists: `estimateConfidence()` is a function of retrieval scores, and
 * those scores belong to an embedding model and a corpus, not to the code. The
 * bands are `0.80` / `0.68` because of what `gemini-embedding-001` produces on
 * the seeded demo corpus; another model, or a corpus grown by an order of
 * magnitude, can move the whole distribution underneath them and turn every
 * answer `low` (or every irrelevant one `medium`) without a single test failing.
 *
 * Run it before changing the embedding model, the chunking, or the bands:
 *
 *   DATABASE_URL=<target> EMBEDDING_PROVIDER=gemini \
 *     EMBEDDING_MODEL=gemini-embedding-001 EMBEDDING_DIMENSIONS=768 \
 *     npm run measure:confidence
 *
 * The `EMBEDDING_*` overrides matter when the local `.env` points at a different
 * provider: comparing a nomic query vector against stored Gemini vectors returns
 * nothing at all, because the query filters on `embedding_model`.
 *
 * Question sets are deliberately split. "Off-topic" questions are the control:
 * every one of them must read `low`, or a band is admitting evidence that does
 * not answer the question. The `0.65` search floor is applied here only as a
 * count (`kept`), never as a filter — the raw top-8 is what shows how much
 * headroom the floor and the bands have.
 */

// The same unit-test seam `aiBudget.test.ts` uses: this script spends no project
// budget and wants no API pool of its own.
setBudgetStoreForTests(inMemoryBudgetStore());

const CANNED = [
  "How do we recover from PostgreSQL connection pool exhaustion?",
  "What is the rollback procedure for a failed deployment?",
  "Why did checkout return 502s after release 2026.11.19-3?",
  "What should we do when the payment gateway times out at peak traffic?",
  "What does a missing ingestion worker heartbeat mean?",
  "Which open tickets need immediate triage?",
];

const PARAPHRASES = [
  "How much replication lag should we expect on the read replica, and when must we avoid reading from it?",
  "What should we check before paging the payments team about gateway timeouts?",
  "How many connections does the checkout service hold, and what happens when they run out?",
  "Who approves break-glass access, and how long does it stay valid?",
  "What do we do when the ingestion worker stops sending heartbeats?",
  "When do we page on-call for a SEV1 instead of opening a ticket?",
  "How do we stop a retry storm from making an outage worse?",
  "Which steps prove a deploy is healthy again after a rollback?",
];

// Absent from the corpus on purpose. If these reach a band, the band is wrong.
const OFF_TOPIC = [
  "How do I bake sourdough bread with a stiff starter?",
  "What is the capital of the fictional planet Zorblax?",
  "Explain the offside rule in football.",
  "What is the airspeed velocity of an unladen swallow?",
  "Summarise the Kubernetes admission controller configuration.",
  "How do I renew a passport in another country?",
];

const MIN_SIMILARITY = 0.65;
const TOP_K = 8;

type Sample = {
  question: string;
  sims: number[];
  best: number;
  kept: number;
  meanKept: number;
  label: string;
};

const toSql = (vector: number[]): string => `[${vector.join(",")}]`;

const orgs = await pool.query<{ id: string; name: string; chunks: number }>(
  `SELECT o.id, o.name, count(c.id)::int AS chunks
     FROM organizations o
     LEFT JOIN source_chunks c ON c.organization_id = o.id
    WHERE o.name LIKE 'Northwind%'
    GROUP BY o.id, o.name
    ORDER BY o.created_at
    LIMIT 1`
);

if (orgs.rowCount === 0) {
  console.error("No demo organization ('Northwind%') on this database.");
  process.exit(1);
}

const org = orgs.rows[0]!;
console.log(
  `org "${org.name}" · ${org.chunks} chunks · keeping ≥ ${MIN_SIMILARITY} · top ${TOP_K}\n` +
    `bands: high ≥ ${CONFIDENCE_THRESHOLDS.high} (needs 2 scored chunks), medium ≥ ${CONFIDENCE_THRESHOLDS.medium}\n`
);

let embeddingIdentity = "";

async function measure(question: string): Promise<Sample> {
  const { embedding, model, dimensions } = await generateEmbedding(question, "query");
  embeddingIdentity ||= `${model}/${dimensions}`;

  const result = await pool.query<{ similarity: number }>(
    `SELECT 1 - (embedding <=> $2::vector) AS similarity
       FROM source_chunks
      WHERE organization_id = $1
        AND embedding_model = $3
        AND embedding_dimensions = $4
      ORDER BY embedding <=> $2::vector
      LIMIT $5`,
    [org.id, toSql(embedding), model, dimensions, TOP_K]
  );

  const sims = result.rows.map((row) => row.similarity);
  const kept = sims.filter((similarity) => similarity >= MIN_SIMILARITY);
  const meanKept = kept.length
    ? kept.reduce((sum, similarity) => sum + similarity, 0) / kept.length
    : 0;

  // The label is computed from the chunks the floor would actually keep, plus
  // any keyword-only chunk (no score), which is what `estimateConfidence` sees.
  const context = kept.map((similarity) => ({ similarity }));

  return {
    question,
    sims,
    best: sims[0] ?? 0,
    kept: kept.length,
    meanKept,
    label: estimateConfidence(context),
  };
}

function report(label: string, samples: Sample[]): number[] {
  console.log(`=== ${label} ===`);

  for (const sample of samples) {
    console.log(
      `  ${sample.label.padEnd(6)} best ${sample.best.toFixed(3)} · kept ${String(sample.kept).padStart(2)}` +
        ` · meanKept ${sample.meanKept.toFixed(3)}` +
        ` · top ${sample.sims.slice(0, 4).map((x) => x.toFixed(2)).join(",")}` +
        ` · ${sample.question.slice(0, 52)}`
    );
  }

  console.log("");

  return samples.map((sample) => sample.best).sort((a, b) => a - b);
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) {
    return 0;
  }

  const index = Math.min(
    values.length - 1,
    Math.max(0, Math.round((p / 100) * (values.length - 1)))
  );

  return values[index]!;
}

// Sequential: one query at a time on a pool this script closes itself, and the
// embedding call is the expensive part.
const answerable: Sample[] = [];
for (const question of [...CANNED, ...PARAPHRASES]) {
  answerable.push(await measure(question));
}

const absent: Sample[] = [];
for (const question of OFF_TOPIC) {
  absent.push(await measure(question));
}

const relevantBests = report("answerable questions", answerable);
const absentBests = report("off-topic questions (must stay low)", absent);

console.log(`query embedding: ${embeddingIdentity}`);
console.log(`highest off-topic best: ${absentBests.at(-1)!.toFixed(3)}`);
console.log(
  `lowest answerable best:  ${relevantBests[0]!.toFixed(3)}` +
    `  (a band below this would label an answerable question low)`
);

for (const p of [10, 50, 90, 100]) {
  console.log(
    `  p${p.toString().padStart(3)} answerable ${percentile(relevantBests, p).toFixed(3)}` +
      ` · off-topic ${percentile(absentBests, p).toFixed(3)}`
  );
}

const admittedOffTopic = absent.filter((sample) => sample.label !== "low");
const refusedAnswerable = answerable.filter((sample) => sample.label === "low");

console.log("");
console.log(
  `answerable reading low: ${refusedAnswerable.length}/${answerable.length}` +
    ` · off-topic reading above low: ${admittedOffTopic.length}/${absent.length}`
);

if (admittedOffTopic.length > 0) {
  console.log(
    `WARNING: off-topic questions cleared a confidence band — medium is too low for this corpus:`
  );
  for (const sample of admittedOffTopic) {
    console.log(`  ${sample.label} ${sample.best.toFixed(3)} · ${sample.question}`);
  }
}

await pool.end();
