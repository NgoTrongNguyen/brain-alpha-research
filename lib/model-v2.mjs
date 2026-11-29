import { canonicalSignal, expressionFeatures, rankCandidates, settings, simulationIdentity } from "./hypotheses.mjs";

export const currentEngine = "v2";
export const currentPolicy = "pnl-screened";

const models = [
  {
    id: "residual-close-flow",
    thesis: "Residual intraday pressure and closing-range displacement capture different parts of temporary price pressure.",
    risk: "Both price legs can load on the same reversal exposure. A large relative volume shock can be informative.",
    source: "https://www.nber.org/papers/w30917",
    axes: { signal: [3, 2, 5], context: [42, 25, 63], decay: [8, 5, 11], balance: [0.60, 0.45, 0.72] },
    series: ({ signal, context, balance }) => `
q2_day = group_neutralize((close - open) / open, industry);
q2_risk = 0.003 + ts_std_dev(q2_day, ${context});
q2_pressure = group_rank(-ts_mean(q2_day / q2_risk, ${signal}), industry) - 0.5;
q2_close = (high + low - 2 * close) / (high - low + 0.001 * close);
q2_close_leg = group_rank(ts_mean(q2_close, ${signal}), industry) - 0.5;
q2_flow = rank(ts_mean(abs(ts_zscore(volume / adv20, ${context})), ${signal}));
q2_mix = add(${balance} * q2_pressure, ${rest(balance)} * q2_close_leg, filter=true);
group_neutralize(q2_mix * (1.25 - q2_flow), densify(bucket(rank(adv20 * close), range="0,1,0.2")))`,
  },
  {
    id: "sell-impact-reversion",
    thesis: "Persistent downside price impact compared with upside impact provides a context for short-run price pressure.",
    risk: "Liquidity demand and informed selling are difficult to distinguish. Industry and volatility can explain the asymmetry.",
    source: "https://www.nber.org/papers/w30917",
    axes: { signal: [3, 2, 6], context: [42, 25, 63], decay: [7, 4, 10], balance: [0.65, 0.50, 0.80] },
    series: ({ signal, context, balance }) => `
q2_res = group_neutralize(returns, industry);
q2_size = abs(q2_res) / (0.10 + volume / adv20);
q2_sell = ts_mean(if_else(q2_res < 0, q2_size, 0), ${context});
q2_buy = ts_mean(if_else(q2_res > 0, q2_size, 0), ${context});
q2_imbalance = group_rank((q2_sell - q2_buy) / (0.001 + q2_sell + q2_buy), industry) - 0.5;
q2_reversal = group_rank(-ts_mean(q2_res, ${signal}) / (0.003 + ts_std_dev(q2_res, ${context})), industry) - 0.5;
q2_trade = q2_reversal * (0.75 + rank(q2_sell));
q2_mix = add(${balance} * q2_trade, ${rest(balance)} * q2_imbalance, filter=true);
group_neutralize(q2_mix, densify(bucket(rank(ts_std_dev(returns, ${context})), range="0,1,0.2")))`,
  },
  {
    id: "options-term-innovation",
    thesis: "A near/far change in normalized put–call skew is informative when it adds new information to the stock's usual term structure.",
    risk: "Sparse quotes and changing moneyness can dominate the signal. The price coverage leg has a separate exposure.",
    source: "https://doi.org/10.1017/S002210901000013X",
    axes: { signal: [5, 3, 8], context: [63, 42, 90], decay: [8, 6, 11], balance: [0.72, 0.60, 0.82] },
    series: ({ signal, context, balance }) => `
q2_near_iv = implied_volatility_call_30 + implied_volatility_put_30;
q2_far_iv = implied_volatility_call_120 + implied_volatility_put_120;
q2_near = (implied_volatility_call_30 - implied_volatility_put_30) / (0.02 + q2_near_iv);
q2_far = (implied_volatility_call_120 - implied_volatility_put_120) / (0.02 + q2_far_iv);
q2_term = ts_backfill(q2_near - q2_far, 7);
q2_level = group_rank(ts_mean(q2_term, ${signal}), industry) - 0.5;
q2_change = group_rank(ts_zscore(q2_term, ${context}), industry) - 0.5;
q2_iv_shape = rank(abs(q2_near_iv - q2_far_iv) / (0.02 + q2_far_iv));
q2_options = add(0.60 * q2_change, 0.40 * q2_level, filter=true) * (1.15 - q2_iv_shape);
q2_price = group_rank(-ts_mean(group_neutralize(returns, industry), ${signal}), industry) - 0.5;
q2_mix = add(${balance} * q2_options, ${rest(balance)} * q2_price, filter=true);
group_neutralize(q2_mix, densify(bucket(rank(historical_volatility_120), range="0,1,0.2")))`,
  },
  {
    id: "attention-conditioned-pressure",
    thesis: "Price pressure is more likely to reflect temporary liquidity when investor attention and firm-specific volume are quiet.",
    risk: "Attention distinguishes neither positive nor negative information, and missing attention records need explicit coverage.",
    source: "https://www.nber.org/papers/w30917",
    fields: ["scl12_buzz"],
    axes: { signal: [3, 2, 5], context: [30, 21, 63], decay: [7, 4, 10], balance: [0.65, 0.50, 0.78] },
    series: ({ signal, context, balance }) => `
q2_attention = abs(ts_zscore(ts_backfill(scl12_buzz, 5), ${context}));
q2_flow = abs(ts_zscore(volume / adv20, ${context}));
q2_news_context = add(0.60 * (rank(q2_attention) - 0.5), 0.40 * (rank(q2_flow) - 0.5), filter=true);
q2_day = group_neutralize((close - open) / open, industry);
q2_intraday = group_rank(-ts_mean(q2_day, ${signal}) / (0.003 + ts_std_dev(q2_day, ${context})), industry) - 0.5;
q2_total = group_rank(-ts_mean(group_neutralize(returns, industry), ${signal}), industry) - 0.5;
q2_mix = add(${balance} * q2_intraday, ${rest(balance)} * q2_total, filter=true);
group_neutralize(q2_mix * (1 - q2_news_context), densify(bucket(rank(cap), range="0,1,0.2")))`,
  },
  {
    id: "operating-cash-innovations",
    thesis: "Cash-generation improvement within a firm's history is stronger when the improvement is shared by operating profit but requires little new financing.",
    risk: "Quarterly reporting timing and special financing items can distort comparisons. Low activity can give too little turnover.",
    source: "https://www.nber.org/papers/w15940",
    axes: { signal: [21, 15, 30], context: [252, 126], decay: [4, 2, 7], balance: [0.68, 0.56, 0.80] },
    series: ({ signal, context, balance }) => `
q2_cash = ts_mean(ts_backfill(cashflow_op / sales, 35), ${signal});
q2_profit = ts_mean(ts_backfill(operating_income / sales, 35), ${signal});
q2_finance = ts_mean(ts_backfill(cashflow_fin / assets, 35), ${signal});
q2_cash_shift = group_rank(ts_delta(q2_cash, ${context}), industry) - 0.5;
q2_profit_shift = group_rank(ts_delta(q2_profit, ${context}), industry);
q2_finance_shift = group_rank(-ts_delta(q2_finance, ${context}), industry) - 0.5;
q2_organic = q2_cash_shift * (0.5 + q2_profit_shift);
q2_mix = add(${balance} * q2_organic, ${rest(balance)} * q2_finance_shift, filter=true);
group_neutralize(q2_mix, densify(bucket(rank(cap), range="0,1,0.2")))`,
  },
  {
    id: "downside-repricing",
    thesis: "Reversal after idiosyncratic losses can differ depending on whether recent realized volatility comes mainly from downside moves.",
    risk: "A downside regime can persist. The market-neutral return and range components can both load on defensive stocks.",
    source: "https://www.nber.org/papers/w27959",
    axes: { signal: [3, 2, 5], context: [42, 25, 63], decay: [7, 4, 10], balance: [0.60, 0.45, 0.75] },
    series: ({ signal, context, balance }) => `
q2_res = group_neutralize(returns, industry);
q2_down = ts_mean(if_else(q2_res < 0, q2_res * q2_res, 0), ${context});
q2_up = ts_mean(if_else(q2_res > 0, q2_res * q2_res, 0), ${context});
q2_skew = group_rank((q2_down - q2_up) / (0.00001 + q2_down + q2_up), industry);
q2_move = group_rank(-ts_mean(q2_res, ${signal}) / (0.003 + ts_std_dev(q2_res, ${context})), industry) - 0.5;
q2_range = (high + low - 2 * close) / (high - low + 0.001 * close);
q2_range_leg = group_rank(ts_mean(q2_range, ${signal}), industry) - 0.5;
q2_mix = add(${balance} * q2_move, ${rest(balance)} * q2_range_leg, filter=true);
group_neutralize(q2_mix * (1.25 - q2_skew), densify(bucket(rank(adv20 * close), range="0,1,0.2")))`,
  },
  {
    id: "skipped-residual-trend",
    thesis: "Medium-horizon industry-relative strength has more persistence when it is broad across days and not driven by recent moves.",
    risk: "Industry demeaning leaves other market exposures, and trend can reverse abruptly.",
    source: "https://doi.org/10.1016/j.jempfin.2011.01.003",
    axes: { signal: [10, 5, 21], context: [84, 63, 126], decay: [5, 3, 9], balance: [0.65, 0.5, 0.8] },
    series: ({ signal, context, balance }) => `
q2_res = group_neutralize(returns, industry);
q2_history = ts_delay(q2_res, ${signal});
q2_trend = group_rank(ts_mean(q2_history, ${context}) / (0.003 + ts_std_dev(q2_history, ${context})), industry) - 0.5;
q2_breadth = group_rank(ts_mean(if_else(q2_history > 0, 1, 0), ${context}), industry) - 0.5;
q2_consistency = ${balance} * q2_trend + ${rest(balance)} * q2_breadth;
group_neutralize(q2_consistency, densify(bucket(rank(cap), range="0,1,0.2")))`,
  },
  {
    id: "earnings-cash-confirmation",
    thesis: "Year-over-year improvements in operating profitability are more persistent when operating cash generation also improves.",
    risk: "The change uses trading-day lags as proxies for comparable reporting periods.",
    source: "https://www.nber.org/papers/w15940",
    axes: { signal: [15, 9, 25], context: [252, 126], decay: [5, 3, 8], balance: [0.70, 0.55, 0.82] },
    series: ({ signal, context, balance }) => `
q2_assets = ts_backfill(assets, 126);
q2_operating = ts_backfill(operating_income, 126) / q2_assets;
q2_cashflow = ts_backfill(cashflow_op, 126) / q2_assets;
q2_profit_change = ts_delta(ts_mean(q2_operating, ${signal}), ${context});
q2_cash_change = ts_delta(ts_mean(q2_cashflow, ${signal}), ${context});
q2_profit_leg = group_rank(q2_profit_change, industry) - 0.5;
q2_cash_confirm = group_rank(q2_cash_change, industry) - 0.5;
q2_level = group_rank(q2_operating, industry) - 0.5;
q2_change = q2_profit_leg * (1 + q2_cash_confirm);
group_neutralize(${balance} * q2_change + ${rest(balance)} * q2_level, densify(bucket(rank(cap), range="0,1,0.2")))`,
  },
  {
    id: "far-iv-demand-coverage",
    thesis: "The longer-dated call–put IV spread can carry directional information with separate controls for relative IV and quote coverage.",
    risk: "Stale quotes and moneyness can influence the spread, and too few valid quotes can still concentrate weights.",
    source: "https://doi.org/10.1017/S002210901000013X",
    axes: { signal: [8, 5, 13], context: [42, 25, 63], decay: [7, 4, 11], balance: [0.75, 0.6, 0.85] },
    series: ({ signal, context, balance }) => `
q2_iv = implied_volatility_call_120 + implied_volatility_put_120;
q2_pair = (implied_volatility_call_120 - implied_volatility_put_120) / (0.02 + q2_iv);
q2_available = ts_backfill(q2_pair, 12);
q2_level = group_rank(ts_mean(q2_available, ${signal}), industry) - 0.5;
q2_shift = group_rank(ts_mean(q2_available, ${signal}) - ts_mean(q2_available, ${context}), industry) - 0.5;
q2_risk = rank(ts_backfill(q2_iv, 12));
q2_score = add(${balance} * q2_level, ${rest(balance)} * q2_shift, filter=true) * (1.25 - q2_risk);
q2_coverage = if_else(is_nan(q2_available), 0, q2_score);
group_neutralize(q2_coverage, densify(bucket(rank(historical_volatility_120), range="0,1,0.2")))`,
  },
  {
    id: "overnight-drift-breadth",
    thesis: "Persistent industry-relative overnight gaps may reflect accumulated information rather than a transitory intraday liquidity shock.",
    risk: "Corporate actions and illiquid opening prints can dominate the gap distribution.",
    axes: { signal: [15, 9, 25], context: [63, 42, 84], decay: [5, 3, 8], balance: [0.65, 0.5, 0.8] },
    series: ({ signal, context, balance }) => `
q2_night = group_neutralize(open / ts_delay(close, 1) - 1, industry);
q2_drift = group_rank(ts_mean(q2_night, ${signal}) / (0.003 + ts_std_dev(q2_night, ${context})), industry) - 0.5;
q2_breadth = group_rank(ts_mean(if_else(q2_night > 0, 1, 0), ${signal}), industry) - 0.5;
q2_volume = group_rank(ts_mean(volume / adv20, ${signal}), industry);
q2_score = (${balance} * q2_drift + ${rest(balance)} * q2_breadth) * (0.75 + 0.5 * q2_volume);
group_neutralize(q2_score, densify(bucket(rank(adv20 * close), range="0,1,0.2")))`,
  },
];

