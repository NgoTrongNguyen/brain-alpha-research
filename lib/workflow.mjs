import { setTimeout as wait } from "node:timers/promises";
import { accountRepairs, nextAccountDraft } from "./account-research.mjs";
import { BrainError, BrainNetworkError } from "./brain.mjs";
import { adaptiveCandidates } from "./adaptive-signal.mjs";
import { gradeCandidates } from "./grade-research.mjs";
import { fieldCandidates, orderFieldStudies } from "./field-research.mjs";
import { fieldTuningCandidates } from "./field-tuning.mjs";
import { floorCandidates, floorPolicy, prioritizeFloor } from "./floor-research.mjs";
import { fitOperatorBudget, operatorProfiles, orderByOperatorBudget, tagOperatorBudget } from "./operator-budget.mjs";
import { componentStudies } from "./component-study.mjs";
import { discoveryCandidates } from "./discovery.mjs";
import { assessResearch, dailyPnl, evaluate, trainingPnl, validateAlpha } from "./evaluate.mjs";
import { followUpCandidates, repairCandidates, tuneCandidates } from "./experiments.mjs";
import { exposureCandidates } from "./exposure-research.mjs";
import { expressionFeatures, normalizedExpression, rankCandidates, settings, simulationIdentity } from "./hypotheses.mjs";
import { blockedBlendLegs, simulationRules } from "./simulation-rules.mjs";
import { currentPolicy, rankedModelV2 } from "./model-v2.mjs";
import { screenResearch } from "./research-screen.mjs";
import { searchCandidates } from "./search.mjs";
import { signalRepairs } from "./signal-research.mjs";
import { advanceAutoSubmit } from "./submission.mjs";

function scopedSignal(expression, prefix) {
  const statements = expression.trim().replace(/;+$/, "").split(";").map((part) => part.trim());
  const value = statements.pop();
  const names = new Map();
  for (const statement of statements) {
    const match = /^([a-z_]\w*)\s*=/i.exec(statement);
    if (!match) return null;
    names.set(match[1], prefix + match[1]);
  }
  const rewrite = (part) => part.replace(/\b[a-z_]\w*\b/gi, (word) => names.get(word) ?? word);
  return { setup: statements.map((statement) => `${rewrite(statement)};`), value: rewrite(value) };
}

function blend(left, right, correlation, trainingOnly) {
  const [first, second] = [left.candidate, right.candidate].sort((a, b) => a.id.localeCompare(b.id));
  const a = scopedSignal(first.expression, "a_leg_");
  const b = scopedSignal(second.expression, "b_leg_");
  if (!a || !b) return null;
  const expression = [...a.setup, ...b.setup, `add(
    0.50 * (rank(${a.value}) - 0.5),
    0.50 * (rank(${b.value}) - 0.5),
    filter=true
)`].join("\n");
  const id = [first.id, second.id].join("+");
  return {
    id: trainingOnly ? `train-blend:${id}` : id,
    engine: trainingOnly || first.engine === "v2" || second.engine === "v2" ? "v2" : undefined,
    family: `${first.family}+${second.family}`,
    thesis: `${first.thesis} ${second.thesis}`,
    risk: "The combined Alpha can inherit either parent's exposures. Recheck local and BRAIN correlation.",
    source: [first.source, second.source],
    parentCorrelation: correlation,
    ...(trainingOnly ? { blendLegs: [first.id, second.id] } : {}),
    experiment: trainingOnly
      ? "Blend two promising components with low PnL correlation on aligned Train dates, then test the combined Alpha."
      : "Combine two economically different, stable signals with low observed daily PnL correlation.",
    expression,
    features: expressionFeatures(expression),
    settings: {
      ...first.settings,
      decay: Math.max(first.settings.decay, second.settings.decay),
      neutralization: "INDUSTRY",
    },
  };
}

