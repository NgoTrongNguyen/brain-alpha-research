import assert from "node:assert/strict";
import { test } from "node:test";
import { fieldMethods, objectives, profilesByGate } from "../lib/field-methods.mjs";
import { adjustParameter, fieldParameters, fieldTuningCandidates, tunableFields, tuneField } from "../lib/field-tuning.mjs";
import { settings } from "../lib/hypotheses.mjs";
import { plan } from "../lib/workflow.mjs";
import { ResearchStore } from "../lib/store.mjs";
import { expressionOperations } from "../lib/simulation-rules.mjs";

test("automated field edits share identical calculations without hoisting a local input", () => {
  const source = "rank(volume) + ts_mean(volume, 5) + rank(volume / close)";
  const sites = tunableFields(source).get("volume");
  const expanded = tuneField(source, sites, fieldMethods[0], 10);
  const compact = tuneField(source, sites, fieldMethods[0], 10, true);
  assert.match(compact, /^ft_cached_1 = \(ts_mean\(volume, 10\)\);/);
  assert.equal((compact.match(/ts_mean\(volume, 10\)/g) ?? []).length, 1);
  assert.equal(expressionOperations(expanded).count - expressionOperations(compact).count, 2);
  const withLocal = "x = rank(close); // keep local assignment\nrank(volume) + volume";
  const withSites = tunableFields(withLocal).get("volume");
  const rule = { formula: "ts_mean(X, W)", rule: "Y * x" };
  assert.doesNotMatch(tuneField(withLocal, withSites, rule, 10, true), /ft_cached_/);
});

test("500 distinct field formulas render for an unfamiliar numeric field and cover both turnover directions", () => {
  const source = "rank(new_metric_42)";
  const sites = tunableFields(source).get("new_metric_42");
  assert.equal(fieldMethods.length, 500);
  assert.equal(new Set(fieldMethods.map(m => m.id)).size, 500);
  const rendered = fieldMethods.map(m => tuneField(source, sites, m, 10));
  assert.equal(new Set(rendered).size, 500);
  assert.ok(rendered.every(x => !/\b[XYWL]\b/.test(x) && x.startsWith("rank(")));
  assert.deepEqual(new Set(fieldMethods.flatMap(m => m.gates)), new Set(Object.keys(objectives)));
  for (const [gate, profiles] of profilesByGate) {
    assert.equal(profiles.length, 500, gate);
    assert.ok(profiles.every(p => p.method.gates.includes(gate)));
    assert.equal(new Set(profiles.map(p => tuneField(source, sites, p.method, p.window))).size, 500, gate);
  }
  assert.ok(fieldMethods.every(m => !(m.gates.includes("LOW_TURNOVER") && m.gates.includes("HIGH_TURNOVER"))));
});

test("numeric fields and vector reductions can change without rewriting group aliases, options, comments or similar names", () => {
  const source = 'g = class_code; s = a + a_2; /* a */ group_rank(s, g) + a + vec_avg(readings) + rank(cap) // "a"';
  const fields = tunableFields(source);
  assert.deepEqual([...fields.keys()].sort(), ["a", "a_2", "cap", "readings"]);
  assert.equal(tuneField(source, fields.get("a"), fieldMethods[0], 5),
    source.replace("s = a +", "s = (ts_mean(a, 5)) +").replace("+ a + vec", "+ (ts_mean(a, 5)) + vec"));
  assert.match(tuneField(source, fields.get("readings"), fieldMethods[0], 5), /ts_mean\(vec_avg\(readings\), 5\)/);
  const more = tunableFields('group_neutralize(rank(new_data), densify(custom_group)) + rank(tiny * 1e-3)');
  assert.deepEqual([...more.keys()].sort(), ["new_data", "tiny"]);
});

test("direct field edits find literal multipliers and correctly indexed windows through aliases", () => {
  const source = "s = custom; t = ts_mean(s, 12); .75 * t + ts_corr(s, price, 20)";
  const parameters = fieldParameters(source);
  const inputs = parameters.get("custom");
  assert.deepEqual(inputs.map(p => [p.kind, p.value]), [["window", 12], ["weight", 0.75], ["window", 20]]);
  assert.deepEqual(parameters.get("price").map(p => p.value), [20]);
  assert.equal(adjustParameter(source, inputs[0], "up").expression, source.replace("12", "18"));
  assert.equal(adjustParameter(source, inputs[1], "down").expression, source.replace(".75", "0.6"));
});

