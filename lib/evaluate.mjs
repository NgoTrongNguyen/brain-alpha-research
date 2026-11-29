import { normalizedExpression } from "./hypotheses.mjs";

const requiredChecks = [
  "LOW_SHARPE",
  "LOW_FITNESS",
  "LOW_TURNOVER",
  "HIGH_TURNOVER",
  "CONCENTRATED_WEIGHT",
  "LOW_SUB_UNIVERSE_SHARPE",
  "SELF_CORRELATION",
  "MATCHES_COMPETITION",
];

export function checkRows(value) {
  if (Array.isArray(value)) return value;
  const rows = value?.is?.checks ?? value?.checks;
  return Array.isArray(rows) ? rows : [];
}

export function validateAlpha(job, alpha) {
  if (alpha?.id !== job.alpha_id || typeof alpha.regular?.code !== "string"
    || normalizedExpression(alpha.regular.code) !== normalizedExpression(job.candidate.expression)) {
    throw new Error("Alpha trả về không khớp công thức đã lưu.");
  }
  for (const name of ["region", "universe", "delay", "decay", "neutralization", "truncation"]) {
    if (alpha.settings?.[name] !== job.candidate.settings[name]) {
      throw new Error(`Cài đặt BRAIN không khớp ở ${name}.`);
    }
  }
  if (alpha.settings.testPeriod != null && alpha.settings.testPeriod !== job.candidate.settings.testPeriod) {
    throw new Error("Kỳ Test BRAIN trả về không khớp cấu hình đã gửi.");
  }
}

export function evaluate(alpha, validation) {
  const checks = new Map();
  for (const row of [...checkRows(alpha), ...checkRows(validation)]) {
    if (typeof row?.name === "string" && typeof row?.result === "string") {
      const name = row.name.toUpperCase();
      checks.set(name, { ...row, name, result: row.result.toUpperCase() });
    }
  }

  const failed = [...checks.values()].filter(({ result }) => result === "FAIL");
  const unresolved = requiredChecks.filter((name) => checks.get(name)?.result !== "PASS");
  const unsettled = [...checks.values()]
    .filter(({ result }) => !["PASS", "FAIL", "WARNING"].includes(result))
    .map(({ name }) => name);
  const warnings = [...checks.values()].filter(({ result }) => result === "WARNING");
  const competition = checks.get("MATCHES_COMPETITION");
  if (Array.isArray(competition?.competitions) && !competition.competitions.some(({ id, name }) =>
    String(id ?? name).toLowerCase() === "challenge")) {
    failed.push({ name: "CHALLENGE", result: "FAIL" });
  }

  const metrics = Object.fromEntries([
    "sharpe", "fitness", "turnover", "returns", "drawdown", "margin", "longCount", "shortCount",
  ].map((key) => [key, alpha?.is?.[key] ?? null]));
  const holdout = Number.isFinite(alpha?.test?.sharpe) ? {
    sharpe: alpha.test.sharpe,
    returns: alpha.test.returns ?? null,
    fitness: alpha.test.fitness ?? null,
    startDate: alpha.test.startDate ?? null,
  } : null;
  const training = Number.isFinite(alpha?.train?.sharpe) ? {
    sharpe: alpha.train.sharpe,
    fitness: alpha.train.fitness ?? null,
    turnover: alpha.train.turnover ?? null,
    returns: alpha.train.returns ?? null,
    startDate: alpha.train.startDate ?? null,
    endDate: alpha.train.endDate ?? null,
  } : null;
  const pending = [...new Set([...unresolved, ...unsettled])];
  const state = failed.length ? "REJECTED" : pending.length ? "CHECKING" : "SUBMITTABLE";
  const grade = typeof alpha?.grade === "string" ? alpha.grade.trim().toUpperCase() || null : null;
  const os = alpha?.os && typeof alpha.os === "object" ? {
    grade: typeof alpha.os.grade === "string" ? alpha.os.grade.trim().toUpperCase() || null : null,
    sharpe: alpha.os.sharpe ?? null, fitness: alpha.os.fitness ?? null, returns: alpha.os.returns ?? null,
    startDate: alpha.os.startDate ?? null, endDate: alpha.os.endDate ?? null,
  } : null;
  return { state, grade, os, metrics, training, holdout, checks: [...checks.values()], failed, pending, warnings };
}

export const goodGrades = ["GOOD", "EXCELLENT", "SPECTACULAR"];

export function trainingPnl(daily, { training, holdout }) {
  const day = (field) => typeof field === "string" && /^\d{4}-\d{2}-\d{2}/.test(field) ? field.slice(0, 10) : null;
  const start = day(training?.startDate);
  const end = day(training?.endDate);
  const test = day(holdout?.startDate);
  if (!end && !test) return [];
  return daily.filter(([date, previous]) =>
    (!start || previous >= start) && (!end || date <= end) && (!test || date < test));
}

