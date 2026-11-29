// Count Fast Expression operations, including infix comparisons and unary
// operators. Named arguments and assignments are not operations.
const tokens = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\/|\/\/[^\n]*|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|[a-z_]\w*|&&|\|\||!=|==|>=|<=|\*\*|[^\s]/gi;
export const maxOperations = 64;
export function expressionOperations(expression) {
  let count = 0, previous = "";
  const names = new Set();
  for (const [token] of expression.matchAll(tokens)) {
    if (token.startsWith("//") || token.startsWith("/*")) continue;
    if (token === "(" && /^[a-z_]\w*$/i.test(previous)) {
      names.add(previous.toLowerCase());
      count++;
    } else if (/^(?:[+*/^<>!-]|==|!=|>=|<=|&&|\|\||\*\*)$/.test(token)) count++;
    previous = token;
  }
  return { count, names };
}

export function simulationRules(history, settings) {
  const relevant = history.filter(({ candidate: c }) => c.settings.region === settings.region &&
    c.settings.delay === settings.delay && c.settings.instrumentType === settings.instrumentType &&
    c.settings.language === settings.language);
  const denied = new Map();
  // Only explicit BRAIN responses establish a capability restriction.
  for (const j of relevant) {
    if (j.result?.preflight) continue;
    const match = /(?:inaccessible or unknown|unknown|inaccessible) operator\s+["']([a-z_]\w*)["']/i.exec(j.result?.message);
    if (match) {
      const name = match[1].toLowerCase();
      denied.set(name, Math.max(denied.get(name) ?? 0, j.updated_at ?? 0));
    }
  }
  if (denied.size) {
    for (const j of relevant) {
      if (!j.alpha_id || !Number.isFinite(j.result?.metrics?.sharpe)) continue;
      for (const [op, date] of denied) {
        if (j.updated_at > date && j.candidate.features?.operators?.includes(op)) denied.delete(op);
      }
    }
  }
  return function issue(expression) {
    const { count, names } = expressionOperations(expression);
    if (count > maxOperations) return "Công thức có " + count + " toán tử, giới hạn là " + maxOperations + ".";
    for (const name of names) if (denied.has(name)) return "BRAIN đã báo toán tử " + name + " không khả dụng.";
    return null;
  };
}

function blendLegs(candidate) {
  if (candidate.blendLegs) return candidate.blendLegs;
  if (candidate.id?.startsWith("train-blend:")) {
    const legs = candidate.id.slice("train-blend:".length).split("+");
    if (legs.length === 2) return legs;
  }
  return [];
}

// A new version of a leg has a new candidate ID and can earn a fresh trial.
export function blockedBlendLegs(history, universe) {
  const blocked = new Set(), recent = new Map();
  for (const j of history.toSorted((a,b) => (b.updated_at ?? 0) - (a.updated_at ?? 0))) {
    if (j.candidate.settings.universe !== universe) continue;
    const legs = blendLegs(j.candidate);
    for (const leg of legs) {
      if (["READY","STARTING","SIMULATING","CHECKING","NEEDS_REVIEW"].includes(j.state)) blocked.add(leg);
      if (!j.alpha_id || !["REJECTED","SUBMITTABLE"].includes(j.state) || !Array.isArray(j.result?.failed)) continue;
      const checks = recent.get(leg) ?? new Map();
      const other = legs.find(x => x !== leg);
      if (checks.size < 3 && !checks.has(other)) checks.set(other, new Set(j.result.failed.map(f => f.name)));
      recent.set(leg, checks);
    }
  }
  for (const [leg, checks] of recent) {
    if (checks.size === 3 && ["LOW_FITNESS","LOW_SHARPE","LOW_SUB_UNIVERSE_SHARPE"].some(gate =>
      [...checks.values()].every(failed => failed.has(gate)))) blocked.add(leg);
  }
  return blocked;
}