export function plan(store, universe, engine = "v2", goodOnly = false, complexity, { ready = [], inFlight } = {}) {
  const history = store.history();
  const issue = simulationRules(history, settings);
  const blockedLegs = blockedBlendLegs(history, universe);
  const screening = engine === "v2";
  const engineHistory = screening ? history : history.filter(({ candidate }) =>
    candidate.engine !== "v2" && !candidate.discovery && !candidate.exposureRepair && !candidate.signalRepair && !candidate.componentStudy && !candidate.adaptive && !candidate.fieldStudy);
  const references = store.references();
  const account = store.accountAlphas();
  const screen = screening ? screenResearch(universe, history, references) : null;
  const archive = store.reviewArchive(references);
  const standalone = archive.filter(({ candidate, result }) =>
    !candidate.accountDraft && !candidate.discovery && !candidate.exposureRepair && !candidate.signalRepair && !candidate.componentStudy && !candidate.adaptive && !candidate.fieldStudy
    && candidate.engine !== "v2" && candidate.settings.universe === universe
    && !candidate.family.includes("+")
    && result.research.consistent && result.holdout?.sharpe > 0 && !result.warnings.length);
  const combinations = [];
  for (const [index, left] of standalone.entries()) {
    for (const right of standalone.slice(index + 1)) {
      if (left.candidate.family === right.candidate.family) continue;
      const { closest } = assessResearch(left.result.daily, [
        { alphaId: right.alpha_id, daily: right.result.daily },
      ], left.alpha_id);
      if (!closest || Math.abs(closest.correlation) > 0.35) continue;
      const proposal = blend(left, right, closest.correlation, false);
      if (proposal) combinations.push(proposal);
    }
  }
  const trainBlends = [];
  const study = screening ? componentStudies(universe, history, references) : { proposals: [], selected: [] };
  const studiedBlends = [];
  for (const [index, left] of study.selected.entries()) {
    for (const right of study.selected.slice(index + 1)) {
      if (left.origin === right.origin || left.trial.alpha_id === right.trial.alpha_id) continue;
      const { closest } = assessResearch(left.daily, [{ alphaId: right.trial.alpha_id, daily: right.daily }], left.trial.alpha_id);
      if (!closest || Math.abs(closest.correlation) > 0.35) continue;
      const proposal = blend(left.trial, right.trial, closest.correlation, true);
      if (proposal) studiedBlends.push({ ...proposal, studyParents: [left.trial.alpha_id, right.trial.alpha_id] });
    }
  }
  if (screening) {
    const promising = [...archive, ...history.filter(({ state }) => state === "REJECTED")]
      .filter(({ alpha_id: alphaId, candidate, result }) =>
        (candidate.fieldStudy || candidate.adaptive || candidate.discovery || candidate.exposureRepair || candidate.signalRepair || candidate.engine === "v2")
        && candidate.settings.universe === universe && !candidate.floorStudy
        && !candidate.family.includes("+") && !screen.blocked.has(candidate.family) && !screen.overlaps.has(alphaId)
        && result?.training?.sharpe >= 1.2 && result.training.fitness >= 0.75
        && !result.failed?.some(({ name }) => ["SELF_CORRELATION", "CONCENTRATED_WEIGHT"].includes(name)))
      .sort((left, right) => right.result.training.fitness - left.result.training.fitness);
    const byFamily = new Map();
    for (const trial of promising) {
      if (byFamily.has(trial.candidate.family)) continue;
      const daily = trial.result.trainDaily ?? trainingPnl(trial.result.daily ?? [], trial.result);
      if (daily.length >= 126) byFamily.set(trial.candidate.family, { trial, daily });
    }
    const legs = [...byFamily.values()];
    for (const [index, left] of legs.entries()) {
      for (const right of legs.slice(index + 1)) {
        const { closest } = assessResearch(left.daily,
          [{ alphaId: right.trial.alpha_id, daily: right.daily }], left.trial.alpha_id);
        if (!closest || Math.abs(closest.correlation) > 0.35) continue;
        const proposal = blend(left.trial, right.trial, closest.correlation, true);
        if (proposal) trainBlends.push(proposal);
      }
    }
  }
  const catalog = new Map(references.map((alpha) => [alpha.alphaId, alpha]));
  for (const alpha of account) {
    if (alpha.expression && alpha.settings?.region === "USA" && alpha.settings.delay === 1) {
      catalog.set(alpha.alphaId, alpha);
    }
  }
  const known = [...catalog.values()];
  const fieldPool = screening ? fieldCandidates(universe, account, history, store.fieldCatalog(universe), screen) : [];
  const fieldStudies = orderFieldStudies(rankCandidates(fieldPool, history, known), history, universe);
  const discovery = screening ? rankCandidates(discoveryCandidates(universe, history, account, screen), history, known)
    .sort((a, b) => Number(b.candidate.discovery.stage === "confirmation") - Number(a.candidate.discovery.stage === "confirmation")
      || a.attempts - b.attempts
      || a.candidate.discovery.domainTrials - b.candidate.discovery.domainTrials
      || b.priority - a.priority) : [];
  const fallback = searchCandidates(universe, engineHistory, known)
    .filter((candidate) => !screen || screen.allowFallback(candidate));
  const generated = rankCandidates(fallback, history, references)
    .sort((left, right) =>
      (right.priority + (right.candidate.search.parentAlphaId ? 0.2 : 0))
      - (left.priority + (left.candidate.search.parentAlphaId ? 0.2 : 0)));
  const byFamily = new Map();
  const alternatives = [];
  for (const proposal of generated) {
    const family = proposal.candidate.family;
    if (byFamily.has(family)) alternatives.push(proposal);
    else byFamily.set(family, proposal);
  }
  const gradeStudies = screening ? rankCandidates(gradeCandidates(universe, history, references, account), history, known) : [];
  const ordered = [
    ...(screening ? rankCandidates(floorCandidates(universe, history, references, issue), history, known)
      .sort((a,b) => b.candidate.floorStudy.minFoldSharpe - a.candidate.floorStudy.minFoldSharpe || b.priority - a.priority) : []),
    ...(goodOnly ? gradeStudies : []),
    ...rankCandidates(studiedBlends, history, known),
    ...rankCandidates(screening ? adaptiveCandidates(universe, history, references) : [], history, known),
    ...(goodOnly ? [] : gradeStudies),
    ...rankCandidates(study.proposals, history, known),
    ...rankCandidates(followUpCandidates(universe, engineHistory), history, known),
    ...rankCandidates(repairCandidates(universe, engineHistory), history, known),
    ...rankCandidates(screening ? signalRepairs(universe, account, history, screen) : [], history, known),
    ...rankCandidates(trainBlends, history, known),
    ...rankCandidates(screening ? exposureCandidates(universe, history, screen) : [], history, known),
    ...rankCandidates(screening ? fieldTuningCandidates(universe, history, account, screen, issue, operatorProfiles[complexity]?.max)
      : [], history, known),
    ...rankCandidates(screening ? [] : accountRepairs(universe, account, engineHistory), history, known),
    ...(screening ? rankedModelV2(universe, history, account, known, references, screen.blocked) : []),
    ...rankCandidates([...tuneCandidates(universe, engineHistory, account), ...combinations], history, known),
    ...discovery,
    ...byFamily.values(),
    ...alternatives,
    ...fieldStudies,
  ];
  const unique = new Set();
  const valid = ordered.filter(({ candidate }) => {
    if (screen?.blocked.has(candidate.family) || candidate.blendLegs?.some(leg => blockedLegs.has(leg))
      || issue(candidate.expression)) return false;
    const identity = simulationIdentity(candidate.expression, candidate.settings);
    if (unique.has(identity)) return false;
    unique.add(identity);
    return true;
  });
  const prioritized = screening ? prioritizeFloor(valid, history, universe).map(proposal => ({
    ...proposal, candidate: { ...proposal.candidate, policy: currentPolicy, floorPolicy },
  })) : valid;
  if (!complexity) return prioritized;
  const choices = [...ready.map(job => ({ candidate: job.candidate, job })), ...prioritized];
  if (inFlight?.size) choices.sort((a,b) => Number(inFlight.has(a.candidate.family)) - Number(inFlight.has(b.candidate.family)));
  return orderByOperatorBudget(choices, history, universe, complexity);
}

