import { expressionFeatures, settings } from "./hypotheses.mjs";

const signals = [
  {
    id: "cash-conversion", domain: "fundamental", decay: 7,
    idea: "Operating cash flow relative to earnings measures how much reported income is backed by cash.",
    expression: "ts_mean(ts_backfill((cashflow_op - income) / assets, 120), 21)",
  },
  {
    id: "capital-productivity", domain: "fundamental", decay: 7,
    idea: "Persistent operating profitability after scaling by assets measures the productivity of deployed capital.",
    expression: "ts_mean(ts_backfill(operating_income / assets, 120), 63)",
  },
  {
    id: "seasonal-sales", domain: "fundamental", decay: 6,
    idea: "Compare year-over-year asset turnover to the company's own recent range.",
    expression: "ts_rank(ts_delta(ts_mean(ts_backfill(sales / assets, 120), 21), 252), 126)",
  },
  {
    id: "balance-sheet-safety", domain: "fundamental", decay: 7,
    idea: "Lower obligations relative to assets indicate more room to absorb operating shocks.",
    expression: "-ts_mean(ts_backfill(liabilities / assets, 120), 42)",
    requires: ["liabilities"],
  },
  {
    id: "volume-participation", domain: "flow", decay: 8,
    idea: "Persistent participation on up versus down days can reveal accumulation and distribution.",
    expression: "ts_mean(if_else(returns > 0, 1, -1) * rank(volume / adv20), 21)",
  },
  {
    id: "overnight-risk", domain: "risk", decay: 8,
    idea: "Lower overnight gap volatility distinguishes stocks with less exposure to price jumps outside trading hours.",
    expression: "-ts_std_dev(open / ts_delay(close, 1) - 1, 63)",
  },
  {
    id: "range-persistence", domain: "risk", decay: 8,
    idea: "Prefer persistently quiet daily ranges rather than a single low-volatility print.",
    expression: "-ts_mean(ts_rank((high - low) / close, 63), 21)",
  },
  {
    id: "short-option-demand", domain: "options", decay: 7,
    idea: "Recent call–put IV differences capture directional option demand.",
    expression: "ts_mean(ts_backfill(implied_volatility_call_30 - implied_volatility_put_30, 7), 7)",
    sparse: true,
  },
  {
    id: "long-option-demand-change", domain: "options", decay: 8,
    idea: "A persistent change in longer-expiry demand measures a repricing relative to the stock's own option history.",
    expression: "ts_mean(ts_delta(ts_backfill(implied_volatility_call_120 - implied_volatility_put_120, 7), 21), 8)",
    sparse: true,
  },
  {
    id: "attention-confirmed-flow", domain: "attention", decay: 8,
    idea: "Recent attention may confirm persistent direction when it coincides with signed stock returns.",
    expression: "ts_mean(returns * (0.5 + rank(ts_backfill(scl12_buzz, 5))), 21)",
    requires: ["scl12_buzz"],
  },
];

const controls = [
  { id: "industry", kind: "baseline", excluded: [] },
  {
    id: "size", kind: "exposure", excluded: [],
    grouping: 'densify(bucket(rank(cap), range="0,1,0.2"))',
  },
  {
    id: "liquidity", kind: "exposure", excluded: ["flow"],
    grouping: 'densify(bucket(rank(close * adv20), range="0,1,0.2"))',
  },
  {
    id: "activity", kind: "weight", excluded: ["flow", "attention"],
    expression: "rank(ts_mean(volume / adv20, 21))",
  },
  {
    id: "defensive", kind: "coverage", excluded: ["risk"],
    expression: "-ts_std_dev(returns, 63)",
  },
  {
    id: "profitability", kind: "coverage", excluded: ["fundamental"],
    expression: "ts_backfill(ebitda / cap, 120)",
  },
];

function compose(signal, control) {
  const setup = `rq_base = ${signal.expression};
rq_primary = group_rank(rq_base, industry) - 0.5;`;
  if (control.kind === "baseline") return `${setup}\nrq_primary`;
  if (control.kind === "exposure") return `${setup}\ngroup_neutralize(rq_primary, ${control.grouping})`;
  if (control.kind === "weight") return `${setup}\nrq_primary * (0.75 + 0.50 * ${control.expression})`;
  return `${setup}
rq_covered = if_else(is_nan(rq_base), 0, rq_primary);
rq_secondary = group_rank(${control.expression}, industry) - 0.5;
add(0.75 * rq_covered, 0.25 * rq_secondary, filter=true)`;
}

export function confirmationSetting(job) {
  if (job?.state !== "REJECTED") return null;
  const { result } = job;
  const train = result?.training;
  if (!job.alpha_id || !(train?.sharpe >= 1.2 && train.fitness >= 0.8)) return null;
  const names = result.failed?.map(({ name }) => name) ?? [];
  if (names.length !== 1) return null;
  if (names[0] === "LOW_FITNESS" && train.turnover > 0.125) return "decay";
  if (names[0] === "LOW_SUB_UNIVERSE_SHARPE") return "neutralization";
  return null;
}

export function discoveryCandidates(universe, history, account, screen) {
  const catalog = new Set(account.filter(({ expression, evaluation, settings: config }) =>
    expression && config?.region === "USA" && config.delay === 1 && Number.isFinite(evaluation?.metrics?.sharpe))
    .flatMap(({ expression }) => expressionFeatures(expression).fields));
  const local = history.filter(({ candidate }) => candidate.discovery && candidate.settings.universe === universe);
  const byFamily = Map.groupBy(local, ({ candidate }) => candidate.family);
  const byDomain = Map.groupBy(local, ({ candidate }) => candidate.discovery.domain);

  return signals.flatMap((signal) => {
    const family = `discovery-${signal.id}`;
    const trials = byFamily.get(family) ?? [];
    if (screen.blocked.has(family) || signal.requires?.some((field) => !catalog.has(field))
      || trials.some(({ state }) => state !== "REJECTED")) return [];
    const compatible = controls.filter((control) =>
      !control.excluded.includes(signal.domain) && (!signal.sparse || control.kind === "coverage"));
    const tested = Map.groupBy(trials, ({ candidate }) => candidate.discovery.control);
    const proposals = [];
    for (const control of compatible) {
      const previous = tested.get(control.id) ?? [];
      const parent = previous.find(({ candidate }) => candidate.discovery.stage === "probe");
      const adjustment = previous.length === 1 && !screen.overlaps.has(parent?.alpha_id)
        ? confirmationSetting(parent) : null;
      if (previous.length && !adjustment) continue;
      const stage = adjustment ? "confirmation" : "probe";
      const expression = compose(signal, control);
      proposals.push({
        id: [family, universe, control.id, stage].join(":"),
        family,
        thesis: signal.idea,
        risk: "The control can lower exposure or dilute the primary signal. Evaluate the combined expression as a new experiment.",
        experiment: adjustment
          ? `Change only ${adjustment} after a promising Train result and a single failed BRAIN gate.`
          : `Test the primary signal with the ${control.id} control before looking at the Test result.`,
        discovery: {
          domain: signal.domain,
          control: control.id,
          stage,
          parentAlphaId: adjustment ? parent.alpha_id : null,
          domainTrials: byDomain.get(signal.domain)?.length ?? 0,
        },
        expression,
        features: expressionFeatures(expression),
        settings: { ...settings, universe,
          decay: adjustment === "decay" ? signal.decay + 3 : signal.decay,
          neutralization: adjustment === "neutralization" ? "SUBINDUSTRY" : "INDUSTRY",
        },
      });
    }
    return proposals;
  });
}
