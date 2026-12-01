import { expressionOperations } from "./simulation-rules.mjs";

export const operatorProfiles = Object.freeze({
  compact: { label: "Gọn", max: 24, cycle: [0, 1, 0] },
  balanced: { label: "Cân bằng", max: 48, cycle: [1, 2, 0, 1, 2] },
  deep: { label: "Sâu", max: 64, cycle: [2, 3, 2, 3, 1] },
  auto: { label: "Tự động", max: 64, cycle: [0, 1, 2] },
});

const automaticProfiles = ["compact", "balanced", "deep"];

function automaticBand(count) {
  return automaticProfiles.findIndex(profile => count <= operatorProfiles[profile].max);
}

export function tagOperatorBudget(candidate, mode) {
  if (!mode) return candidate;
  const operatorCount = expressionOperations(candidate.expression).count;
  const operatorProfile = mode === "auto" ? automaticProfiles[automaticBand(operatorCount)] : mode;
  return { ...candidate, operatorMode: mode, operatorProfile, operatorCount };
}

export function operatorBand(count) {
  return count <= 16 ? 0 : count <= 32 ? 1 : count <= 48 ? 2 : 3;
}

export function fitOperatorBudget(candidate, profile) {
  return !profile || expressionOperations(candidate.expression).count <= operatorProfiles[profile].max;
}

export function orderByOperatorBudget(proposals, history, universe, mode) {
  const { max, cycle } = operatorProfiles[mode];
  const buckets = [[], [], [], []];
  for (const proposal of proposals) {
    const candidate = tagOperatorBudget(proposal.candidate, mode);
    if (candidate.operatorCount > max) continue;
    const band = mode === "auto" ? automaticProfiles.indexOf(candidate.operatorProfile) : operatorBand(candidate.operatorCount);
    buckets[band].push({ ...proposal, candidate });
  }
  const relevant = history.filter(({ candidate }) => candidate.settings.universe === universe);
  let cursor = mode === "auto"
    ? relevant.reduce((last, { candidate, state, result }) =>
      state !== "READY" && !result?.preflight && candidate.operatorMode === "auto"
        ? Math.max(last, candidate.operatorTurn ?? 0) : last, 0)
    : relevant.filter(({ candidate }) => candidate.operatorProfile === mode && candidate.operatorMode !== "auto").length;
  const ordered = [];
  let left = buckets.reduce((sum, bucket) => sum + bucket.length, 0);
  while (left > 0) {
    const start = cursor % cycle.length;
    const offset = cycle.findIndex((_, index) => buckets[cycle[(start + index) % cycle.length]].length);
    const bucket = offset < 0 ? buckets.find(items => items.length) : buckets[cycle[(start + offset) % cycle.length]];
    const proposal = bucket.shift();
    cursor += mode === "auto" ? offset + 1 : 1;
    if (mode === "auto") proposal.candidate.operatorTurn = cursor;
    ordered.push(proposal);
    left--;
  }
  return ordered;
}