function recoverLostStarts(store, seen, report) {
  const history = store.history();
  const waiting = history.filter(job => job.state === "NEEDS_REVIEW" && !job.alpha_id && !job.simulation_url
    && (job.result?.network === true || job.result?.message === "fetch failed"));
  if (!waiting.length) return;
  const tracked = new Set(history.map(job => job.alpha_id).filter(Boolean));
  const drafts = store.accountAlphas().filter(alpha => seen.has(alpha.alphaId) && !tracked.has(alpha.alphaId)
    && !alpha.submitted && alpha.status === "UNSUBMITTED" && alpha.expression && alpha.settings
    && Number.isFinite(Date.parse(alpha.dateCreated)));
  const candidates = waiting.flatMap(job => {
    const earliest = job.result?.attemptedAt ? job.result.attemptedAt - 5000 : job.updated_at - 60_000;
    const matches = drafts.filter(alpha => {
      if (Date.parse(alpha.dateCreated) < earliest || normalizedExpression(alpha.expression) !== normalizedExpression(job.candidate.expression)
        || simulationIdentity(alpha.expression, alpha.settings) !==
          simulationIdentity(job.candidate.expression, job.candidate.settings)) return false;
      const keys = ["instrumentType", "language", "testPeriod", "nanHandling", "unitHandling", "pasteurization"];
      if (keys.some(key => job.candidate.settings[key] !== alpha.settings[key])) return false;
      return true;
    });
    return matches.map(alpha => ({ job, alpha, unique: matches.length === 1 }));
  });
  const byAlpha = Map.groupBy(candidates, match => match.alpha.alphaId);
  for (const matches of byAlpha.values()) {
    if (matches.length !== 1 || !matches[0].unique) continue;
    const { job, alpha } = matches[0];
    if (store.update(job, "CHECKING", { alphaId: alpha.alphaId, retryAt: 0, result: null })) {
      report(job.id + " · đã tìm lại mô phỏng trên BRAIN · " + alpha.alphaId);
    }
  }
}

