import { assessResearch } from "./evaluate.mjs";
import { compareTrain, studyTrainDaily } from "./component-study.mjs";
import { canonicalSignal, expressionFeatures } from "./hypotheses.mjs";

export const floorPolicy = "stable-train-v1";

function trainingEvidence(job, peers) {
  const train = job.result?.training;
  if (!(train?.sharpe >= 1.35 && train.fitness >= 1)
    || job.result.failed?.some(({ name }) => ["SELF_CORRELATION", "CONCENTRATED_WEIGHT"].includes(name))) return null;
  const daily = studyTrainDaily(job);
  if (daily.length < 252) return null;
  const audit = compareTrain(job, job);
  const sharpes = audit?.folds.map(({ parentSharpe }) => parentSharpe);
  if (!sharpes || Math.min(...sharpes) < 0.5 || sharpes.at(-1) < 0.8) return null;
  const { novelty, closest } = assessResearch(daily, peers, job.alpha_id);
  const correlation = closest ? Math.abs(closest.correlation) : null;
  if (novelty !== "DISTINCT" && novelty !== "NO_REFERENCES") return null;
  if (correlation !== null && correlation > 0.65) return null;
  return { fitness: train.fitness, trainDays: daily.length, minFoldSharpe: Math.min(...sharpes),
    recentFoldSharpe: sharpes.at(-1), highestAbsCorrelation: correlation };
}

function supportsFollowUp(parent, trial, peers) {
  if (trial.state !== "REJECTED" || !trial.alpha_id || !trainingEvidence(trial, peers)) return false;
  const old = parent.result.training, next = trial.result.training;
  if (!(next.fitness >= old.fitness + 0.05 && next.sharpe >= old.sharpe - 0.05)) return false;
  const folds = compareTrain(parent, trial)?.folds;
  return folds && folds.filter(f => f.variantSharpe > f.parentSharpe).length >= 2
    && Math.min(...folds.map(f => f.variantSharpe)) >= Math.min(...folds.map(f => f.parentSharpe)) - 0.1;
}

function variant(job, method) {
  const { expression } = job.candidate;
  // Keep existing assignments and replace only the returned signal.
  const source = expression.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    match => match.startsWith("/") ? " " : match).trim().replace(/;+\s*$/, "");
  const separator = [...source.matchAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|;/g)].findLast(match => match[0] === ";");
  const split = separator ? separator.index + 1 : 0;
  const value = source.slice(split).trim();
  const setup = source.slice(0, split).trim();
  if (!value || /\bfx_(?:risk|liquidity)\b/.test(source)) return null;
  if (method === "turnover") {
    const days = job.result.training.turnover > 0.35 ? 6 : 3;
    return [setup, "ts_decay_linear((" + value + "), " + days + ")"].filter(Boolean).join("\n");
  }
  if (method === "liquidity") {
    return [setup, 'fx_liquidity = densify(bucket(rank(adv20 * close), range="0,1,0.2"));',
      "group_neutralize((" + value + "), fx_liquidity)"].filter(Boolean).join("\n");
  }
  return [setup, "fx_risk = group_rank(ts_std_dev(returns, 21), industry);",
    "(" + value + ") * if_else(is_nan(fx_risk), 1, 1.25 - 0.5 * fx_risk)"].filter(Boolean).join("\n");
}

export function floorCandidates(universe, history, references, issue) {
  const peers = references.filter(a => a.submitted && a.settings?.region === "USA" && a.settings.delay === 1);
  const submitted = new Set(peers.map(a => a.alphaId));
  const local = history.filter(j => j.candidate.settings.universe === universe);
  const trials = Map.groupBy(local.filter(j => j.candidate.floorStudy), j => j.candidate.floorStudy.rootFamily);
  const parents = local.filter(j => j.alpha_id && !submitted.has(j.alpha_id) && !j.candidate.floorStudy
    && ["REJECTED", "SUBMITTABLE"].includes(j.state)
    && j.candidate.settings.region === "USA" && j.candidate.settings.delay === 1)
    .map(job => ({ job, evidence: trainingEvidence(job, peers) })).filter(row => row.evidence)
    .sort((a,b) => b.evidence.minFoldSharpe - a.evidence.minFoldSharpe || b.evidence.fitness - a.evidence.fitness);
  const usedFamilies = new Set(), usedSignals = new Set(), out = [];
  for (const { job, evidence } of parents) {
    const rootFamily = job.candidate.family.replace(/^(?:grade-|field-tune-|adaptive-|component-)+/, "");
    const signal = canonicalSignal(job.candidate.expression);
    if (usedFamilies.has(rootFamily) || usedSignals.has(signal)) continue;
    const prior = trials.get(rootFamily) ?? [];
    if (prior.length > 1 || (prior.length && (prior[0].candidate.floorStudy.rootId !== job.alpha_id
      || submitted.has(prior[0].alpha_id) || !supportsFollowUp(job, prior[0], peers)))) continue;
    const parent = prior[0] ?? job;
    // Only add finer neutralization after a matched Train improvement.
    const recent = parent.result.training;
    const method = prior.length ? "neutralization" : recent.turnover > 0.18 ? "turnover"
      : job.result.failed?.some(f => f.name === "LOW_SUB_UNIVERSE_SHARPE") ? "liquidity" : "risk";
    const base = parent.candidate;
    if (method === "neutralization" && !["NONE", "MARKET", "SECTOR", "INDUSTRY"].includes(base.settings.neutralization)) continue;
    const expression = method === "neutralization" ? base.expression : variant(parent, method);
    if (!expression || issue(expression)) continue;
    const settings = method === "neutralization" ? { ...base.settings, neutralization: "SUBINDUSTRY" } : base.settings;
    const stage = prior.length + 1;
    out.push({ id: ["floor", universe, job.alpha_id, stage, method].join(":"), family: "floor-" + rootFamily,
      engine: "v2", expression, settings, features: expressionFeatures(expression),
      floorStudy: { rootId: job.alpha_id, rootFamily, parentId: parent.alpha_id, stage, method, ...evidence },
      thesis: base.thesis, experiment: "On a stable Train signal, test " + method + " as a single change.",
      risk: "A local Train improvement can disappear in the Test period." });
    usedFamilies.add(rootFamily);
    usedSignals.add(signal);
  }
  return out;
}

export function prioritizeFloor(ordered, history, universe) {
  const last = history.filter(j => j.candidate.floorPolicy === floorPolicy && j.candidate.settings.universe === universe)
    .toSorted((a,b) => b.updated_at - a.updated_at).slice(0, 3);
  if (last.length !== 3 || !last.every(j => j.candidate.floorStudy)) return ordered;
  const exploration = ordered.findIndex(p => p.candidate.discovery?.stage === "probe" || p.candidate.fieldStudy);
  if (exploration < 1) return ordered;
  return [ordered[exploration], ...ordered.slice(0, exploration), ...ordered.slice(exploration + 1)];
}
