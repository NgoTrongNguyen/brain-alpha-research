import { expressionFeatures, normalizedExpression, settings } from "./hypotheses.mjs";

const studies = [
  {
    family: "accrual-quality",
    study: "cash-conversion-residual",
    thesis: "Cash-backed earnings are more informative when the improvement is sustained and unexplained by company size.",
    risk: "Quarterly statements must have comparable periods. Small denominators and missing fundamentals can change coverage.",
    source: "https://doi.org/10.2307/248290",
    profiles: {
      baseline: { short: 20, long: 252, backfill: 21, mix: 0.60, decay: 4 },
      stable: { short: 40, long: 252, backfill: 21, mix: 0.70, decay: 7 },
      responsive: { short: 12, long: 126, backfill: 14, mix: 0.55, decay: 2 },
      robust: { short: 25, long: 252, backfill: 35, mix: 0.55, decay: 4 },
    },
    render: ({ short, long, backfill, mix }) => `
cash_conversion = ts_backfill((cashflow_op - income) / assets, ${backfill});
conversion_level = group_rank(ts_mean(cash_conversion, ${short}), industry) - 0.5;
conversion_change = group_rank(ts_delta(cash_conversion, ${long}), industry) - 0.5;
capital_bucket = densify(bucket(rank(cap), range="0,1,0.2"));
group_neutralize(add(${mix} * conversion_level, ${complement(mix)} * conversion_change, filter=true), capital_bucket)`,
  },
  {
    family: "capital-discipline",
    study: "investment-and-productivity",
    thesis: "An expansion of assets is less attractive when it fails to improve sales productivity.",
    risk: "Business acquisitions and very low sales can distort productivity. The coverage leg can add unrelated risk.",
    source: "https://doi.org/10.1111/j.1540-6261.2008.01370.x",
    profiles: {
      baseline: { short: 20, long: 252, risk: 45, mix: 0.78, decay: 4 },
      stable: { short: 45, long: 252, risk: 63, mix: 0.84, decay: 7 },
      responsive: { short: 12, long: 126, risk: 30, mix: 0.70, decay: 2 },
      robust: { short: 25, long: 252, risk: 50, mix: 0.65, decay: 4 },
    },
    render: ({ short, long, risk, mix }) => `
asset_discipline = group_rank(-ts_delta(ts_mean(log(assets), ${short}), ${long}), industry) - 0.5;
sales_productivity = group_rank(ts_delta(ts_mean(sales / assets, ${short}), ${long}), industry);
accounting_score = asset_discipline * (0.5 + sales_productivity);
price_coverage = group_rank(-ts_std_dev(returns, ${risk}), industry) - 0.5;
add(${mix} * accounting_score, ${complement(mix)} * price_coverage, filter=true)`,
  },
  {
    family: "liquidity-reversal",
    study: "flow-conditioned-vwap",
    thesis: "Price dislocation may revert when flow is consistent with temporary liquidity demand and less when flow looks extreme.",
    risk: "News releases and changing intra-day liquidity can dominate the VWAP gap. Extra smoothing may erase the short-horizon signal.",
    source: "https://www.nber.org/papers/w30917",
    profiles: {
      baseline: { signal: 3, flow: 30, risk: 30, decay: 5 },
      stable: { signal: 5, flow: 50, risk: 45, decay: 8 },
      responsive: { signal: 2, flow: 20, risk: 20, decay: 3 },
      robust: { signal: 4, flow: 50, risk: 60, decay: 5 },
    },
    render: ({ signal, flow, risk }) => `
vwap_gap = ts_mean((vwap - close) / vwap, ${signal});
flow_percentile = rank(abs(ts_zscore(volume / adv20, ${flow})));
risk_bucket = densify(bucket(rank(ts_std_dev(returns, ${risk})), range="0,1,0.2"));
group_neutralize((rank(vwap_gap) - 0.5) * (1.25 - flow_percentile), risk_bucket)`,
  },
  {
    family: "option-demand",
    study: "matched-option-term-structure",
    thesis: "Unusually strong near-dated call demand may contain information beyond a firm's persistent far-dated IV skew.",
    risk: "Quote coverage and stale options are uneven. The VWAP leg keeps broader coverage and needs separate scrutiny.",
    source: "https://doi.org/10.1017/S002210901000013X",
    profiles: {
      baseline: { signal: 5, backfill: 5, farWeight: 0.5, mix: 0.65, buckets: 0.2, decay: 6 },
      stable: { signal: 8, backfill: 7, farWeight: 0.60, mix: 0.70, buckets: 0.2, decay: 8 },
      responsive: { signal: 3, backfill: 4, farWeight: 0.40, mix: 0.65, buckets: 0.2, decay: 4 },
      robust: { signal: 5, backfill: 10, farWeight: 0.40, mix: 0.55, buckets: 0.25, decay: 6 },
    },
    render: ({ signal, backfill, farWeight, mix, buckets }) => `
near_iv = ts_backfill(implied_volatility_call_30 - implied_volatility_put_30, ${backfill});
far_iv = ts_backfill(implied_volatility_call_120 - implied_volatility_put_120, ${backfill});
term_iv = near_iv - if_else(is_nan(far_iv), 0, ${farWeight} * far_iv);
vol_group = densify(bucket(rank(historical_volatility_120), range="0,1,${buckets}"));
options_score = group_neutralize(rank(ts_mean(term_iv, ${signal})), vol_group);
coverage_score = group_neutralize(rank(ts_mean((vwap - close) / vwap, 3)), industry);
add(${mix} * options_score, ${complement(mix)} * coverage_score, filter=true)`,
  },
  {
    family: "intermediate-momentum",
    study: "regime-conditioned-momentum",
    thesis: "Intermediate-horizon price strength may be more persistent in stocks without a recent volatility shock.",
    risk: "Volatility scaling can load on defensive stocks. Stress reversals can break the persistence assumption.",
    source: "https://mba.tuck.dartmouth.edu/pages/faculty/Ken.French/Data_Library/det_mom_factor_daily.html",
    profiles: {
      baseline: { skip: 21, horizon: 168, stress: 20, baselineRisk: 105, decay: 5 },
      stable: { skip: 30, horizon: 252, stress: 30, baselineRisk: 126, decay: 8 },
      responsive: { skip: 15, horizon: 126, stress: 15, baselineRisk: 84, decay: 3 },
      robust: { skip: 21, horizon: 210, stress: 25, baselineRisk: 126, decay: 5 },
    },
    render: ({ skip, horizon, stress, baselineRisk }) => `
lagged_strength = group_rank(ts_delay(close, ${skip}) / ts_delay(close, ${horizon}) - 1, industry) - 0.5;
stress_ratio = ts_std_dev(returns, ${stress}) / (0.005 + ts_std_dev(returns, ${baselineRisk}));
size_group = densify(bucket(rank(cap), range="0,1,0.2"));
group_neutralize(lagged_strength * (1.25 - rank(stress_ratio)), size_group)`,
  },
  {
    family: "operating-efficiency",
    study: "margin-and-capital-productivity",
    thesis: "An improvement in margins is more informative when asset turnover confirms the improvement in operations.",
    risk: "Reporting dates differ and some firms have little recorded sales. Low coverage requires a separate check.",
    source: "https://www.nber.org/papers/w15940",
    profiles: {
      baseline: { short: 20, horizon: 252, risk: 35, mix: 0.80, decay: 4 },
      stable: { short: 40, horizon: 252, risk: 60, mix: 0.85, decay: 7 },
      responsive: { short: 12, horizon: 126, risk: 25, mix: 0.75, decay: 2 },
      robust: { short: 25, horizon: 252, risk: 45, mix: 0.68, decay: 4 },
    },
    render: ({ short, horizon, risk, mix }) => `
margin_improvement = group_rank(ts_delta(ts_mean(operating_income / sales, ${short}), ${horizon}), industry) - 0.5;
turnover_confirmation = group_rank(ts_delta(ts_mean(sales / assets, ${short}), ${horizon}), industry);
efficiency_score = margin_improvement * (0.5 + turnover_confirmation);
defensive_score = group_rank(-ts_std_dev(returns, ${risk}), industry) - 0.5;
add(${mix} * efficiency_score, ${complement(mix)} * defensive_score, filter=true)`,
  },
];