export async function syncAccount(store, brain, signal, goodOnly = false, report = () => {}) {
  const existing = new Map(store.references().map((reference) => [reference.alphaId, reference]));
  const archived = new Set(store.history().filter(j => j.state === "SUBMITTABLE").map(j => j.alpha_id));
  const seen = new Set();
  const totals = { total: 0, submitted: 0, unsubmitted: 0 };
  for await (const entry of brain.accountAlphas()) {
    if (signal?.aborted) break;
    if (typeof entry?.id !== "string" || seen.has(entry.id)) continue;
    seen.add(entry.id);
    const active = Boolean(entry.dateSubmitted) || ["ACTIVE", "DECOMMISSIONED"].includes(entry.status);
    let detail = null;
    if (entry.type === "REGULAR" && (!entry.regular?.code || (active && !entry.os) || (goodOnly && archived.has(entry.id) && !entry.grade))) {
      try { detail = await brain.alpha(entry.id); }
      catch (error) {
        if (!entry.regular?.code || !(error instanceof BrainError) || ![403,404,405].includes(error.status)) throw error;
      }
    }
    const alpha = detail?.id === entry.id ? { ...entry, ...detail } : entry;
    const evaluation = evaluate(alpha);
    const submitted = Boolean(alpha.dateSubmitted) || ["ACTIVE", "DECOMMISSIONED"].includes(alpha.status);
    if (!submitted && archived.has(alpha.id) && (evaluation.grade || (goodOnly && detail))) store.updateArchivedGrade(alpha.id, evaluation.grade);
    const expression = typeof alpha.regular?.code === "string" ? alpha.regular.code : null;
    const canComparePnl = expression && alpha.settings?.region === "USA" && alpha.settings.delay === 1
      && (submitted || evaluation.state === "SUBMITTABLE");
    const previous = existing.get(alpha.id)?.daily ?? [];
    store.rememberAccountAlpha({
      alphaId: alpha.id,
      expression,
      name: typeof alpha.name === "string" ? alpha.name : null,
      status: alpha.status,
      dateCreated: alpha.dateCreated ?? entry.dateCreated,
      submitted,
      settings: alpha.settings,
      evaluation,
      daily: previous.length ? previous : canComparePnl ? await tryPnl(brain, alpha.id, undefined, signal) : [],
    });
    totals.total++;
    if (submitted) totals.submitted++;
    else if (alpha.status === "UNSUBMITTED") totals.unsubmitted++;
  }
  if (!signal?.aborted) recoverLostStarts(store, seen, report);
  return totals;
}

async function tryPnl(brain, id, report = () => {}, signal) {
  const deadline = Date.now() + 20_000;
  try {
    while (!signal?.aborted) {
      const response = await brain.pnl(id);
      const daily = dailyPnl(response.data);
      if (daily.length) return daily;
      const retry = (response.retrySeconds ?? 0) * 1000;
      if (!retry || Date.now() + retry >= deadline) break;
      await wait(retry, undefined, { signal });
    }
  } catch {
    // A temporarily unavailable recordset does not change BRAIN's eligibility verdict.
  }
  report(`${id} · chưa có chuỗi PnL để đánh giá độ khác biệt.`);
  return [];
}

