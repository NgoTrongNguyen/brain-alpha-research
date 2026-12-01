import { assessResearch, trainingPnl } from "./evaluate.mjs";
import { expressionFeatures, simulationIdentity } from "./hypotheses.mjs";

// Match only the positive two-leg additions produced by our generators. Other
// syntax needs its own model of what constitutes a removable component.
const leg = "((?:(?:[0-9]+(?:\\.[0-9]+)?)\\s*\\*\\s*)?([a-z_]\\w*))";
const addition = new RegExp(`\\badd\\(\\s*${leg}\\s*,\\s*${leg}\\s*,\\s*filter\\s*=\\s*true\\s*\\)`, "gi");

function removeLeg(expression) {
  const matches = [...expression.matchAll(addition)];
  if (matches.length !== 1 || matches[0][2] === matches[0][4]) return [];
  return [1, 3].map((index) => {
    const term = matches[0][index];
    const name = matches[0][index + 1];
    const code = expression.replace(addition, `(${term})`).trim().replace(/;+$/, "").split(";").map(s => s.trim());
    const out = [code.pop()];
    const identifiers = (s) => s.match(/\b[a-z_]\w*\b/gi) ?? [];
    const used = new Set(identifiers(out[0]));
    for (const line of code.reverse()) {
      const assignment = /^(\w+)\s*=\s*([\s\S]+)$/.exec(line);
      if (!assignment) return null;
      if (!used.has(assignment[1])) continue;
      for (const token of identifiers(assignment[2])) used.add(token);
      out.unshift(line);
    }
    return { name, expression: out.join(";\n") };
  }).filter(Boolean);
}

export function studyTrainDaily(job) {
  const result = job?.result;
  return result?.trainDaily?.length ? result.trainDaily : trainingPnl(result?.daily ?? [], result ?? {});
}

function sharpe(values) {
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((sum, x) => sum + (x - mean) ** 2, 0) / (values.length - 1);
  return variance > 0 ? Math.sqrt(252) * mean / Math.sqrt(variance) : null;
}

export function compareTrain(parent, variant) {
  const original = studyTrainDaily(parent);
  const changed = studyTrainDaily(variant);
  const lookup = new Map(changed.map(([end, start, pnl]) => [start + "/" + end, pnl]));
  const paired = original.filter(([end, start]) => lookup.has(start + "/" + end))
    .map(([end, start, pnl]) => [pnl, lookup.get(start + "/" + end)]);
  if (paired.length < Math.max(189, 0.8 * Math.max(original.length, changed.length))) return null;
  const folds = [];
  for (let i = 0; i < 3; i++) {
    const days = paired.slice(Math.floor(i * paired.length / 3), Math.floor((i + 1) * paired.length / 3));
    const base = sharpe(days.map(([x]) => x));
    const trial = sharpe(days.map(([, y]) => y));
    if (base === null || trial === null) return null;
    folds.push({ parentSharpe: base, variantSharpe: trial });
  }
  return { days: paired.length, folds };
}

export function componentStudies(universe, history, references) {
  const local = history.filter(j => j.candidate.settings.universe === universe);
  const completed = local.filter(j => j.alpha_id && ["SUBMITTABLE", "REJECTED"].includes(j.state));
  const key = c => JSON.stringify([simulationIdentity(c.expression, c.settings), c.settings.testPeriod,
    c.settings.nanHandling, c.settings.pasteurization, c.settings.unitHandling]);
  const observed = new Map(completed.map(j => [key(j.candidate), j]));
  const peers = references.filter(r => r.submitted && r.settings?.region === "USA" && r.settings.delay === 1);
  const parents = completed.filter(({ candidate, result }) => !candidate.componentStudy && !candidate.accountDraft && !candidate.adaptive && !candidate.floorStudy
    && result?.training?.fitness >= 0.8 && result.training.sharpe >= 1.2 && !candidate.family?.includes("+"))
    .sort((a, b) => b.result.training.fitness - a.result.training.fitness || a.id.localeCompare(b.id));
  const proposals = [], selected = [], comparisons = [];
  const families = new Set();
  for (const parent of parents) {
    const c = parent.candidate;
    if (families.has(c.family) || studyTrainDaily(parent).length < 189) continue;
    const controls = removeLeg(c.expression);
    if (controls.length !== 2) continue;
    families.add(c.family);
    const eligible = [];
    let parentWins = 0;
    for (const { name, expression } of controls) {
      const candidate = {
        id: `component:${parent.alpha_id}:${name}`, family: `component-${c.family}`,
        expression, settings: c.settings, features: expressionFeatures(expression), thesis: c.thesis,
        risk: c.risk, experiment: "Remove one leg and preserve the other operations and simulation settings.",
        componentStudy: { parentId: parent.alpha_id, retained: name },
      };
      const trial = observed.get(key(candidate));
      if (!trial) { proposals.push(candidate); continue; }
      const comparison = compareTrain(parent, trial);
      const passed = (job, gate) => job.result?.checks?.some(row => row.name === gate && row.result === "PASS");
      const changedGates = (from, to) => (from.result?.failed ?? []).map(row => row.name).filter(gate => passed(to, gate));
      comparisons.push({ parentId: parent.alpha_id, controlId: trial.alpha_id, retained: name, comparison,
        parentTrainFitness: parent.result.training.fitness, controlTrainFitness: trial.result?.training?.fitness ?? null,
        resolvedFailures: changedGates(parent, trial), newFailures: changedGates(trial, parent) });
      if (!comparison) continue;
      const wins = comparison.folds.filter(f => f.variantSharpe > f.parentSharpe && f.variantSharpe > 0).length;
      if (wins >= 2) eligible.push(trial);
      if (comparison.folds.filter(f => f.parentSharpe > f.variantSharpe && f.parentSharpe > 0).length >= 2) parentWins++;
    }
    if (parentWins === 2) eligible.unshift(parent);
    for (const job of eligible) {
      if (!(job.result.training?.sharpe >= 1.2 && job.result.training.fitness >= 0.8)
        || job.result.failed?.some(f => ["SELF_CORRELATION", "CONCENTRATED_WEIGHT"].includes(f.name))) continue;
      const daily = studyTrainDaily(job);
      const novelty = assessResearch(daily, peers, job.alpha_id);
      if (novelty.novelty !== "DISTINCT" && novelty.novelty !== "NO_REFERENCES") continue;
      selected.push({ trial: job, daily, origin: c.family });
      break;
    }
  }
  return { proposals, selected, comparisons };
}
