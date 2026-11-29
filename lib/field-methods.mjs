// Each transform returns the same units as its input, including the variants
// that remove a time-series level. X, W and L are expression placeholders.
export const objectives = {
  LOW_SHARPE: ["Sharpe", "increase"],
  LOW_FITNESS: ["Fitness", "increase"],
  HIGH_TURNOVER: ["Turnover", "decrease"],
  LOW_TURNOVER: ["Turnover", "increase"],
  CONCENTRATED_WEIGHT: ["Maximum stock weight", "decrease"],
  LOW_SUB_UNIVERSE_SHARPE: ["Sub-universe Sharpe", "increase"],
  SELF_CORRELATION: ["Self-correlation", "decrease"],
};

const smooth = ["HIGH_TURNOVER", "LOW_FITNESS", "LOW_SHARPE"];
const react = ["LOW_TURNOVER", "LOW_SHARPE", "SELF_CORRELATION"];
const robust = ["CONCENTRATED_WEIGHT", "LOW_SUB_UNIVERSE_SHARPE", "LOW_SHARPE"];
const distinct = ["SELF_CORRELATION", "LOW_SUB_UNIVERSE_SHARPE", "LOW_TURNOVER"];
const transforms = [
  ["mean", smooth, "ts_mean(X, W)"],
  ["linear-decay", smooth, "ts_decay_linear(X, W)"],
  ["median", robust, "ts_median(X, W)"],
  ["midrange", smooth, "(ts_max(X, W) + ts_min(X, W)) / 2"],
  ["two-horizon-mean", smooth, "(ts_mean(X, W) + ts_mean(X, L)) / 2"],
  ["median-of-means", robust, "ts_median(ts_mean(X, W), W)"],
  ["smoothed-median", robust, "ts_decay_linear(ts_median(X, W), W)"],
  ["mean-of-filled", smooth, "ts_mean(ts_backfill(X, W), W)"],
  ["filled-median", robust, "ts_median(ts_backfill(X, W), W)"],
  ["upper-tail-cap", robust, "min(X, ts_mean(X, W) + ts_std_dev(X, W))"],
  ["lower-tail-floor", robust, "max(X, ts_mean(X, W) - ts_std_dev(X, W))"],
  ["two-sided-clip", robust, "min(max(X, ts_mean(X, W) - ts_std_dev(X, W)), ts_mean(X, W) + ts_std_dev(X, W))"],
  ["lagged-change", react, "ts_delta(X, W)"],
  ["mean-surprise", react, "X - ts_mean(X, W)"],
  ["median-surprise", distinct, "X - ts_median(X, W)"],
  ["trend-spread", distinct, "ts_mean(X, W) - ts_mean(X, L)"],
  ["range-displacement", distinct, "X - (ts_max(X, W) + ts_min(X, W)) / 2"],
  ["change-acceleration", react, "ts_delta(ts_delta(X, W), W)"],
  ["trend-projection", react, "X + ts_delta(ts_mean(X, W), W)"],
  ["decay-surprise", distinct, "X - ts_decay_linear(X, W)"],
  ["smooth-change", distinct, "ts_decay_linear(ts_delta(X, W), W)"],
  ["trend-persistence", smooth, "ts_mean(X, W) * abs(ts_mean(sign(ts_delta(X, 1)), W))"],
  ["tail-discount", robust, "X / (1 + abs(ts_rank(X, W) - 0.5))"],
  ["industry-residual", distinct, "group_neutralize(ts_mean(X, W), industry)"],
  ["volatility-discount", robust, "X / (1 + ts_rank(ts_std_dev(X, W), L))"],
];