async function nameAlpha(store, brain, job, alpha, report) {
  if (typeof alpha.name === "string" && alpha.name.trim()) {
    store.confirmName(job.id, alpha.name);
    return;
  }
  const assigned = store.allocateName(job.id);
  if (assigned.remote !== 0) return;
  try {
    await brain.rename(job.alpha_id, assigned.name);
    store.confirmName(job.id, assigned.name);
    report(`${assigned.name} · ${job.alpha_id} · đã đặt tên trên BRAIN`);
  } catch (error) {
    if (!(error instanceof BrainError) || ![400, 403, 404, 405].includes(error.status)) throw error;
    store.markLocalName(job.id);
    report(`${assigned.name} · ${job.alpha_id} · BRAIN chưa cho phép đổi tên, đã lưu tên trong kho`);
  }
}

async function start(store, brain, job, report, complexity) {
  const issue = simulationRules(store.history(), job.candidate.settings)(job.candidate.expression);
  if (issue) {
    if (store.update(job, "REJECTED", { result: { message: issue, preflight: true }, retryAt: 0 })) {
      report(job.id + " · bỏ qua trước khi gửi · " + issue);
    }
    return null;
  }
  const candidate = job.candidate.operatorMode === complexity ? job.candidate : tagOperatorBudget(job.candidate, complexity);
  const claimed = store.update(job, "STARTING", { result: null, retryAt: 0, candidate: complexity ? candidate : undefined });
  if (!claimed) return null;
  if (complexity) {
    const profile = operatorProfiles[candidate.operatorProfile];
    report(job.id + " · " + candidate.operatorCount + "/" + profile.max + " operator · " +
      (complexity === "auto" ? "Tự động → " : "") + profile.label);
  }
  const tuning = claimed.candidate.fieldTuning;
  if (tuning) report([tuning.parentId, tuning.gate, tuning.field, tuning.methodId,
    tuning.parameter ? String(tuning.parameter.value) + " → " + tuning.parameter.adjusted : String(tuning.window) + " phiên"].join(" · "));
  const floor = claimed.candidate.floorStudy;
  if (floor) {
    const correlation = floor.highestAbsCorrelation === null ? "chưa có Alpha đối chiếu" : floor.highestAbsCorrelation.toFixed(2);
    report("Nghiên cứu chất lượng · " + floor.parentId + " · " + floor.method + " · Sharpe Train thấp nhất " +
      floor.minFoldSharpe.toFixed(2) + " · tương quan Train " + correlation);
  }
  let started;
  try {
    started = await brain.start(claimed.candidate);
  } catch (error) {
    const result = { message: error.message };
    if (error instanceof BrainNetworkError) {
      const state = error.notSent ? "READY" : "NEEDS_REVIEW";
      store.update(claimed, state, { result: { ...result, network: true, attemptedAt: claimed.updated_at },
        retryAt: error.notSent ? Date.now() + 20_000 : 0 });
      report(job.id + " · " + error.message + (error.notSent
        ? " Đã xếp hàng để thử kết nối lại."
        : " Đã lưu để đối chiếu với BRAIN khi đồng bộ tài khoản."));
      throw error;
    }
    if (error instanceof BrainError && error.status === 400) {
      report(`${job.id} · từ chối mô phỏng · ${error.message}`);
      return store.update(claimed, "REJECTED", { result });
    }
    if (error instanceof BrainError && [401, 403, 429].includes(error.status)) {
      store.update(claimed, "READY", {
        result,
        retryAt: Date.now() + (error.retryAfter || 30) * 1000,
      });
    } else {
      store.update(claimed, "NEEDS_REVIEW", { result });
    }
    throw error;
  }
  report(`${job.id} · đã gửi mô phỏng`);
  return store.update(claimed, started.alphaId ? "CHECKING" : "SIMULATING", {
    location: started.location ?? null,
    alphaId: started.alphaId ?? null,
    retryAt: Date.now() + (started.retrySeconds ?? 0) * 1000,
  });
}

