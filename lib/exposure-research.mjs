import { confirmationSetting } from "./discovery.mjs";
import { expressionFeatures } from "./hypotheses.mjs";

function optionComponents(candidate) {
  // These inputs are the paired legs emitted by the discovery and account repair paths.
  const names = candidate.discovery?.control === "profitability"
    ? { raw: "rq_base", primary: "rq_primary", secondary: "rq_secondary", mix: "rq_covered" }
    : candidate.accountRepair?.variant === "profitability"
      ? { raw: "rq_iv", primary: "rq_rank", secondary: "rq_broad", mix: "rq_option" } : null;
  if (!names) return null;
  const { raw, primary, secondary, mix } = names;
  const statements = candidate.expression.trim().split(";").map((statement) => statement.trim());
  const blend = statements.pop();
  if (blend !== `add(0.75 * ${mix}, 0.25 * ${secondary}, filter=true)`
    || !statements.includes(`${secondary} = group_rank(ts_backfill(ebitda / cap, 120), industry) - 0.5`)) return null;
  const component = statements.find((statement) => statement.startsWith(`${raw} = `));
  const maturity = /\bimplied_volatility_call_(30|120)\b/.exec(component ?? "")?.[1];
  if (!maturity || !statements.some((statement) => statement.startsWith(`${primary} = `))) return null;
  return { ...names, statements, maturity };
}

export function exposureCandidates(universe, history, screen) {
  const local = history.filter(({ candidate }) => candidate.settings.universe === universe);
  const groups = new Map();
  for (const job of local) {
    if (!confirmationSetting(job) || !(job.result.metrics?.fitness >= 0.85)) continue;
    const overlap = screen.closestByAlpha.get(job.alpha_id);
    const components = optionComponents(job.candidate);
    if (!overlap || !components) continue;
    const records = groups.get(overlap.referenceId) ?? [];
    records.push({ job, overlap, components });
    groups.set(overlap.referenceId, records);
  }
  const proposals = [];
  for (const records of groups.values()) {
    const maturities = new Set(records.map(({ components }) => components.maturity));
    if (maturities.size < 2) continue;
    records.sort((a, b) => b.job.result.training.fitness - a.job.result.training.fitness);
    for (const { job, overlap, components } of records) {
      const family = `option-exposure-${components.maturity}`;
      if (screen.blocked.has(family)) continue;
      const tried = local.filter(({ candidate }) => candidate.family === family);
      if (tried.length) {
        const [previous] = tried;
        const adjustment = tried.length === 1 && !screen.overlaps.has(previous.alpha_id)
          ? confirmationSetting(previous) : null;
        if (adjustment) {
          const base = previous.candidate;
          proposals.push({ ...base, id: `${base.id}:${adjustment}`,
            experiment: `Check a single ${adjustment} change after evaluating the residual option signal.`,
            settings: { ...base.settings, ...(adjustment === "decay"
              ? { decay: base.settings.decay + 3 } : { neutralization: "SUBINDUSTRY" }) },
          });
        }
        continue;
      }
      const { raw, primary, secondary, mix, statements } = components;
      const setup = statements.filter((statement) => !statement.startsWith(`${mix} = `)).join(";\n");
      const expression = `${setup};
rq_value_group = densify(bucket(rank(${secondary}), range="0,1,0.2"));
rq_iv_residual = group_neutralize(${primary}, rq_value_group);
rq_observed = if_else(is_nan(${raw}), 0, if_else(is_nan(rq_iv_residual), 0, rq_iv_residual));
rq_coverage = group_rank(-ts_std_dev(returns, 63), industry) - 0.5;
rq_signal = add(0.75 * rq_observed, 0.25 * rq_coverage, filter=true);
if_else(is_nan(${secondary}), rq_coverage, group_neutralize(rq_signal, rq_value_group))`;
      proposals.push({
        id: `${family}:${universe}:profitability-neutralized`,
        family,
        thesis: "Measure option demand within similar profitability groups and use a broader defensive score for coverage.",
        risk: "The original edge may come from profitability, and the residual may be too weak to stand alone.",
        experiment: "Replace the direct profitability exposure with within-group neutralization and retest on BRAIN.",
        exposureRepair: { parentAlphaId: job.alpha_id, referenceId: overlap.referenceId, trainCorrelation: overlap.correlation },
        expression,
        features: expressionFeatures(expression),
        settings: job.candidate.settings,
      });
    }
  }
  return proposals;
}