function complement(weight) {
  return (1 - weight).toFixed(2);
}

function createCandidate(study, universe, profile, details) {
  const parameters = study.profiles[profile];
  const expression = study.render(parameters).trim();
  return {
    id: `${study.study}:${profile}:${universe}`,
    family: study.family,
    thesis: study.thesis,
    risk: study.risk,
    source: study.source,
    experiment: details.reason,
    tuning: { study: study.study, profile, parameters, parentAlphaId: details.parentAlphaId },
    expression,
    features: expressionFeatures(expression),
    settings: { ...settings, universe, decay: parameters.decay, neutralization: "INDUSTRY" },
  };
}

function refinement(evidence) {
  const failed = new Set(evidence.failed.map(({ name }) => name));
  const train = evidence.training;
  if (evidence.state === "SUBMITTABLE" || failed.has("SELF_CORRELATION")) return null;
  if (train && !failed.has("CONCENTRATED_WEIGHT")
    && (train.sharpe < 0.65 || (train.fitness != null && train.fitness < 0.35))) return null;
  if (failed.has("CONCENTRATED_WEIGHT") || failed.has("LOW_SUB_UNIVERSE_SHARPE")) {
    return ["robust", "Test stronger coverage or more stable cross-sectional grouping after a coverage or sub-universe failure."];
  }
  if (failed.has("LOW_TURNOVER") || (train?.turnover != null && train.turnover < 0.03)) {
    return ["responsive", "Shorten the feature windows or Decay to test a more responsive version."];
  }
  if (failed.has("HIGH_TURNOVER") || (train?.turnover != null && train.turnover > 0.125)) {
    return ["stable", "Smooth the signal and lower turnover in response to the training result."];
  }
  return ["responsive", "Try the prespecified shorter-horizon profile as a sensitivity check."];
}

