import { eligibleScope } from "./account-research.mjs";
import { expressionFeatures, normalizedExpression, settings, simulationIdentity } from "./hypotheses.mjs";

const activeStates = new Set(["READY", "STARTING", "SIMULATING", "CHECKING", "NEEDS_REVIEW"]);
const coverageChecks = new Set(["CONCENTRATED_WEIGHT", "LOW_SUB_UNIVERSE_SHARPE"]);
const knownRatios = new Set(["cashflow_op/cap", "operating_income/assets", "ebitda/enterprise_value"]);

function rawSignal(expression) {
  const code = normalizedExpression(expression);
  const maturity = /^implied_volatility_call_(\d+)-implied_volatility_put_\1$/.exec(code)?.[1];
  if (maturity) return { key: `iv-${maturity}`, raw: `implied_volatility_call_${maturity} - implied_volatility_put_${maturity}`, option: true };
  if (!knownRatios.has(code)) return null;
  return { key: code.replace("/", "-"), raw: code.replace("/", " / "), option: false };
}

function render(signal, control, coverage) {
  const group = control === "liquidity" ? "adv20 * close" : "cap";
  const backfill = signal.option ? 10 : 120;
  const window = signal.option ? 3 : 5;
  const magnitude = signal.option ? "" : " * add(ts_mean(abs(rk_smooth), 63), 0.005, filter=true)";
  const setup = `rk_raw = ${signal.raw};
rk_smooth = ts_mean(ts_backfill(rk_raw, ${backfill}), ${window});
rk_bucket = densify(bucket(rank(${group}), range="0,1,0.1"));
rk_core = group_neutralize(rk_smooth, rk_bucket);`;
  if (!coverage) return `${setup}\nrk_core`;
  return `${setup}
rk_cov = group_rank(-ts_std_dev(returns, 63), industry) - 0.5;
add(rk_core, ${coverage}${magnitude} * rk_cov, filter=true)`;
}

function adjustment(result, original, alphaId, screen, coverageWeight) {
  if (!result?.failed?.length || screen.overlaps.has(alphaId)) return null;
  const { metrics, failed } = result;
  const { control, coverage } = original.signalRepair;
  if (!(metrics?.sharpe >= 1.25 && metrics.fitness >= 0.85)) return null;
  if (result.training && !(result.training.sharpe >= 1.15 && result.training.fitness >= 0.8)) return null;
  if (failed.every(({ name }) => coverageChecks.has(name))) {
    if (failed.some(({ name }) => name === "CONCENTRATED_WEIGHT")) {
      return { control, coverage: coverage ? coverage * 2 : coverageWeight, decay: original.settings.decay, change: "coverage" };
    }
    return control === "liquidity" ? null
      : { control: "liquidity", coverage, decay: original.settings.decay, change: "liquidity" };
  }
  if (failed.length === 1 && failed[0].name === "LOW_FITNESS" && metrics.turnover > 0.125) {
    return { control, coverage, decay: original.settings.decay + 2, change: "decay" };
  }
  return null;
}

function proposal(signal, universe, source, parentId, change) {
  const { control, coverage, decay } = change;
  const family = `signal-repair-${signal.key}`;
  const expression = render(signal, control, coverage);
  return {
    id: `${family}:${universe}:${change.change}`,
    family,
    thesis: "Keep the signed magnitude of a previously strong signal while correcting a verified portfolio construction failure.",
    risk: "Smoothing or assigning a small weight to a coverage signal can dilute the original effect.",
    experiment: change.change === "base"
      ? "Keep the raw score, smooth it briefly and use a small coverage component if weight concentration failed."
      : `Change only ${change.change} in response to BRAIN metrics on the previous simulation.`,
    signalRepair: { sourceAlphaId: source.alphaId, parentAlphaId: parentId, change: change.change, control, coverage },
    expression,
    features: expressionFeatures(expression),
    settings: { ...settings, universe, decay, neutralization: source.settings.neutralization },
  };
}

export function signalRepairs(universe, account, history, screen) {
  const byAlpha = new Map(history.filter(({ alpha_id }) => alpha_id).map((job) => [job.alpha_id, job]));
  const byFamily = Map.groupBy(history.filter(({ candidate }) => candidate.signalRepair && candidate.settings.universe === universe),
    ({ candidate }) => candidate.family);
  const sources = new Map(account.map((alpha) => [alpha.alphaId, alpha]));
  for (const [alphaId, { state, candidate, result }] of byAlpha) {
    if (state !== "REJECTED" || sources.has(alphaId) || !rawSignal(candidate.expression)) continue;
    sources.set(alphaId, { alphaId, status: "UNSUBMITTED", expression: candidate.expression,
      settings: candidate.settings, evaluation: result });
  }
  const scoped = [...sources.values()].filter((alpha) => eligibleScope(alpha, universe));
  const byIdentity = new Map(scoped.map((alpha) => [simulationIdentity(alpha.expression, alpha.settings), alpha]));
  const candidates = scoped.flatMap((source) => {
    const result = byAlpha.get(source.alphaId)?.result ?? source.evaluation;
    const signal = rawSignal(source.expression);
    if (!signal || !(result?.metrics?.sharpe >= 1.5 && result.metrics.fitness >= 1)
      || !result.failed?.length || !result.failed.every(({ name }) => coverageChecks.has(name))
      || screen.overlaps.has(source.alphaId)) return [];
    return [{ source, signal, fitness: result.metrics.fitness, concentrated: result.failed.some(({ name }) => name === "CONCENTRATED_WEIGHT") }];
  }).sort((a, b) => b.fitness - a.fitness);

  const planned = new Set();
  return candidates.flatMap(({ source, signal, concentrated }) => {
    if (planned.has(signal.key)) return [];
    planned.add(signal.key);
    const coverageWeight = signal.option ? 0.015 : 0.05;
    const base = proposal(signal, universe, source, source.alphaId, {
      control: concentrated ? "size" : "liquidity",
      coverage: concentrated ? coverageWeight : 0,
      decay: source.settings.decay,
      change: "base",
    });
    const tried = byFamily.get(base.family) ?? [];
    if (screen.blocked.has(base.family) || tried.some(({ state }) => activeStates.has(state) || state === "SUBMITTABLE")
      || tried.length >= 2 || tried.some(({ candidate }) => candidate.signalRepair.change !== "base")) return [];

    const saved = tried[0];
    const known = byIdentity.get(simulationIdentity(base.expression, base.settings));
    if (!saved && !known) return [base];
    const alphaId = saved?.alpha_id ?? known?.alphaId;
    const result = saved?.result ?? byAlpha.get(alphaId)?.result ?? known?.evaluation;
    const next = adjustment(result, saved?.candidate ?? base, alphaId, screen, coverageWeight);
    return next && alphaId ? [proposal(signal, universe, source, alphaId, next)] : [];
  });
}
