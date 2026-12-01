import { currentPolicy } from "./model-v2.mjs";
import { componentStudies } from "./component-study.mjs";
import { operatorBand } from "./operator-budget.mjs";
import { expressionOperations } from "./simulation-rules.mjs";

export function operatorCalls(expression) {
  const code = expression.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, " ");
  return [...code.matchAll(/\b[a-z_]\w*\s*\(/gi)].length;
}

function quantile(values, fraction) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const index = (sorted.length - 1) * fraction;
  return sorted[Math.floor(index)] * (1 - index % 1) + sorted[Math.ceil(index)] * (index % 1);
}
const median = values => quantile(values, 0.5);

function summarize(cohort) {
  const finished = cohort.filter(({ state, result }) => ["SUBMITTABLE", "REJECTED"].includes(state)
    && Number.isFinite(result?.metrics?.sharpe));
  const qualified = finished.filter(({ state }) => state === "SUBMITTABLE").length;
  const testSharpe = finished.map(({ result }) => result.holdout?.sharpe);
  const testFitness = finished.map(({ result }) => result.holdout?.fitness);
  return {
    simulated: finished.length,
    qualified,
    passRate: finished.length ? qualified / finished.length : null,
    medianOperatorCalls: median(finished.map(({ candidate }) => operatorCalls(candidate.expression))),
    medianTrainFitness: median(finished.map(({ result }) => result.training?.fitness)),
    testSamples: testSharpe.filter(Number.isFinite).length,
    medianTestFitness: median(testFitness),
    medianTestSharpe: median(testSharpe),
    lowerQuartileTestFitness: quantile(testFitness, 0.25),
    lowerQuartileTestSharpe: quantile(testSharpe, 0.25),
  };
}

export function benchmark(universe, history) {
  const scope = history.filter(({ candidate }) => candidate.settings.universe === universe && !candidate.accountDraft);
  const previous = scope.filter(({ candidate }) => !candidate.policy);
  const legacy = summarize(previous.filter(({ candidate }) => candidate.engine !== "v2"));
  const v2 = summarize(previous.filter(({ candidate }) => candidate.engine === "v2"));
  const screened = summarize(scope.filter(({ candidate }) => candidate.policy === currentPolicy));
  const discovery = summarize(scope.filter(({ candidate }) => candidate.discovery));
  const exposureRepair = summarize(scope.filter(({ candidate }) => candidate.exposureRepair));
  const signalRepair = summarize(scope.filter(({ candidate }) => candidate.signalRepair));
  const byCount = Map.groupBy(scope.filter(row => Number.isFinite(row.result?.metrics?.sharpe)), ({ candidate }) => {
    const count = expressionOperations(candidate.expression).count;
    return count <= 64 ? operatorBand(count) : 4;
  });
  return {
    universe,
    legacy,
    v2,
    screened,
    discovery,
    fieldStudies: summarize(scope.filter(({ candidate }) => candidate.fieldStudy)),
    multiscaleFields: summarize(scope.filter(({ candidate }) => candidate.fieldStudy?.version === "multiscale")),
    adaptiveSignals: summarize(scope.filter(({ candidate }) => candidate.adaptive)),
    gradeStudies: summarize(scope.filter(({ candidate }) => candidate.gradeStudy)),
    floorStudies: summarize(scope.filter(({ candidate }) => candidate.floorStudy)),
    byOperatorCount: Object.fromEntries(["0–16", "17–32", "33–48", "49–64", "65+"]
      .map((label, band) => [label, summarize(byCount.get(band) ?? [])])),
    fieldTuning: summarize(scope.filter(({ candidate }) => candidate.fieldTuning)),
    exposureRepair,
    signalRepair,
    componentControls: summarize(scope.filter(({ candidate }) => candidate.componentStudy)),
    studiedBlends: summarize(scope.filter(({ candidate }) => candidate.studyParents)),
    trainComparisons: componentStudies(universe, history, []).comparisons,
    targetPassRate: legacy.passRate > 0 ? 2 * legacy.passRate : null,
    observedPassRateRatio: legacy.passRate > 0 && v2.passRate !== null ? v2.passRate / legacy.passRate : null,
    screenedPassRateRatio: legacy.passRate > 0 && screened.passRate !== null ? screened.passRate / legacy.passRate : null,
  };
}
