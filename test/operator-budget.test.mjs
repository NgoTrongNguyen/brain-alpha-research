import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { settings } from "../lib/hypotheses.mjs";
import { operatorBand, orderByOperatorBudget } from "../lib/operator-budget.mjs";
import { expressionOperations } from "../lib/simulation-rules.mjs";
import { ResearchStore } from "../lib/store.mjs";
import { run } from "../lib/workflow.mjs";

const universe = "TOP3000";
const candidate = count => ({ id: "candidate-" + count, family: "family-" + count,
  expression: "close" + " + close".repeat(count), settings });

test("balanced planning rotates its operator mix from persisted history and deep stays opt-in", () => {
  const proposals = [63, 60, 46, 44, 28, 25, 23, 15, 13, 11].map(count => ({ candidate: candidate(count) }));
  const history = [];
  for (const band of [1, 2, 0, 1, 2]) {
    const [first] = orderByOperatorBudget(proposals, history, universe, "balanced");
    assert.equal(operatorBand(first.candidate.operatorCount), band);
    history.push(first);
  }
  assert.ok(orderByOperatorBudget(proposals, history, universe, "balanced").every(p => p.candidate.operatorCount <= 48));
  assert.ok(orderByOperatorBudget(proposals, history, universe, "compact").every(p => p.candidate.operatorCount <= 24));
  const deep = orderByOperatorBudget(proposals, [], universe, "deep");
  assert.equal(operatorBand(deep[1].candidate.operatorCount), 3);
});

test("resuming in compact mode never sends an oversized READY expression", async () => {
  const store = new ResearchStore(":memory:");
  try {
    const oversized = candidate(60);
    store.enqueue(oversized);
    const sent = [];
    const brain = { async start(c) { sent.push(c); return { location: "pending", retrySeconds: 60 }; } };
    const report = [];
    await run(store, brain, { universe, complexity: "compact", limit: 1, waitSeconds: 3, report: line => report.push(line) });
    assert.equal(sent.length, 1);
    assert.ok(expressionOperations(sent[0].expression).count <= 24);
    assert.equal(store.job(oversized.id).state, "READY");
    assert.ok(report.some(line => /\/24 operator · Gọn/.test(line)));
  } finally { store.close(); }
});

test("automatic plans skip missing bands and resume from the last selected band", () => {
  const proposals = [64, 63, 48, 24, 18, 65].map(count => ({ candidate: candidate(count) }));
  const [compact, deep, compactAgain] = orderByOperatorBudget(proposals.filter(p => p.candidate.id !== "candidate-48"),
    [], universe, "auto");
  assert.deepEqual([compact, deep, compactAgain].map(p => p.candidate.operatorProfile), ["compact", "deep", "compact"]);
  const history = [{ ...compact, state: "REJECTED" }, { ...deep, state: "SIMULATING" },
    { ...compactAgain, state: "READY" }];
  assert.deepEqual(orderByOperatorBudget(proposals, history, universe, "auto").map(p => p.candidate.operatorCount),
    [24, 48, 64, 18, 63]);
});

test("automatic runs persist the group across reopening the database and respect it for queued jobs", async () => {
  const folder = mkdtempSync(join(tmpdir(), "operator-rotation-"));
  const path = join(folder, "research.sqlite");
  const sent = [];
  const logs = [];
  const brain = { async start(c) { sent.push(c); return { location: c.id, retrySeconds: 60 }; } };
  let store = new ResearchStore(path);
  try {
    for (const count of [58, 35, 22]) store.enqueue(candidate(count));
    const options = { universe, complexity: "auto", limit: 1, parallel: 3, waitSeconds: 3, report: line => logs.push(line) };
    await run(store, brain, options);
    store.close();
    store = new ResearchStore(path);
    await run(store, brain, { ...options, limit: 2 });
    assert.deepEqual(sent.map(c => [c.operatorProfile, c.operatorCount, c.operatorTurn]),
      [["compact", 22, 1], ["balanced", 35, 2], ["deep", 58, 3]]);
    assert.equal(store.job(candidate(58).id).candidate.operatorProfile, "deep");
    assert.ok(logs.some(line => /58\/64 operator · Tự động → Sâu/.test(line)));
  } finally {
    store.close();
    unlinkSync(path);
    rmdirSync(folder);
  }
});