export function dailyPnl(recordset) {
  const properties = recordset?.schema?.properties;
  if (!properties || !Array.isArray(recordset.records)) return [];
  const headers = Array.isArray(properties) ? properties.map(({ name, title }) => name ?? title)
    : Object.entries(properties).map(([key, property]) => property?.name ?? key);
  const columns = headers.map((header) => String(header).toLowerCase().replace(/[^a-z]/g, ""));
  const dateColumn = columns.indexOf("date");
  const pnlColumn = columns.findIndex((column) => ["pnl", "cumpnl", "cumulativepnl"].includes(column));
  if (dateColumn === -1 || pnlColumn === -1) return [];
  const cumulative = new Map();
  for (const row of recordset.records) {
    if (!row || typeof row !== "object") continue;
    const date = Array.isArray(row) ? row[dateColumn] : row[headers[dateColumn]];
    const pnl = Array.isArray(row) ? row[pnlColumn] : row[headers[pnlColumn]];
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(pnl)) cumulative.set(date, pnl);
  }
  const points = [...cumulative].sort(([date], [otherDate]) => date.localeCompare(otherDate));
  return points.slice(1).map(([date, value], index) => {
    const [previousDate, previousValue] = points[index];
    return [date, previousDate, value - previousValue];
  });
}

function pearson(pairs) {
  if (pairs.length < 126) return null;
  const meanX = pairs.reduce((sum, [x]) => sum + x, 0) / pairs.length;
  const meanY = pairs.reduce((sum, [, y]) => sum + y, 0) / pairs.length;
  let covariance = 0;
  let varianceX = 0;
  let varianceY = 0;
  for (const [x, y] of pairs) {
    covariance += (x - meanX) * (y - meanY);
    varianceX += (x - meanX) ** 2;
    varianceY += (y - meanY) ** 2;
  }
  const scale = Math.sqrt(varianceX * varianceY);
  return scale ? Math.max(-1, Math.min(1, covariance / scale)) : null;
}

function comparePnl(daily, reference) {
  const lookup = new Map(reference.map(([date, previous, value]) => [`${date}/${previous}`, value]));
  const pairs = [];
  for (const [date, previous, value] of daily) {
    const match = lookup.get(`${date}/${previous}`);
    if (match !== undefined) pairs.push([value, match]);
  }
  return { correlation: pearson(pairs), commonDays: pairs.length };
}

export function assessResearch(daily, references, ownId) {
  const peers = references.filter(({ alphaId }) => alphaId !== ownId);
  const comparisons = peers.map((reference) => ({
    alphaId: reference.alphaId,
    ...comparePnl(daily, reference.daily ?? []),
  }));
  const measured = comparisons.filter(({ correlation }) => correlation !== null)
    .sort((left, right) => Math.abs(right.correlation) - Math.abs(left.correlation));
  const closest = measured[0] ?? null;
  let novelty = "UNVERIFIED";
  if (closest && Math.abs(closest.correlation) >= 0.70) novelty = "SIMILAR";
  else if (daily.length >= 126 && peers.length === 0) novelty = "NO_REFERENCES";
  else if (measured.length && measured.length === peers.length) novelty = "DISTINCT";

  const years = new Map();
  for (const [date, , value] of daily) {
    const year = date.slice(0, 4);
    const total = years.get(year) ?? { year, days: 0, pnl: 0, squared: 0 };
    total.days++;
    total.pnl += value;
    total.squared += value * value;
    years.set(year, total);
  }
  const annualPnl = [...years.values()].filter(({ days }) => days >= 126)
    .map(({ year, days, pnl, squared }) => {
      const mean = pnl / days;
      const variance = Math.max(0, (squared - days * mean * mean) / (days - 1));
      return { year, days, pnl, sharpe: variance ? Math.sqrt(252) * mean / Math.sqrt(variance) : null };
    });
  const positiveYears = annualPnl.filter(({ pnl }) => pnl > 0).length;
  const consistent = annualPnl.length >= 2 && positiveYears / annualPnl.length >= 2 / 3
    && annualPnl.at(-1).pnl > 0;
  return { novelty, closest, comparisons, annualPnl, positiveYears, consistent };
}

export function researchQuality({ metrics, training, holdout, research }) {
  const terms = [
    [metrics?.fitness, 1.5, 0.15],
    [holdout?.sharpe, 2, 0.25],
    [holdout?.fitness, 1.25, 0.20],
  ];
  if (training?.sharpe > 0 && Number.isFinite(holdout?.sharpe)) {
    terms.push([holdout.sharpe / training.sharpe, 1, 0.15]);
  }
  const annual = research?.annualPnl ?? [];
  if (annual.length >= 2) {
    terms.push([research.positiveYears / annual.length, 1, 0.10]);
    const annualSharpe = annual.map(({ sharpe }) => sharpe).filter(Number.isFinite);
    if (annualSharpe.length >= 2) terms.push([0.5 + 0.25 * Math.min(...annualSharpe), 1, 0.05]);
  }
  if (Number.isFinite(research?.closest?.correlation)) {
    terms.push([1 - Math.abs(research.closest.correlation), 1, 0.10]);
  }
  let sum = 0;
  let weight = 0;
  for (const [value, scale, contribution] of terms) {
    if (!Number.isFinite(value)) continue;
    sum += Math.max(0, Math.min(1, value / scale)) * contribution;
    weight += contribution;
  }
  return { score: weight ? Math.round(100 * (sum + 0.45 * (1 - weight))) : null,
    evidenceCoverage: Math.round(weight * 100) };
}
