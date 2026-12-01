import { test } from "node:test";
import assert from "node:assert/strict";
import { floorCandidates, floorPolicy, prioritizeFloor } from "../lib/floor-research.mjs";
import { settings } from "../lib/hypotheses.mjs";
import { plan } from "../lib/workflow.mjs";
import { ResearchStore } from "../lib/store.mjs";

const universe = "TOP3000";
const config = { ...settings, decay: 4, neutralization: "INDUSTRY" };
const pnl = shifts => Array.from({ length: 300 }, (_, index) => {
  const date = delta => new Date(Date.UTC(2020, 0, index + delta)).toISOString().slice(0, 10);
  return [date(2), date(1), shifts[Math.floor(index / 100)] + Math.cos(index * 0.83)];
});
function measured(id, candidate, shifts, training = {}) {
  return { alpha_id: id, candidate, state: "REJECTED", result: {
    training: { sharpe: 1.8, fitness: 1.1, turnover: 0.26, ...training },
    trainDaily: pnl(shifts), version: 1, failed: [{ name: "LOW_FITNESS" }],
  } };
}
const source = { id: "baseline", family: "stable-dividends", expression: "a = rank(volume); a - 0.5 // old note", settings: config };
const first = measured("BASE", source, [0.11, 0.11, 0.11]);
const issue = () => null;

test("quality search prioritizes stable Train parents and compares against every submitted signal", () => {
  const [proposal] = floorCandidates(universe, [first], [], issue);
  assert.equal(proposal.floorStudy.stage, 1);
  assert.equal(proposal.floorStudy.trainDays, 300);
  assert.match(proposal.expression, /ts_decay_linear\(\(a - 0\.5\), 3\)/);
  assert.ok(!proposal.expression.includes("//"));
  const peers = [{ submitted: true, alphaId: "REF", settings: config, daily: first.result.trainDaily }];
  assert.deepEqual(floorCandidates(universe, [first], peers, issue), []);
  assert.deepEqual(floorCandidates(universe, [first], [{ ...peers[0], daily: [] }], issue), []);
  assert.deepEqual(floorCandidates(universe, [measured("BASE", source, [0.15, 0.15, -0.04])], [], issue), []);
  assert.deepEqual(floorCandidates(universe, [first], [], () => "invalid"), []);
  const flatteringTest = { ...first, result: { ...first.result, holdout: { sharpe: 7, fitness: 5 } } };
  assert.deepEqual(floorCandidates(universe, [flatteringTest], [], issue), [proposal]);
});

test("the second change requires a confirmed paired Train improvement and has a fixed cap", () => {
  const [stageOne] = floorCandidates(universe, [first], [], issue);
  const trial = measured("VARIANT", stageOne, [0.17, 0.17, 0.16], { fitness: 1.22, sharpe: 1.83 });
  const [stageTwo] = floorCandidates(universe, [first, trial], [], issue);
  assert.equal(stageTwo.floorStudy.parentId, "VARIANT");
  assert.equal(stageTwo.floorStudy.stage, 2);
  assert.equal(stageTwo.settings.neutralization, "SUBINDUSTRY");
  assert.equal(stageTwo.expression, stageOne.expression);
  const weak = measured("VARIANT", stageOne, [0.11, 0.11, 0.11], { fitness: 1.25 });
  assert.deepEqual(floorCandidates(universe, [first, weak], [], issue), []);
  assert.deepEqual(floorCandidates(universe, [first, trial, measured("DONE", stageTwo, [0.2, 0.2, 0.2])], [], issue), []);
});

test("default planning prioritizes the quality study while preserving an exploration slot after three trials", () => {
  const store = new ResearchStore(":memory:");
  try {
    store.update(store.enqueue(source), "REJECTED", { alphaId: first.alpha_id, result: first.result });
    const [proposal] = plan(store, universe);
    assert.equal(proposal.candidate.floorPolicy, floorPolicy);
    assert.equal(proposal.candidate.floorStudy.parentId, "BASE");
    const repeated = Array.from({ length: 3 }, (_, updated_at) => ({ candidate: proposal.candidate, updated_at }));
    const probe = { candidate: { fieldStudy: { domain: "credit" } } };
    assert.deepEqual(prioritizeFloor([proposal, probe], repeated, universe), [probe, proposal]);
  } finally { store.close(); }
});
