import { assessResearch, goodGrades } from "./evaluate.mjs";
import { compareTrain, studyTrainDaily } from "./component-study.mjs";
import { expressionFeatures } from "./hypotheses.mjs";

export function gradeCandidates(universe, history, references, account) {
  const submitted = new Set(account.filter(a => a.submitted).map(a => a.alphaId));
  const peers = references.filter(a => a.submitted && a.settings?.region === "USA" && a.settings.delay === 1);
  const local = history.filter(j => j.candidate.settings.universe === universe);
  const tried = new Set(local.map(j => j.candidate.gradeStudy?.parentId));
  const parents = local.filter(j => ["REJECTED","SUBMITTABLE"].includes(j.state) && j.alpha_id &&
    !submitted.has(j.alpha_id) && !tried.has(j.alpha_id) && !j.candidate.gradeStudy &&
    j.candidate.settings.region === "USA" && j.candidate.settings.delay === 1 &&
    !goodGrades.includes(j.result?.grade) && j.result?.training?.fitness >= 1 && j.result.training.sharpe >= 1.25 &&
    !j.result.failed?.some(f => ["SELF_CORRELATION","CONCENTRATED_WEIGHT"].includes(f.name)))
    .sort((a,b) => b.result.training.fitness - a.result.training.fitness);
  const out = [];
  for (const job of parents) {
    const daily = studyTrainDaily(job);
    if (!["DISTINCT","NO_REFERENCES"].includes(assessResearch(daily, peers, job.alpha_id).novelty)) continue;
    const audit = compareTrain(job, job);
    if (!audit || audit.folds.filter(f => f.parentSharpe > 0).length < 2) continue;
    const base = job.candidate;
    const config = { ...base.settings };
    const turnover = job.result.training.turnover;
    let experiment;
    if (Number.isFinite(turnover) && turnover > 0.125 && Number.isSafeInteger(config.decay)) {
      config.decay += 2;
      experiment = "Test whether slightly slower decay improves Fitness on a high-turnover parent.";
    } else if (["INDUSTRY","SECTOR","MARKET","NONE"].includes(config.neutralization)) {
      config.neutralization = "SUBINDUSTRY";
      experiment = "Test whether finer peer neutralization improves risk-adjusted returns.";
    } else continue;
    out.push({ id: ["grade-study", universe, job.alpha_id].join(":"), family: "grade-" + base.family,
      engine: "v2", gradeStudy: { parentId: job.alpha_id, trainFitness: job.result.training.fitness, trainDays: audit.days },
      expression: base.expression, features: base.features ?? expressionFeatures(base.expression), settings: config, experiment,
      thesis: base.thesis, risk: "Higher decay can reduce returns and finer groups can remove signal." });
  }
  return out;
}