export function tuneCandidates(universe, history, account) {
  return studies.flatMap((study) => {
    const baseline = createCandidate(study, universe, "baseline", {
      reason: "Test the baseline with the hypotheses and risk controls fixed before simulation.",
    });
    const local = history.filter(({ candidate }) =>
      candidate.tuning?.study === study.study && candidate.settings.universe === universe);
    const external = account.filter((alpha) =>
      alpha.settings?.universe === universe && alpha.settings.delay === baseline.settings.delay
      && alpha.settings.region === baseline.settings.region && alpha.expression
      && normalizedExpression(alpha.expression) === normalizedExpression(baseline.expression)
      && alpha.settings.decay === baseline.settings.decay
      && alpha.settings.neutralization === baseline.settings.neutralization);
    if (!local.length && !external.length) return [baseline];
    if (local.some(({ state }) => ["STARTING", "SIMULATING", "CHECKING", "READY"].includes(state))) return [];
    const used = new Set(["baseline", ...local.map(({ candidate }) => candidate.tuning.profile)]);
    if (used.size >= 3 || local.some(({ state }) => state === "SUBMITTABLE") || external.some(({ submitted }) => submitted)) return [];
    const parent = local.find(({ result }) => result?.state === "REJECTED")
      ?? external.find(({ evaluation }) => evaluation?.state === "REJECTED");
    const evidence = parent?.result ?? parent?.evaluation;
    if (!evidence) return [];
    const suggestion = refinement(evidence);
    if (!suggestion) return [];
    const [preferred, reason] = suggestion;
    const profile = [preferred, "robust", "stable", "responsive"].find((name) => !used.has(name));
    return [createCandidate(study, universe, profile, {
      reason: profile === preferred ? reason : "Test an unused prespecified profile after the previous refinement.",
      parentAlphaId: parent.alpha_id ?? parent.alphaId,
    })];
  });
}

function fitnessOnly({ result }) {
  return result?.state === "REJECTED" && result.failed?.length === 1
    && result.failed[0].name === "LOW_FITNESS";
}

