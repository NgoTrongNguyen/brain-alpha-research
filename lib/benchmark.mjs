import { currentPolicy } from "./model-v2.mjs";
import { componentStudies } from "./component-study.mjs";

export function operatorCalls(expression) {
  const code = expression.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, " ");
  return [...code.matchAll(/\b[a-z_]\w*\s*\(/gi)].length;
}

function median(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.ceil((sorted.length - 1) / 2)]) / 2;
}

function summarize(cohort) {
  const finished = cohort.filter(({ state, result }) => ["SUBMITTABLE", "REJECTED"].includes(state)
    && Number.isFinite(result?.metrics?.sharpe));
  const qualified = finished.filter(({ state }) => state === "SUBMITTABLE").length;
  return {
    simulated: finished.length,
    qualified,
    passRate: finished.length ? qualified / finished.length : null,
    medianOperatorCalls: median(finished.map(({ candidate }) => operatorCalls(candidate.expression))),
    medianTrainFitness: median(finished.map(({ result }) => result.training?.fitness)),
    medianTestFitness: median(finished.map(({ result }) => result.holdout?.fitness)),
    medianTestSharpe: median(finished.map(({ result }) => result.holdout?.sharpe)),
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