const config = { ...settings, decay: 3, neutralization: "INDUSTRY" };
const screen = { blocked: new Map(), overlaps: new Set() };
function parent(gate) {
  return { alpha_id: "BASE", state: "REJECTED", candidate: { id: "base", family: "test", expression: "ts_mean(surprise42, 12)", settings: config },
    result: { failed: [{ name: gate }], training: { sharpe: 1.2, fitness: 0.8 }, holdout: { sharpe: 0.1 } } };
}

test("planner uses the observed gate, learns from trials, respects history and keeps holdout out of selection", () => {
  const run = jobs => fieldTuningCandidates("TOP3000", jobs, [], screen);
  for (const [gate, [, direction]] of Object.entries(objectives)) {
    const base = parent(gate);
    const [a] = run([base]);
    assert.deepEqual(a.settings, config);
    assert.equal(a.fieldTuning.direction, direction);
    assert.equal(a.fieldTuning.gate, gate);
    if (gate === "HIGH_TURNOVER") assert.equal(a.expression, "ts_mean(surprise42, 18)");
    if (gate === "LOW_TURNOVER") assert.equal(a.expression, "ts_mean(surprise42, 8)");
    base.result.holdout.sharpe = 17;
    assert.deepEqual(run([base]), [a]);
    assert.deepEqual(run([base, { candidate: a, state: "SIMULATING" }]), []);
    const history = [base];
    for (let i = 0; i < 3; i++) {
      const [next] = run(history);
      assert.ok(next && !history.some(j => j.candidate.expression === next.expression));
      history.push({ state: "REJECTED", candidate: next, result: { checks: [{ name: gate, result: "FAIL" }] } });
    }
    assert.deepEqual(run(history), []);
  }
});

test("default V2 can tune a synced account draft using a field outside the discovery catalog", () => {
  const store = new ResearchStore(":memory:");
  try {
    const base = parent("LOW_FITNESS");
    store.rememberAccountAlpha({ alphaId: "DRAFT", expression: base.candidate.expression, settings: config, submitted: false,
      evaluation: { ...base.result, state: "REJECTED" } });
    const get = engine => plan(store, "TOP3000", engine).filter(x => x.candidate.fieldTuning);
    assert.equal(get("v2")[0].candidate.fieldTuning.field, "surprise42");
    assert.deepEqual(get("legacy"), []);
  } finally { store.close(); }
});

test("past official resolution favors the corresponding method on an independent parent", () => {
  const base = parent("LOW_FITNESS");
  const [initial] = fieldTuningCandidates("TOP3000", [base], [], screen);
  const preferred = initial.fieldTuning.methodId === "mean.all" ? "linear-decay.all" : "mean.all";
  const previous = { state: "REJECTED", candidate: { ...initial, id: "previous", expression: "rank(volume)",
    fieldTuning: { ...initial.fieldTuning, parentId: "OTHER", methodId: preferred } },
    result: { checks: [{ name: "LOW_FITNESS", result: "PASS" }] } };
  const [next] = fieldTuningCandidates("TOP3000", [base, previous], [], screen);
  assert.equal(next.fieldTuning.methodId, preferred);
});

test("a local overlap does not replace an actual failed sub-universe gate; an incompatible first choice is replaced", () => {
  const base = parent("LOW_SUB_UNIVERSE_SHARPE");
  const view = { ...screen, overlaps: new Set(["BASE"]) };
  const [first] = fieldTuningCandidates("TOP3000", [base], [], view);
  assert.equal(first.fieldTuning.gate, "LOW_SUB_UNIVERSE_SHARPE");
  const [next] = fieldTuningCandidates("TOP3000", [base], [], view, expr => expr === first.expression ? "too long" : null);
  assert.ok(next && next.expression !== first.expression);
});