function rest(value) { return (1 - value).toFixed(2); }

function center(model) {
  return Object.fromEntries(Object.entries(model.axes).map(([key, values]) => [key, values[0]]));
}

function* neighbors(model, parameters, turnover) {
  const keys = turnover > 0.20 ? ["decay", "signal", "balance", "context"] : ["signal", "balance", "context", "decay"];
  for (const key of keys) {
    const values = [...model.axes[key]].sort((a, b) => a - b);
    const index = values.indexOf(parameters[key]);
    const offsets = turnover > 0.20 && (key === "decay" || key === "signal") ? [1, -1] : [-1, 1];
    for (const offset of offsets) {
      const value = values[index + offset];
      if (value !== undefined) yield { ...parameters, [key]: value };
    }
  }
}

function create(model, universe, parameters, parent) {
  const expression = model.series(parameters).trim();
  return {
    id: [currentEngine, model.id, universe, ...Object.values(parameters)].join(":"),
    engine: currentEngine,
    policy: currentPolicy,
    family: model.id,
    thesis: model.thesis,
    risk: model.risk,
    source: model.source,
    experiment: parent
      ? "Change one parameter from a promising Train anchor to isolate its effect."
      : "Test the signal, confirmation and exposure controls together.",
    v2: { model: model.id, parameters, parentAlphaId: parent?.alpha_id ?? null },
    expression,
    features: expressionFeatures(expression),
    settings: { ...settings, universe, decay: parameters.decay, neutralization: "INDUSTRY" },
  };
}

