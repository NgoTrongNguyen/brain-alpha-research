import assert from "node:assert/strict";
import { test } from "node:test";
import { compareTrain, componentStudies } from "../lib/component-study.mjs";
import { adaptiveCandidates } from "../lib/adaptive-signal.mjs";
import { settings } from "../lib/hypotheses.mjs";

const config = { ...settings, decay: 4, neutralization: "INDUSTRY" };
const series = (shift, count = 252) => Array.from({ length: count }, (_, i) => {
  const day = offset => new Date(Date.UTC(2020, 0, i + offset)).toISOString().slice(0, 10);
  return [day(2), day(1), Math.sin(i) + shift];
});
function observed(id, candidate, daily) {
  return { id, alpha_id: id, candidate, state: "REJECTED", result: {
    trainDaily: daily, training: { fitness: 0.95, sharpe: 1.5 }, failed: [{ name: "LOW_FITNESS" }],
  } };
}

test("adaptive stages need diverse, stable Train evidence and preserve the frozen settings", () => {
  const base = observed("P", { componentStudy: {}, family: "option", settings: config,
    expression: "q = rank(volume); q - 0.5" }, series(0.1));
  const run = (jobs, peers = []) => adaptiveCandidates("TOP3000", jobs, peers);
  const [first] = run([base]);
  assert.equal(first.adaptive.parentId, "P");
  assert.equal(first.adaptive.trainDays, 252);
  assert.equal(first.adaptive.highestAbsCorrelation, null);
  assert.deepEqual(first.settings, config);
  assert.match(first.expression, /ax_source = q - 0.5/);
  assert.deepEqual(run([{ ...base, result: { ...base.result, holdout: { fitness: -20, sharpe: -10 } } }]), [first]);
  const peer = { submitted: true, settings: config, alphaId: "OTHER", daily: series(0.3) };
  assert.deepEqual(run([base], [peer]), []);
  assert.deepEqual(run([base], [{ ...peer, daily: [] }]), []);
  assert.deepEqual(run([observed("P", base.candidate, series(0.1, 120))]), []);
  assert.deepEqual(run([observed("P", base.candidate, series(-0.1))]), []);
  const better = observed("A", first, series(0.25));
  const [second] = run([base, better]);
  assert.equal(second.adaptive.stage, "liquidity-neutral");
  assert.match(second.expression, /group_neutralize\(ax_estimate/);
  assert.deepEqual(run([base, better, observed("B", second, series(0.4))]), []);
  assert.deepEqual(run([base, observed("A", first, series(0.01))]), []);
  assert.deepEqual(run([base, { ...better, state: "SIMULATING" }]), []);
});

test("paired controls preserve settings, retained weights and downstream transforms", () => {
  const parent = observed("P", { family: "flow", settings: config, expression:
    "a = rank(volume); b = rank(returns); q = add(0.8 * a, 0.2 * b, filter=true); group_neutralize(q, industry)" }, series(0.1));
  const run = (jobs, peers = []) => componentStudies("TOP3000", [parent, ...jobs], peers);
  const [a, b] = run([]).proposals;
  assert.deepEqual(a.settings, config);
  assert.match(a.expression, /q = \(0\.8 \* a\)/);
  assert.ok(!a.expression.includes("returns") && a.expression.endsWith("group_neutralize(q, industry)"));
  const left = observed("A", a, series(0.3)), right = observed("B", b, series(-0.1));
  const measured = run([left, right]);
  assert.equal(measured.proposals.length, 0);
  assert.equal(measured.comparisons[0].comparison.folds.length, 3);
  assert.equal(measured.selected[0].trial.alpha_id, "A");
  assert.equal(run([left, right], [{ submitted: true, settings: config, alphaId: "REF", daily: series(0.3) }]).selected.length, 0);
  assert.equal(run([{ ...left, candidate: { ...a, settings: { ...config, decay: 10 } } }]).comparisons.length, 0);
  assert.equal(compareTrain(parent, observed("short", a, series(0.3, 100))), null);
});