export function followUpCandidates(universe, history) {
  const local = history.filter(({ candidate }) => candidate.settings.universe === universe);
  const studiesWithPass = new Set(local.filter(({ state }) => state === "SUBMITTABLE")
    .map(({ candidate }) => candidate.tuning?.study));
  const nearPass = local.filter((job) => {
    const { candidate, result, alpha_id: alphaId } = job;
    return alphaId && candidate.tuning && !candidate.continuation && !studiesWithPass.has(candidate.tuning.study)
      && fitnessOnly(job) && result.metrics.sharpe >= 1.25 && result.metrics.fitness >= 0.85
      && result.training?.sharpe >= 1.25 && result.training.fitness >= 0.85
      && result.training.turnover >= 0.15;
  }).sort((left, right) =>
    right.result.training.fitness - left.result.training.fitness
    || right.result.training.sharpe - left.result.training.sharpe);
  const experiments = [];
  const explored = new Set();

  for (const parent of nearPass) {
    const base = parent.candidate;
    const { study } = base.tuning;
    if (explored.has(study)) continue;
    explored.add(study);
    const tried = local.filter(({ candidate }) => candidate.continuation?.study === study);
    if (tried.some(({ state }) => ["READY", "STARTING", "SIMULATING", "CHECKING", "NEEDS_REVIEW"].includes(state))) continue;
    const previous = tried.find(({ candidate }) => candidate.continuation.step === 1);
    let variants;
    if (!tried.length) {
      variants = [{ step: 1, parameter: "decay", value: base.settings.decay + 2 }];
    } else if (tried.length === 1 && previous && fitnessOnly(previous)
      && previous.result.training?.fitness >= parent.result.training.fitness
      && previous.result.training.turnover < parent.result.training.turnover) {
      variants = [{ step: 2, parameter: "decay", value: base.settings.decay + 4 }];
    } else {
      variants = [];
    }
    if (study === "matched-option-term-structure" && tried.length >= 1
      && tried.every(fitnessOnly) && !tried.some(({ candidate }) => candidate.continuation.parameter === "vwapWindow")) {
      variants.push({ step: 3, parameter: "vwapWindow", value: 6 });
    }

    for (const { step, parameter, value } of variants) {
      const expression = parameter === "vwapWindow"
        ? base.expression.replace("ts_mean((vwap - close) / vwap, 3)", `ts_mean((vwap - close) / vwap, ${value})`)
        : base.expression;
      if (parameter === "vwapWindow" && expression === base.expression) continue;
      experiments.push({
        ...base,
        id: `${base.id}:followup-${parameter}-${value}`,
        experiment: parameter === "decay"
          ? "Change only simulation Decay to test whether lower turnover improves Fitness."
          : "Smooth only the VWAP coverage leg, preserving the options leg and simulation settings.",
        continuation: { study, parentAlphaId: parent.alpha_id, step, parameter, value },
        expression,
        features: expressionFeatures(expression),
        settings: parameter === "decay" ? { ...base.settings, decay: value } : base.settings,
      });
    }
  }

  return experiments;
}

export function repairCandidates(universe, history) {
  return history.flatMap(({ state, candidate, result }) => {
    if (state !== "REJECTED" || candidate.repair || candidate.settings.universe !== universe) return [];
    const reserved = /reserved variable name:\s*"([a-z_]\w*)"/i.exec(result?.message ?? "")?.[1];
    if (!reserved) return [];
    const locals = [...candidate.expression.matchAll(/(?:^|;)\s*([a-z_]\w*)\s*=(?!=)/gi)]
      .map((match) => match[1]);
    if (!locals.includes(reserved)) return [];
    const names = new Map(locals.map((name, index) => [name, `rq_signal_${index + 1}`]));
    const expression = candidate.expression.replace(/\b[a-z_]\w*\b/gi, (word) => names.get(word) ?? word);
    return [{
      ...candidate,
      id: `${candidate.id}:reserved-name-repair`,
      experiment: "Repair a BRAIN reserved-variable error while preserving the signal and settings.",
      repair: { parentCandidateId: candidate.id, reserved },
      expression,
      features: expressionFeatures(expression),
    }];
  });
}