export function rankedModelV2(universe, history, account, known, references, blocked = new Map()) {
  const tested = new Set([...known, ...history.map(({ candidate }) => candidate)]
    .map(({ expression, settings: config }) => simulationIdentity(expression, config)));
  const accountFields = new Set(account.flatMap(({ expression }) => expression ? expressionFeatures(expression).fields : []));
  const candidates = [];
  for (const model of models) {
    if (blocked.has(model.id)) continue;
    // Data outside the common price/fundamental sets needs evidence from this account.
    if (model.fields?.some((field) => !accountFields.has(field))) continue;
    const trials = history.filter(({ candidate }) =>
      candidate.v2?.model === model.id && candidate.settings.universe === universe);
    if (trials.some(({ state }) => ["STARTING", "SIMULATING", "CHECKING"].includes(state))) continue;
    if (trials.some(({ state }) => state === "SUBMITTABLE")) continue;
    const anchor = trials.filter(({ result }) => result?.training?.sharpe >= 1.05 && result.training.fitness >= 0.65
      && !result.failed?.some(({ name }) => ["SELF_CORRELATION", "CONCENTRATED_WEIGHT"].includes(name)))
      .sort((left, right) => right.result.training.fitness - left.result.training.fitness)[0];
    const evidence = trials.filter(({ result }) => Number.isFinite(result?.training?.fitness));
    const uniqueProbes = new Set(evidence.map(({ candidate }) => canonicalSignal(candidate.expression)));
    if (!anchor && uniqueProbes.size >= 2) continue;
    if (!anchor && trials.length >= 3) continue;
    if (anchor && trials.length >= 6) continue;

    const baseline = center(model);
    const parametersList = anchor ? neighbors(model, anchor.candidate.v2.parameters, anchor.result.training.turnover)
      : [baseline, ...neighbors(model, baseline, 0)];
    for (const parameters of parametersList) {
      const candidate = create(model, universe, parameters, anchor);
      const identity = simulationIdentity(candidate.expression, candidate.settings);
      if (tested.has(identity)) continue;
      candidates.push(candidate);
      tested.add(identity);
      break;
    }
  }
  return rankCandidates(candidates, history, references);
}
