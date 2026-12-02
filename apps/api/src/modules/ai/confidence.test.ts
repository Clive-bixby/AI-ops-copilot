import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CONFIDENCE_THRESHOLDS, estimateConfidence } from "./rag.service.js";

/**
 * The confidence label, against the similarities production retrieval actually
 * produces.
 *
 * These numbers are the measured ones from `npm run measure:confidence`
 * (src/scripts/measureConfidence.ts)
 * against the production corpus with `gemini-embedding-001`: answerable questions
 * score 0.672–0.833, off-topic questions 0.484–0.609, and the 0.65 floor keeps
 * the second class out of the context entirely. The old bands needed a best of
 * 0.78 **and** an average of 0.75, which no demo answer could reach — that is the
 * regression these cases pin.
 */

const scored = (...similarities: Array<number | null>) =>
  similarities.map((similarity) => ({ similarity }));

function rank(level: "high" | "medium" | "low"): number {
  return level === "high" ? 2 : level === "medium" ? 1 : 0;
}

describe("confidence from the best similarity", () => {
  it("labels the seven-source demo answer high, not low", () => {
    // The exact shape of the deployed answer that read "low" with 7 citations:
    // best 0.833, eight chunks cleared the floor.
    const answer = scored(0.833, 0.73, 0.7222, 0.7025, 0.6796, 0.6763, 0.6706, 0.67);

    assert.equal(estimateConfidence(answer), "high");
  });

  it("labels every measured answerable question at least medium", () => {
    // best similarity · chunks that cleared the floor, from the measurement.
    const measured: Array<[number, number]> = [
      [0.690, 3],
      [0.771, 1],
      [0.833, 8],
      [0.713, 6],
      [0.727, 4],
      [0.732, 8],
      [0.724, 1],
      [0.767, 8],
      [0.736, 6],
      [0.733, 4],
      [0.756, 8],
      [0.741, 3],
    ];

    for (const [best, count] of measured) {
      const label = estimateConfidence(
        scored(best, ...Array.from({ length: count - 1 }, () => best - 0.02))
      );

      assert.notEqual(label, "low", `best ${best} with ${count} chunks read low`);
    }
  });

  it("keeps the two thinnest measured answers low", () => {
    // Single-chunk, barely-related hits: honest to call them weak.
    assert.equal(estimateConfidence(scored(0.672, 0.672)), "low");
    assert.equal(estimateConfidence(scored(0.674, 0.664)), "low");
  });

  it("keeps a single strong chunk at medium: high means corroborated", () => {
    // 0.771 was the best on the corpus's thinnest answerable question.
    assert.equal(estimateConfidence(scored(0.9)), "medium");
    assert.equal(estimateConfidence(scored(0.83)), "medium");
  });

  it("never lowers the badge when more evidence is added", () => {
    // The defect this replaces: the average fell with each extra citation, so
    // seven good sources scored worse than one. Adding chunks must be monotone.
    const chunks: Array<number | null> = [0.833];
    let previous = estimateConfidence(scored(...chunks));

    assert.equal(previous, "medium");

    for (const extra of [0.73, 0.7222, 0.7025, 0.6796, 0.6763, 0.6706, 0.65, 0.65]) {
      chunks.push(extra);
      const next = estimateConfidence(scored(...chunks));

      assert.ok(
        rank(next) >= rank(previous),
        `adding ${extra} lowered ${previous} to ${next}`
      );
      previous = next;
    }

    // One strong hit plus a corroborating second is high, and stays high.
    assert.equal(previous, "high");
  });

  it("keeps every measured off-topic score low", () => {
    // Highest off-topic best was 0.609 (Kubernetes), the median 0.499.
    for (const best of [0.484, 0.495, 0.499, 0.527, 0.609]) {
      assert.equal(estimateConfidence(scored(best, best)), "low", `best ${best}`);
    }
  });

  it("steps through the bands at their edges", () => {
    const { high, medium } = CONFIDENCE_THRESHOLDS;

    assert.equal(estimateConfidence(scored(medium - 0.001, medium - 0.001)), "low");
    assert.equal(estimateConfidence(scored(medium, medium)), "medium");
    assert.equal(estimateConfidence(scored(high - 0.001, high - 0.001)), "medium");
    assert.equal(estimateConfidence(scored(high, high)), "high");
  });

  it("treats keyword-only evidence as low and a mix by its vector score", () => {
    assert.equal(estimateConfidence(scored(null, null)), "low");
    assert.equal(estimateConfidence(scored(null, 0.72)), "medium");
    // One vector hit plus a keyword rescue is not corroboration.
    assert.equal(estimateConfidence(scored(0.83, null)), "medium");
  });

  it("has no answer for no chunks", () => {
    assert.equal(estimateConfidence([]), "low");
  });
});
