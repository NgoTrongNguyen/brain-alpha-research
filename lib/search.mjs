import { expressionFeatures, settings, simulationIdentity } from "./hypotheses.mjs";

const routines = [
  {
    id: "session-dislocation",
    thesis: "Daytime pressure can reverse when the overnight session has been quiet. Large overnight moves can instead reflect information.",
    risk: "Corporate actions and news released outside trading hours can distort open-to-close comparisons.",
    source: "https://doi.org/10.1142/S2010139219500022",
    axes: {
      reaction: [3, 2, 5, 8], context: [40, 25, 60], decay: [5, 3, 8, 11],
      gate: ["overnight", "overnight-and-volume"], neutralization: ["INDUSTRY", "SUBINDUSTRY"],
    },
    render: ({ reaction, context, gate }) => {
      const volumeGate = gate === "overnight-and-volume"
        ? `* (1.15 - rank(abs(ts_zscore(volume / adv20, ${context}))))` : "";
      return `
rq_day = (close - open) / open;
rq_night = open / ts_delay(close, 1) - 1;
rq_pressure = group_rank(-ts_mean(rq_day, ${reaction}), industry) - 0.5;
rq_gap_regime = rank(ts_mean(abs(rq_night), ${context}));
rq_pressure * (1.25 - rq_gap_regime) ${volumeGate}`;
    },
  },
  {
    id: "range-closing-pressure",
    thesis: "A close near an extreme of the daily range can indicate temporary pressure. Range scaling distinguishes displacement from the stock's typical volatility.",
    risk: "Small observed ranges can be uninformative. Earnings weeks may be directional rather than mean-reverting.",
    source: "https://www.nber.org/papers/w30917",
    axes: {
      reaction: [5, 3, 8, 12], context: [45, 22, 63], decay: [5, 3, 8, 11],
      gate: ["range", "volume-confirmation"], neutralization: ["INDUSTRY", "SUBINDUSTRY"],
    },
    render: ({ reaction, context, gate }) => {
      const volumeGate = gate === "volume-confirmation"
        ? `* (0.5 + rank(ts_mean(volume / adv20, ${reaction})))` : "";
      return `
rq_placement = (high + low - 2 * close) / (high - low + 0.001 * close);
rq_range_regime = rank(ts_mean((high - low) / close, ${context}));
rq_range_score = group_rank(ts_mean(rq_placement, ${reaction}), industry) - 0.5;
rq_range_score * (1.25 - rq_range_regime) ${volumeGate}`;
    },
  },
  {
    id: "asymmetric-liquidity",
    thesis: "A stock can react more to negative than positive trading pressure. A reversal score may be stronger in the presence of an imbalance in price impact.",
    risk: "Volume relative to its historical average is a rough proxy for traded liquidity. Informed selling may persist.",
    source: "https://www.nber.org/papers/w30917",
    axes: {
      reaction: [4, 2, 6, 10], context: [42, 25, 63, 84], decay: [6, 4, 9, 12],
      gate: ["signed-impact", "absolute-impact"], neutralization: ["INDUSTRY", "SUBINDUSTRY"],
    },
    render: ({ reaction, context, gate }) => {
      const impact = gate === "signed-impact" ? "-returns" : "abs(returns)";
      return `
rq_impact = ${impact} / (0.05 + volume / adv20);
rq_pressure = group_rank(-ts_mean(returns, ${reaction}), industry) - 0.5;
rq_impact_rank = group_rank(ts_mean(rq_impact, ${context}), industry);
rq_pressure * (0.5 + rq_impact_rank)`;
    },
  },
  {
    id: "financing-discipline",
    thesis: "Profitability improvements funded internally may be more durable than improvements accompanied by heavy net external financing.",
    risk: "Financing cash flows can reflect refinancing or distributions. Reporting frequency and sector differences matter.",
    source: "https://doi.org/10.1111/j.1540-6261.2008.01370.x",
    axes: {
      reaction: [25, 15, 40], context: [252, 126], decay: [4, 2, 6, 9],
      gate: ["funding-level", "funding-change"], neutralization: ["INDUSTRY", "SUBINDUSTRY"],
    },
    render: ({ reaction, context, gate }) => {
      const funding = gate === "funding-change" ? `-ts_delta(rq_funding, ${context})` : "-rq_funding";
      return `
rq_funding = ts_mean(ts_backfill(cashflow_fin / assets, 35), ${reaction});
rq_margin = ts_mean(ts_backfill(ebitda / sales, 21), ${reaction});
rq_profit_leg = group_rank(ts_delta(rq_margin, ${context}), industry) - 0.5;
rq_funding_leg = group_rank(${funding}, industry) - 0.5;
add(0.60 * rq_profit_leg, 0.40 * rq_funding_leg, filter=true)`;
    },
  },
  {
    id: "volatility-premium-regime",
    thesis: "The level of options-implied volatility relative to realized volatility is a separate exposure from directional call–put skew.",
    risk: "Historical volatility and option maturity are approximations. Option availability and event timing vary.",
    source: "https://doi.org/10.1287/mnsc.1090.1063",
    axes: {
      reaction: [10, 5, 15, 25], context: [45, 30, 63, 90], decay: [6, 4, 9, 12],
      gate: ["premium-level", "premium-dislocation"], neutralization: ["INDUSTRY", "SUBINDUSTRY"],
    },
    render: ({ reaction, context, gate }) => {
      const premium = gate === "premium-dislocation" ? `-ts_mean(rq_premium, ${context})` : "";
      return `
rq_pair_iv = (implied_volatility_call_120 + implied_volatility_put_120) / 2;
rq_premium = ts_backfill(rq_pair_iv - historical_volatility_120, 7);
rq_option_level = group_rank(ts_mean(rq_premium, ${reaction}) ${premium}, industry) - 0.5;
rq_price_defense = group_rank(-ts_std_dev(returns, ${context}), industry) - 0.5;
add(0.72 * rq_option_level, 0.28 * rq_price_defense, filter=true)`;
    },
  },
];

