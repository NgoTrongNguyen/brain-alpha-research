export const settings = {
  instrumentType: "EQUITY",
  region: "USA",
  universe: "TOP3000",
  delay: 1,
  truncation: 0.01,
  pasteurization: "ON",
  unitHandling: "VERIFY",
  nanHandling: "OFF",
  testPeriod: "P1Y",
  language: "FASTEXPR",
  visualization: false,
};

const groupingValues = new Set(["industry", "subindustry", "sector", "exchange", "market", "country"]);

export function expressionFeatures(expression) {
  const code = expression
    .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, " ")
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, " ");
  const operators = [...new Set([...code.matchAll(/\b([a-z_]\w*)\s*\(/gi)]
    .map((match) => match[1]))].sort();
  const assignments = [...code.matchAll(/\b([a-z_]\w*)\s*=(?!=)/gi)].map((match) => match[1]);
  const ignored = new Set([...operators, ...assignments, ...groupingValues, "true", "false", "nan"]);
  const fields = [...new Set((code.match(/\b[a-z_]\w*\b/gi) ?? []).filter((name) => !ignored.has(name)))].sort();
  return { fields, operators };
}

export function normalizedExpression(expression) {
  return expression.replace(/\s+/g, "").replace(/;+$/, "");
}

export function canonicalSignal(expression) {
  const code = expression.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (token) => token.startsWith("/") ? " " : token);
  const locals = new Map([...code.matchAll(/(?:^|;)\s*([a-z_]\w*)\s*=(?!=)/gi)]
    .map((match, index) => [match[1], `@${index + 1}`]));
  return normalizedExpression(code.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b[a-z_]\w*\b/gi,
    (token) => locals.get(token) ?? token));
}

export function simulationIdentity(expression, config) {
  return [config?.region, config?.universe, config?.delay, config?.decay,
    config?.neutralization, config?.truncation, canonicalSignal(expression)].join(":");
}

function jaccard(left, right) {
  const union = new Set([...left, ...right]);
  return union.size ? left.filter((item) => right.includes(item)).length / union.size : 0;
}

function trainingEvidence(history) {
  const families = new Map();
  const measured = new Set();
  for (const { candidate, result } of history) {
    const train = result?.training;
    if (!Number.isFinite(train?.sharpe) || !Number.isFinite(train.fitness)) continue;
    const key = `${candidate.settings.universe}:${candidate.family}`;
    const signal = `${key}:${canonicalSignal(candidate.expression)}`;
    if (measured.has(signal)) continue;
    measured.add(signal);
    const family = families.get(key) ?? { sum: 0, samples: 0 };
    const score = Math.max(0, Math.min(1.5, train.sharpe / 1.25, train.fitness));
    family.sum += score;
    family.samples++;
    families.set(key, family);
  }
  return families;
}

export function rankCandidates(pool, history, references) {
  const seen = new Set(history.map(({ candidate }) => candidate.id));
  const tried = new Map();
  for (const { candidate, state } of history) {
    const key = `${candidate.settings.universe}:${candidate.family}`;
    if (state !== "READY") tried.set(key, (tried.get(key) ?? 0) + 1);
  }
  const exact = new Set(references.map(({ expression, settings: config }) => simulationIdentity(expression, config)));
  for (const { candidate, state, alpha_id: alphaId } of history) {
    if (alphaId || ["READY", "STARTING", "SIMULATING", "CHECKING", "NEEDS_REVIEW"].includes(state)) {
      exact.add(simulationIdentity(candidate.expression, candidate.settings));
    }
  }
  const featureSets = references.map(({ expression, features }) => features ?? expressionFeatures(expression));
  const evidence = trainingEvidence(history);

  return pool
    .filter(({ id, expression, settings: candidateSettings }) =>
      !seen.has(id) && !exact.has(simulationIdentity(expression, candidateSettings)))
    .map((candidate) => {
      const similarity = featureSets.reduce((maximum, features) => Math.max(maximum,
        0.75 * jaccard(candidate.features.fields, features.fields)
        + 0.25 * jaccard(candidate.features.operators, features.operators)), 0);
      const key = `${candidate.settings.universe}:${candidate.family}`;
      const attempts = tried.get(key) ?? 0;
      const { sum, samples } = evidence.get(key) ?? { sum: 0, samples: 0 };
      const estimatedTraining = (sum + 3 * 0.60) / (samples + 3);
      const priority = 1 - similarity - 0.35 * attempts / (3 + attempts) + 0.8 * (estimatedTraining - 0.60);
      return { candidate, priority, similarity, attempts, estimatedTraining, trainingSamples: samples };
    })
    .sort((left, right) => right.priority - left.priority);
}
