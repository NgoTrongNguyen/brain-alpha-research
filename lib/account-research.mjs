import { expressionFeatures, normalizedExpression, settings } from "./hypotheses.mjs";

export function eligibleScope(alpha, universe) {
  const { settings: config, expression } = alpha;
  return !alpha.submitted && alpha.status === "UNSUBMITTED" && expression?.trim()
    && config?.region === "USA" && config.delay === 1 && config.universe === universe
    && config.instrumentType === settings.instrumentType && config.language === settings.language;
}

export function nextAccountDraft(universe, account, history) {
  const known = new Set(history.map(({ alpha_id: id }) => id));
  const draft = account.filter((alpha) => {
    if (known.has(alpha.alphaId) || !eligibleScope(alpha, universe)) return false;
    const result = alpha.evaluation;
    return result?.state === "SUBMITTABLE" || (result?.state === "CHECKING"
      && result.pending.length === 1 && result.pending[0] === "SELF_CORRELATION");
  }).sort((a, b) => b.evaluation.metrics.fitness - a.evaluation.metrics.fitness
    || b.evaluation.metrics.sharpe - a.evaluation.metrics.sharpe)[0];
  if (!draft) return null;
  return {
    id: `account-draft:${draft.alphaId}`,
    family: "account-draft",
    accountDraft: draft.alphaId,
    expression: draft.expression,
    features: expressionFeatures(draft.expression),
    settings: draft.settings,
  };
}

const coverageChoices = [
  {
    id: "defensive",
    anchor: "group_rank(-ts_std_dev(returns, 63), industry) - 0.5",
    explanation: "Retain the raw 120-day call–put spread and allocate part of the portfolio to a broad defensive score.",
  },
  {
    id: "profitability",
    anchor: "group_rank(ts_backfill(ebitda / cap, 120), industry) - 0.5",
    explanation: "Retain the raw 120-day call–put spread and test a broad profitability score for weight coverage.",
  },
];
const optionSpread = "implied_volatility_call_120 - implied_volatility_put_120";

export function accountRepairs(universe, account, history) {
  const draft = account.filter((alpha) => {
    if (!eligibleScope(alpha, universe)) return false;
    const { metrics, failed } = alpha.evaluation ?? {};
    if (!(metrics?.sharpe >= 1.5 && metrics.fitness >= 1)
      || !failed?.some(({ name }) => name === "CONCENTRATED_WEIGHT")
      || failed.some(({ name }) => !["CONCENTRATED_WEIGHT", "LOW_SUB_UNIVERSE_SHARPE"].includes(name))) return false;
    return normalizedExpression(alpha.expression) === normalizedExpression(optionSpread);
  }).sort((a, b) => b.evaluation.metrics.fitness - a.evaluation.metrics.fitness)[0];
  if (!draft) return [];

  const family = "raw-iv-coverage";
  const used = history.filter(({ candidate }) => candidate.family === family && candidate.settings.universe === universe);
  if (used.some(({ state }) => state !== "REJECTED")) return [];
  const next = coverageChoices.find(({ id }) => !used.some(({ candidate }) => candidate.accountRepair?.variant === id));
  if (!next) return [];

  const expression = `rq_iv = ${optionSpread};
rq_rank = group_rank(rq_iv, industry) - 0.5;
rq_option = if_else(is_nan(rq_iv), 0, rq_rank);
rq_broad = ${next.anchor};
add(0.75 * rq_option, 0.25 * rq_broad, filter=true)`;
  return [{
    id: `raw-iv-coverage:${universe}:${next.id}`,
    family,
    thesis: "The raw directional option spread had strong BRAIN metrics but concentrated positions. A broad secondary leg can improve coverage.",
    risk: "Adding broad coverage can dilute the option signal or add a common exposure.",
    experiment: next.explanation,
    accountRepair: { alphaId: draft.alphaId, variant: next.id },
    expression,
    features: expressionFeatures(expression),
    settings: { ...settings, universe, decay: draft.settings.decay, neutralization: "INDUSTRY" },
  }];
}
