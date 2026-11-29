import { assessResearch } from "./evaluate.mjs";
import { compareTrain, studyTrainDaily } from "./component-study.mjs";
import { expressionFeatures } from "./hypotheses.mjs";

export function adaptiveCandidates(universe, history, references) {
  const local = history.filter(j => j.candidate.settings.universe === universe);
  const peers = references.filter(r => r.submitted && r.settings?.region === "USA" && r.settings.delay === 1);
  const parents = local.filter(({ candidate, alpha_id, result, state }) => alpha_id && ["REJECTED", "SUBMITTABLE"].includes(state) && !candidate.adaptive
    && (candidate.componentStudy || candidate.fieldStudy || candidate.signalRepair)
    && result?.training?.fitness >= 0.7 && result.training.sharpe >= 1.15
    && !result.failed?.some(f => ["SELF_CORRELATION", "CONCENTRATED_WEIGHT"].includes(f.name)));
  parents.sort((a,b) => b.result.training.fitness - a.result.training.fitness || a.id.localeCompare(b.id));
  const chosen = new Set();
  const out = [];
  for (const parent of parents) {
    const base = parent.candidate;
    const family = `adaptive-${base.family}`;
    if (chosen.has(family)) continue;
    const daily = studyTrainDaily(parent);
    const audit = compareTrain(parent, parent);
    if (!audit || audit.folds.filter(f => f.parentSharpe > 0).length < 2) continue;
    const novelty = assessResearch(daily, peers, parent.alpha_id);
    if (!["DISTINCT", "NO_REFERENCES"].includes(novelty.novelty)) continue;
    chosen.add(family);
    const tried = local.filter(j => j.candidate.family === family);
    if (tried.some(j => j.state !== "REJECTED" || j.result?.failed?.some(f => f.name === "SELF_CORRELATION"))) continue;
    let stage = "adaptive-horizon";
    if (tried.length) {
      const first = tried.find(j => j.candidate.adaptive?.parentId === parent.alpha_id && j.candidate.adaptive.stage === "adaptive-horizon");
      const comparison = first && compareTrain(parent, first);
      if (tried.length !== 1 || !comparison || !(first.result.training?.fitness >= parent.result.training.fitness)
        || comparison.folds.filter(f => f.variantSharpe > 0 && f.variantSharpe > f.parentSharpe).length < 2) continue;
      const firstDaily = studyTrainDaily(first);
      if (!["DISTINCT", "NO_REFERENCES"].includes(assessResearch(firstDaily, peers, first.alpha_id).novelty)) continue;
      stage = "liquidity-neutral";
    }
    const parts = base.expression.trim().replace(/;+$/, "").split(";").map(x => x.trim());
    const value = parts.pop();
    if (!value || /\bax_\w+/i.test(base.expression)) continue;
    // Keep the original signed score. The slow estimate gets more weight on
    // stocks with unusually high realized volatility relative to their own history.
    const expression = [...parts, `ax_source = ${value}`,
      "ax_fast = ts_mean(ax_source, 3)", "ax_slow = ts_mean(ax_source, 15)",
      "ax_vol = ts_std_dev(returns, 10)", "ax_risk = ts_rank(ax_vol, 63)",
      "ax_weight = if_else(is_nan(ax_risk), 0.5, 0.25 + 0.5 * ax_risk)",
      "ax_estimate = (1 - ax_weight) * ax_fast + ax_weight * ax_slow",
      stage === "adaptive-horizon" ? "ax_estimate" :
        'group_neutralize(ax_estimate, densify(bucket(rank(adv20 * close), range="0,1,0.2")))'].join(";\n");
    out.push({ id: [family, universe, parent.alpha_id, stage].join(":"), family, expression,
      features: expressionFeatures(expression), settings: base.settings,
      adaptive: { parentId: parent.alpha_id, stage, trainDays: audit.days, highestAbsCorrelation: novelty.closest ? Math.abs(novelty.closest.correlation) : null },
      thesis: base.thesis, risk: "Slower filtering can erase short-lived information or delay a reversal.",
      experiment: stage === "adaptive-horizon" ? "Compare a volatility-dependent fast/slow filter with the measured source."
        : "Add a liquidity exposure control after improvement on aligned training windows." });
  }
  return out;
}
