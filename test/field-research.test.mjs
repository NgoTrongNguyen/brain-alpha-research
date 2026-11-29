import assert from "node:assert/strict";
import { test } from "node:test";
import { ResearchStore } from "../lib/store.mjs";
import { fieldCandidates, orderFieldStudies, refreshFields } from "../lib/field-research.mjs";
import { simulationIdentity } from "../lib/hypotheses.mjs";

test("field catalog resumes by topic and universe, filters types, and pauses after the final page", async () => {
  const store = new ResearchStore(":memory:");
  try {
    const calls = [];
    const brain = { async fieldPage(universe, query, offset) {
      calls.push([universe, query, offset]);
      if (query !== "sentiment") return { rows: [], more: false };
      return { rows: [{ id: "sen_" + offset, description: "news sentiment", type: "MATRIX" },
        { id: "vec", description: "sentiment", type: "VECTOR" }], more: offset === 0 };
    } };
    assert.equal((await refreshFields(store, brain, "TOP3000")).more, true);
    await assert.rejects(refreshFields(store, { fieldPage() { throw Error("interrupted"); } }, "TOP3000"));
    assert.equal((await refreshFields(store, brain, "TOP3000")).more, false);
    assert.deepEqual(calls.at(-1), ["TOP3000", "sentiment", 2]);
    assert.deepEqual(store.fieldCatalog("TOP3000").map(f => f.id), ["sen_0", "sen_2"]);
    assert.equal((await refreshFields(store, brain, "TOP3000")).pages, 0);
    assert.deepEqual(store.fieldCatalog("TOP1000"), []);
  } finally { store.close(); }
});

test("different economic inputs create new hypotheses and rejected trials remain deduplicated", () => {
  const screen = { blocked: new Map() };
  const fields = [{ id: "news_sent", domain: "sentiment", polarity: 1 }, { id: "spread", domain: "liquidity", polarity: -1 }];
  const get = (history, catalog) => fieldCandidates("TOP3000", [], history, catalog, screen);
  const candidates = get([], fields);
  assert.equal(candidates.length, 7);
  assert.ok(candidates.every(c => c.fieldStudy.version === "multiscale"));
  const ranked = candidates.map(candidate => ({ candidate, priority: 0 }));
  const order = orderFieldStudies(ranked, [{ candidate: candidates[0] }], "TOP3000");
  assert.equal(order[0].candidate.fieldStudy.primary, "spread");
  assert.equal(order[1].candidate.fieldStudy.primary, "news_sent");
  assert.equal(order.length, candidates.length);
  assert.equal(new Set(candidates.map(c => simulationIdentity(c.expression, c.settings))).size, candidates.length);
  const history = candidates.map(candidate => ({ candidate, state: "REJECTED" }));
  assert.deepEqual(get(history, fields), []);
  const expanded = get(history, [...fields, { id: "eps_surprise", domain: "surprise", polarity: 1 }]);
  assert.ok(expanded.length && expanded.every(c => c.features.fields.includes("eps_surprise")));
});