async function finish(store, brain, job, report, signal) {
  if (job.retry_at > Date.now()) return job;
  if (job.state === "SIMULATING") {
    const progress = await brain.simulation(job.simulation_url);
    if (progress.error) {
      report(`${job.id} · lỗi mô phỏng · ${progress.error}`);
      return store.update(job, "REJECTED", { result: { message: progress.error } });
    }
    job = store.update(job, progress.alphaId ? "CHECKING" : "SIMULATING", {
      alphaId: progress.alphaId ?? null,
      retryAt: Date.now() + (progress.retrySeconds ?? 0) * 1000,
    });
  }
  if (job?.state !== "CHECKING" || job.retry_at > Date.now()) return job;

  const alpha = await brain.alpha(job.alpha_id);
  validateAlpha(job, alpha);
  if (job.candidate.accountDraft && (alpha.status !== "UNSUBMITTED" || alpha.dateSubmitted)) {
    const message = "Bản nháp không còn ở trạng thái chưa nộp.";
    report(`${job.alpha_id} · ${message}`);
    return store.update(job, "REJECTED", { result: { message } });
  }
  if (!job.candidate.accountDraft) await nameAlpha(store, brain, job, alpha, report);
  let verdict = evaluate(alpha);
  let retrySeconds = 0;
  if (verdict.state === "CHECKING") {
    try {
      const validation = await brain.checks(job.alpha_id);
      verdict = evaluate(alpha, validation.data);
      retrySeconds = validation.retrySeconds;
    } catch (error) {
      if (!(error instanceof BrainError) || ![403, 404, 405].includes(error.status)) throw error;
      verdict.message = "Tài khoản chưa lấy được kiểm tra trước nộp qua API.";
      if (error.status !== 404) {
        store.update(job, "CHECKING", { result: verdict });
        throw new Error(verdict.message, { cause: error });
      }
    }
  }
  if (verdict.state === "SUBMITTABLE") {
    const saved = store.archive(job, verdict, await tryPnl(brain, job.alpha_id, report, signal));
    if (saved) report(`${job.id} · ${job.alpha_id} · SUBMITTABLE · ${saved.result.research.novelty} · BRAIN ${verdict.grade ?? "chưa trả grade"}`);
    return saved;
  }
  if (verdict.state === "REJECTED" && (job.candidate.engine === "v2" || job.candidate.policy === currentPolicy)
    && (job.candidate.floorStudy || job.candidate.adaptive || job.candidate.componentStudy || (job.candidate.fieldStudy && verdict.training?.sharpe >= 1.15 && verdict.training.fitness >= 0.7)
      || (verdict.training?.sharpe >= 1.2 && verdict.training.fitness >= 0.75))
    && (verdict.training?.endDate || verdict.holdout?.startDate)
    && (job.candidate.componentStudy || !verdict.failed.some(({ name }) => ["SELF_CORRELATION", "CONCENTRATED_WEIGHT"].includes(name)))) {
    verdict.trainDaily = trainingPnl(await tryPnl(brain, job.alpha_id, report, signal), verdict);
  }
  const reasons = verdict.state === "REJECTED" ? verdict.failed.map(({ name }) => name) : verdict.pending;
  report(`${job.id} · ${job.alpha_id} · ${verdict.state} · ${reasons.join(", ")}`);
  return store.update(job, verdict.state, {
    result: verdict,
    retryAt: verdict.state === "CHECKING" ? Date.now() + (retrySeconds || 60) * 1000 : 0,
  });
}