const additionalTransforms = [
  // Filter isolated prints, or change the speed of adjustment when the
  // recent dispersion, coverage or trading volume changes.
  ["lagged-baseline", smooth, "ts_mean(ts_delay(X, 1), W)"],
  ["double-linear-filter", smooth, "ts_decay_linear(ts_decay_linear(X, W), W)"],
  ["noise-adaptive-mean", smooth, "if_else(ts_std_dev(X, W) > ts_std_dev(X, L), ts_mean(X, L), ts_mean(X, W))"],
  ["large-move-filter", smooth, "if_else(abs(ts_delta(X, 1)) > ts_std_dev(X, W), ts_delay(X, 1), X)"],
  ["coverage-adaptive-mean", smooth, "if_else(ts_mean(is_nan(X), W) > 0.2, ts_backfill(X, W), ts_mean(X, W))"],
  ["volume-weighted-mean", smooth, "ts_mean(X * rank(volume), W) / max(ts_mean(rank(volume), W), 0.01)"],
  ["deadband-baseline", smooth, "if_else(abs(X - ts_mean(X, W)) < ts_std_dev(X, W), ts_mean(X, W), X)"],

  // Use time-series or peer information to reduce the influence of extremes
  // while keeping the field's original physical units.
  ["historical-center-shrink", robust, "ts_mean(X, W) + (X - ts_mean(X, W)) / (1 + abs(ts_zscore(X, W)))"],
  ["peer-tail-shrink", robust, "X / (1 + 2 * abs(group_rank(X, industry) - 0.5) * ts_rank(abs(X), W))"],
  ["peer-dispersion-shrink", robust, "X / (1 + group_rank(ts_std_dev(X, W), industry))"],
  ["sparse-peer-shrink", robust, "ts_backfill(X, W) / (1 + group_rank(ts_mean(is_nan(X), W), industry))"],
  ["unusual-jump-clip", robust, "ts_delay(X, 1) + min(max(ts_delta(X, 1), -ts_std_dev(X, W)), ts_std_dev(X, W))"],
  ["scale-rank-reconstruction", robust, "ts_mean(X, W) + (2 * ts_rank(X, W) - 1) * ts_std_dev(X, W)"],

  // Compare changes at distinct horizons or retain only confirmed moves.
  ["prior-window-break", react, "X - ts_delay(ts_mean(X, W), W)"],
  ["trend-agreement-change", react, "if_else(ts_delta(X, 1) * ts_delta(X, W) > 0, ts_delta(X, W), 0 * X)"],
  ["fast-trend-extrapolation", react, "X + ts_decay_linear(ts_delta(X, 1), W)"],
  ["rank-weighted-change", react, "ts_delta(X, W) * abs(2 * ts_rank(X, W) - 1)"],
  ["change-in-noise", react, "sign(ts_delta(X, W)) * (ts_std_dev(X, W) - ts_std_dev(X, L))"],
  ["breakout-distance", react, "sign(X - ts_delay(X, W)) * max(abs(X - ts_delay(X, W)) - ts_std_dev(X, W), 0 * X)"],

  // Remove a different reference level or condition the innovation on peers.
  ["industry-change-residual", distinct, "group_neutralize(ts_delta(X, W), industry)"],
  ["relative-change-persistence", distinct, "ts_mean(group_neutralize(ts_delta(X, 1), industry), W)"],
  ["peer-regime-reversal", distinct, "group_neutralize(X, industry) * (1 - 2 * ts_rank(X, W))"],
  ["delayed-peer-innovation", distinct, "group_neutralize(X, industry) - ts_delay(group_neutralize(X, industry), W)"],
  ["long-baseline-reversal", distinct, "ts_mean(X, L) - ts_decay_linear(X, W)"],
  ["asymmetric-change-balance", distinct, "ts_mean(max(ts_delta(X, 1), 0 * X), W) + ts_mean(min(ts_delta(X, 1), 0 * X), L)"],
];

// Apply each transform unconditionally or according to a different observable
// state. Outside a conditional regime the original field is preserved.
const applications = [
  ["all", "Y"],
  ["blend", "(X + Y) / 2"],
  ["high-volume", "if_else(volume > adv20, Y, X)"],
  ["low-volume", "if_else(volume < adv20, Y, X)"],
  ["high-volatility", "if_else(ts_rank(ts_std_dev(returns, W), L) > 0.7, Y, X)"],
  ["low-volatility", "if_else(ts_rank(ts_std_dev(returns, W), L) < 0.3, Y, X)"],
  ["stock-up", "if_else(ts_mean(returns, W) > 0, Y, X)"],
  ["field-reversal", "if_else(sign(ts_delta(X, 1)) * sign(ts_delta(X, W)) < 0, Y, X)"],
  ["liquid-peers", "if_else(group_rank(adv20 * close, industry) > 0.5, Y, X)"],
  ["quiet-field", "if_else(ts_rank(abs(ts_delta(X, 1)), L) < 0.5, Y, X)"],
];

const expand = entries => entries.flatMap(([transform, gates, formula]) =>
  applications.map(([application, rule]) => ({
    id: [transform, application].join("."), transform, application, gates, formula, rule,
  })));
const batches = [expand(transforms), expand(additionalTransforms)];
export const fieldMethods = batches.flat();

// Enumerate all eligible structures at the first horizon before spending an
// extra horizon on any of them. Each profile is runnable before login.
const horizons = {
  LOW_SHARPE: [10, 21, 5, 42, 63, 15],
  LOW_FITNESS: [10, 21, 42, 5, 63, 15],
  HIGH_TURNOVER: [10, 21, 42, 63, 84, 126],
  LOW_TURNOVER: [3, 5, 8, 10, 15, 21],
  CONCENTRATED_WEIGHT: [10, 21, 42, 5, 63, 84],
  LOW_SUB_UNIVERSE_SHARPE: [21, 10, 42, 63, 5, 84],
  SELF_CORRELATION: [10, 21, 5, 42, 63, 84],
};
export const profilesByGate = new Map(Object.entries(horizons).map(([gate, windows]) => {
  const profiles = batches.flatMap(batch => {
    const eligible = batch.filter(m => m.gates.includes(gate));
    return windows.flatMap(window => eligible.map(method => ({
      id: [gate, method.id, window].join(":"), gate, method, window,
    }))).slice(0, 250);
  });
  return [gate, profiles];
}));
