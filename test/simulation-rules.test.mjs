import assert from "node:assert/strict";
import { test } from "node:test";
import { blockedBlendLegs, expressionOperations, simulationRules } from "../lib/simulation-rules.mjs";
import { expressionFeatures, settings } from "../lib/hypotheses.mjs";
import { ResearchStore } from "../lib/store.mjs";
import { run } from "../lib/workflow.mjs";
import { refreshFields } from "../lib/field-research.mjs";
import { BrainError } from "../lib/brain.mjs";

function candidate(id, expression) {
  return { id, family: id, expression, settings, features: expressionFeatures(expression) };
}
const denied = { candidate: candidate("bad", "ts_median(close, 5)"), state: "REJECTED",
  updated_at: 10, result: { message: 'Attempted to use inaccessible or unknown operator "ts_median".' } };

test("preflight counts function calls and infix operations and learns only confirmed capability changes", () => {
  const issue = simulationRules([denied], settings);
  assert.equal(issue("close" + "+close".repeat(64)), null);
  assert.match(issue("close" + "+close".repeat(65)), /65/);
  assert.match(issue("TS_MEDIAN(close, 21)"), /ts_median/);
  assert.equal(issue('rank(returns) /* ts_median(close,3) */'), null);
  assert.equal(expressionOperations('a=-x; if_else(a>=1e-4, x*y, -z); bucket(rank(x),range="0,+1,-0.2")').count, 7);
  const restored = { ...denied, updated_at: 20, alpha_id: "ok", result: { metrics: { sharpe: 0 } } };
  assert.equal(simulationRules([restored, denied], settings)("ts_median(x,5)"), null);
});

test("queued incompatible candidates are skipped on restart and don't consume a remote slot", async () => {
  const store = new ResearchStore(":memory:");
  try {
    store.update(store.enqueue(denied.candidate), "REJECTED", { result: denied.result });
    store.enqueue(candidate("old-ready", "ts_median(volume, 10)"));
    const sent = [];
    const brain = { async start(c) { sent.push(c.id); return { location: "pending", retrySeconds: 60 }; } };
    const result = await run(store, brain, { universe: "TOP3000", limit: 1, waitSeconds: 1 });
    assert.equal(result.started, 1);
    assert.ok(!sent.includes("old-ready"));
    assert.equal(store.job("old-ready").result.preflight, true);
  } finally { store.close(); }
});

test("three measured blend failures with independent partners retire that exact leg; pending blends wait", () => {
  const jobs = ["B","C","D"].map((leg,i) => ({ candidate: candidate("train-blend:A+" + leg, "rank(x)"), updated_at: i+1,
    alpha_id: leg, state: "REJECTED", result: { failed: [{ name: "LOW_FITNESS" }] } }));
  assert.deepEqual([...blockedBlendLegs(jobs, "TOP3000")], ["A"]);
  assert.equal(blockedBlendLegs(jobs.slice(1), "TOP3000").size, 0);
  assert.equal(blockedBlendLegs([...jobs,{ ...jobs[0], state: "SUBMITTABLE", updated_at: 9, result: {failed:[]} }], "TOP3000").size, 0);
  assert.equal(blockedBlendLegs([{ ...jobs[0], state: "SIMULATING" }], "TOP3000").size, 2);
});

test("a catalog pagination 400 advances one topic, while a first-page failure remains visible", async () => {
  const store = new ResearchStore(":memory:");
  try {
    store.saveFieldPage("TOP3000", [], { topic: 0, offsets: {0: 100}, restartAt: 0 });
    const brain = { async fieldPage(u,q,offset) {
      if (offset) throw new BrainError("pagination", 400);
      return { rows: [], more: false };
    } };
    const result = await refreshFields(store,brain,"TOP3000");
    assert.deepEqual(result.skipped, [{topic:"sentiment",offset:100}]);
    assert.equal(result.pages, 6);
    assert.ok(store.fieldCursor("TOP3000").restartAt > Date.now());
    await assert.rejects(refreshFields(store,{ async fieldPage() {throw new BrainError("bad",400);} },"TOP1000"), /bad/);
  } finally { store.close(); }
});