export async function run(store, brain, {
  universe, limit, waitSeconds, targetTotal, parallel = 1, autoSubmit = false, engine = "v2", goodOnly = false, complexity,
  gradeRetry = new Map(), signal, report = () => {},
}) {
  const deadline = Date.now() + waitSeconds * 1000;
  const reached = () => targetTotal !== undefined
    && (autoSubmit ? store.countSubmitted(universe, goodOnly) : store.countSubmittable(universe, goodOnly)) >= targetTotal;
  const stop = () => signal?.aborted || reached();
  const submit = () => autoSubmit && !stop()
    ? advanceAutoSubmit(store, brain, { universe, targetTotal, goodOnly, gradeRetry, signal, report }) : null;
  let started = 0;
  let slots = parallel;
  let connectionRetryAt = 0;
  let resync = false;
  const outstanding = await submit();
  if (outstanding || stop()) return { started, waitingSubmission: outstanding };

  while (Date.now() < deadline && !stop()) {
    const history = store.history();
    for (const job of history) {
      if (stop()) return { started };
      if (!["SIMULATING", "CHECKING"].includes(job.state) || job.retry_at > Date.now()) continue;
      let completed;
      try {
        completed = await finish(store, brain, job, report, signal);
      } catch (error) {
        if (!(error instanceof BrainNetworkError)) throw error;
        const pending = store.job(job.id);
        const retryAt = Date.now() + 20_000;
        if (pending && ["SIMULATING", "CHECKING"].includes(pending.state)) store.update(pending, pending.state, { retryAt });
        report(job.id + " · " + error.message + " Đã lưu tiến độ và sẽ đọc lại.");
        connectionRetryAt = Math.max(connectionRetryAt, retryAt);
        slots = 0;
        continue;
      }
      if (completed?.state === "SUBMITTABLE") {
        const waitingSubmission = await submit();
        if (waitingSubmission) return { started, waitingSubmission };
      }
    }
    if (stop()) break;

    const current = store.history();
    if (current.some(({ state }) => state === "STARTING")) {
      throw new Error("Có mô phỏng đang gửi hoặc bị ngắt lúc gửi. Xem status và dùng attach nếu đã có Alpha ID.");
    }
    if (engine === "v2" && !current.some(({ state, candidate }) =>
      state === "CHECKING" && candidate.accountDraft && candidate.settings.universe === universe)) {
      const draft = nextAccountDraft(universe, store.accountAlphas(), current);
      if (draft && store.trackAccountDraft(draft)) {
        report(`${draft.accountDraft} · kiểm tra các tiêu chí BRAIN cho bản nháp có sẵn`);
        continue;
      }
    }
    const running = current.filter(({ state }) => state === "SIMULATING");
    const ready = current.filter(({ state, candidate }) =>
      state === "READY" && candidate.settings.universe === universe && fitOperatorBudget(candidate, complexity));
    const automatic = complexity === "auto";
    const queued = automatic ? undefined : ready[0];

    if (started < limit && running.length < slots && !(queued && queued.retry_at > Date.now())) {
      const inFlight = new Set(current.filter(({ state }) => ["SIMULATING", "CHECKING"].includes(state))
        .map(({ candidate }) => candidate.family));
      const choices = queued ? [] : plan(store, universe, engine, goodOnly, complexity,
        automatic ? { ready: ready.filter(job => job.retry_at <= Date.now()), inFlight } : undefined);
      const choice = automatic ? choices[0] : choices.find(({ candidate }) => !inFlight.has(candidate.family)) ?? choices[0];
      const job = queued ?? (choice?.job ? { ...choice.job, candidate: choice.candidate }
        : choice && store.enqueue(choice.candidate));
      if (job?.state === "READY") {
        try {
          const next = await start(store, brain, job, report, complexity);
          if (next) started++;
        } catch (error) {
          if (error instanceof BrainNetworkError) {
            connectionRetryAt = Date.now() + 20_000;
            resync = !error.notSent;
            slots = 0;
          } else {
            if (!(error instanceof BrainError) || error.status !== 429 || !running.length) throw error;
            slots = running.length;
            report("BRAIN đang giới hạn số mô phỏng cùng lúc. Tiếp tục kiểm tra các mô phỏng đã gửi.");
          }
        }
        continue;
      }
    }

    const polling = current.filter(({ state }) => state === "SIMULATING" || state === "CHECKING");
    const nearest = polling.reduce((soonest, job) =>
      !soonest || job.retry_at < soonest.retry_at ? job : soonest, null);
    // Finish the in-flight simulations within this batch. A check or a throttled
    // simulation without active work is resumed by the caller at its own retry time.
    if (!running.length || !nearest || nearest.retry_at >= deadline) break;
    await wait(Math.max(1, nearest.retry_at - Date.now()), undefined, { signal });
  }

  const pending = store.history().filter(({ candidate, state }) => state === "SIMULATING" || state === "CHECKING"
    || (state === "READY" && candidate.settings.universe === universe && fitOperatorBudget(candidate, complexity)));
  const next = pending.reduce((soonest, job) =>
    !soonest || job.retry_at < soonest.retry_at ? job : soonest, null);
  return { started, waiting: next?.id, retryAt: connectionRetryAt ? Math.max(next?.retry_at ?? 0, connectionRetryAt) : next?.retry_at,
    ...(resync ? { resync } : {}) };
}

export async function attach(store, brain, id, alphaId) {
  const job = store.job(id);
  if (!job || !["STARTING", "NEEDS_REVIEW", "SIMULATING"].includes(job.state)) {
    throw new Error("Chỉ có thể nối lại một mô phỏng đang chạy hoặc có kết quả gửi chưa rõ.");
  }
  validateAlpha({ ...job, alpha_id: alphaId }, await brain.alpha(alphaId));
  if (!store.update(job, "CHECKING", { alphaId, retryAt: 0 })) {
    throw new Error("Trạng thái ứng viên vừa thay đổi. Kiểm tra lại bằng status.");
  }
}
