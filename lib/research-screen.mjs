import { assessResearch, trainingPnl } from "./evaluate.mjs";
import { canonicalSignal } from "./hypotheses.mjs";

const duplicateThreshold = 0.8;

export function screenResearch(universe, history, references) {
  const comparableTrials = history.filter(({ candidate }) =>
    candidate.settings.region === "USA" && candidate.settings.delay === 1);
  const comparable = references.filter(({ submitted, daily, settings }) =>
    submitted && daily?.length >= 126 && settings?.region === "USA" && settings.delay === 1);
  const observed = new Map();
  const blocked = new Map();
  const overlaps = new Set();
  const closestByAlpha = new Map();

  for (const { alpha_id: alphaId, candidate, result } of comparableTrials) {
    if (!alphaId || !result) continue;
    const official = result.failed?.find(({ name, value }) => name === "SELF_CORRELATION" && value >= duplicateThreshold);
    if (official) {
      overlaps.add(alphaId);
      blocked.set(candidate.family, { reason: "BRAIN_SELF_CORRELATION", alphaId, correlation: official.value });
    }
    if (!comparable.length) continue;
    const daily = result.trainDaily?.length ? result.trainDaily : trainingPnl(result.daily ?? [], result);
    if (daily.length < 126) continue;
    const { comparisons } = assessResearch(daily, comparable, alphaId);
    for (const { alphaId: referenceId, correlation } of comparisons) {
      if (!(correlation >= duplicateThreshold)) continue;
      overlaps.add(alphaId);
      if (correlation > (closestByAlpha.get(alphaId)?.correlation ?? 0)) {
        closestByAlpha.set(alphaId, { referenceId, correlation });
      }
      const key = JSON.stringify([candidate.family, referenceId]);
      const match = observed.get(key) ?? { family: candidate.family, referenceId, signals: new Set(), correlation: 0 };
      match.signals.add(canonicalSignal(candidate.expression));
      match.correlation = Math.max(match.correlation, correlation);
      observed.set(key, match);
    }
  }

  for (const { family, referenceId, signals, correlation } of observed.values()) {
    if (signals.size >= 2 && !blocked.has(family)) {
      blocked.set(family, { reason: "TRAIN_PNL", referenceId, correlation, signals: signals.size });
    }
  }

  const fallback = new Map();
  for (const { candidate, result, state } of comparableTrials) {
    if (!candidate.search || candidate.settings.universe !== universe || state === "READY") continue;
    const key = JSON.stringify([candidate.search.routine, candidate.search.parameters.gate]);
    const evidence = fallback.get(key) ?? { attempts: 0, promising: false };
    evidence.attempts++;
    const train = result?.training;
    if (train?.sharpe >= 1.15 && train.fitness >= 0.8) evidence.promising = true;
    fallback.set(key, evidence);
  }

  return {
    blocked,
    overlaps,
    closestByAlpha,
    allowFallback(candidate) {
      const key = JSON.stringify([candidate.search.routine, candidate.search.parameters.gate]);
      const evidence = fallback.get(key);
      return !evidence || evidence.attempts < (evidence.promising ? 5 : 2);
    },
  };
}