function* coordinates(axes) {
  const entries = Object.entries(axes);
  function* enumerate(index, changes, selected) {
    if (index === entries.length) {
      if (changes === 0) yield selected;
      return;
    }
    if (changes < 0 || changes > entries.length - index) return;
    const [key, values] = entries[index];
    for (const [position, value] of values.entries()) {
      yield* enumerate(index + 1, changes - Number(position > 0), { ...selected, [key]: value });
    }
  }
  for (let changes = 0; changes <= entries.length; changes++) yield* enumerate(0, changes, {});
}

function createCandidate(routine, universe, parameters, parent) {
  const expression = routine.render(parameters).trim();
  return {
    id: [routine.id, "s1", universe, ...Object.values(parameters)].join(":"),
    family: routine.id,
    thesis: routine.thesis,
    risk: routine.risk,
    source: routine.source,
    experiment: parent ? "Refine a promising Train result by changing one research parameter."
      : "Probe a distinct hypothesis and parameter combination before selecting from Train results.",
    search: { routine: routine.id, parameters, parentAlphaId: parent?.alpha_id ?? null },
    expression,
    features: expressionFeatures(expression),
    settings: { ...settings, universe, decay: parameters.decay, neutralization: parameters.neutralization },
  };
}

function* improvements(axes, parent) {
  const baseline = parent.candidate.search.parameters;
  const failed = new Set(parent.result.failed.map(({ name }) => name));
  const slower = parent.result.training.turnover > 0.18 || failed.has("HIGH_TURNOVER");
  const keys = failed.has("LOW_SUB_UNIVERSE_SHARPE") ? ["context", "neutralization", "reaction", "decay"]
    : slower ? ["decay", "reaction", "context", "neutralization"] : ["reaction", "context", "decay", "neutralization"];
  for (const key of keys) {
    const sequence = [...axes[key]].sort((a, b) => typeof a === "number" ? a - b : a.localeCompare(b));
    const position = sequence.indexOf(baseline[key]);
    const directions = slower && (key === "decay" || key === "reaction") ? [1, -1] : [-1, 1];
    for (const offset of directions) {
      const value = sequence[position + offset];
      if (value !== undefined && value !== baseline[key]) yield { ...baseline, [key]: value };
    }
  }
}

export function searchCandidates(universe, history, known) {
  const combined = [...known, ...history.map(({ candidate }) => candidate)];
  const seen = new Set(combined.map(({ expression, settings: config }) => simulationIdentity(expression, config)));
  return routines.flatMap((routine) => {
    const trials = history.filter(({ candidate }) =>
      candidate.search?.routine === routine.id && candidate.settings.universe === universe);
    const closedGates = new Set(trials.filter(({ state, result }) =>
      state === "SUBMITTABLE" || result?.failed?.some(({ name }) => name === "SELF_CORRELATION"))
      .map(({ candidate }) => candidate.search.parameters.gate));
    const unsupported = new Set(trials.flatMap(({ result }) => {
      const unavailable = /unknown (?:variable|operator):?\s*"([a-z_]\w*)"/i.exec(result?.message ?? "")?.[1];
      return unavailable ? [unavailable] : [];
    }));
    const candidates = [];
    function consider(parameters, parent) {
      if (closedGates.has(parameters.gate)) return false;
      const candidate = createCandidate(routine, universe, parameters, parent);
      const { fields, operators } = candidate.features;
      if ([...fields, ...operators].some((name) => unsupported.has(name))) return false;
      const identity = simulationIdentity(candidate.expression, candidate.settings);
      if (seen.has(identity)) return false;
      seen.add(identity);
      candidates.push(candidate);
      return true;
    }

    const parent = trials.filter(({ state, result, candidate }) =>
      state === "REJECTED" && result?.training?.sharpe >= 1
      && result.training.fitness >= 0.65 && !closedGates.has(candidate.search.parameters.gate))
      .sort((a, b) => b.result.training.fitness - a.result.training.fitness)[0];
    if (parent) {
      for (const parameters of improvements(routine.axes, parent)) {
        if (consider(parameters, parent)) break;
      }
    }
    const weakByGate = new Map();
    for (const { candidate, result } of trials) {
      const train = result?.training;
      if (!train || (train.sharpe >= 0.70 && (train.fitness == null || train.fitness >= 0.35))) continue;
      const gate = candidate.search.parameters.gate;
      const weak = weakByGate.get(gate) ?? new Set();
      weak.add(candidate.expression);
      weakByGate.set(gate, weak);
    }
    const gate = [...routine.axes.gate].sort((left, right) =>
      Math.min(3, weakByGate.get(left)?.size ?? 0) - Math.min(3, weakByGate.get(right)?.size ?? 0));
    for (const parameters of coordinates({ ...routine.axes, gate })) {
      if (candidates.length >= 2) break;
      consider(parameters);
    }
    return candidates;
  });
}
