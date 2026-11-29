import { expressionFeatures, settings } from "./hypotheses.mjs";
import { BrainError } from "./brain.mjs";

// The search term discovers records. Classification uses the actual record and
// does not assume that every result has the meaning or type of the query.
const topics = [
  ["sentiment", "sentiment", /sentiment/, 1],
  ["earnings surprise", "surprise", /earnings.{0,20}surprise|eps.{0,20}surprise/, 1],
  ["upward revision", "revision", /upward.{0,20}revision|revision.{0,20}upward/, 1],
  ["profitability", "quality", /profitability|operating.margin/, 1],
  ["short interest", "positioning", /short.interest/, -1],
  ["bid ask spread", "liquidity", /bid.{0,8}ask.{0,8}spread/, -1],
  ["default probability", "credit", /default.probability|probability.of.default/, -1],
];

function classify(row) {
  if (row?.type !== "MATRIX" || typeof row.id !== "string" || !/^[a-z][a-z0-9_]*$/i.test(row.id) || row.coverage === 0) return null;
  const meaning = (row.id + " " + (row.description ?? "")).toLowerCase().replaceAll("_", " ");
  if (/negative sentiment|dispersion|standard deviation|identifier|timestamp|publication date/.test(meaning)) return null;
  const topic = topics.find(([, , match]) => match.test(meaning));
  return topic && { id: row.id, domain: topic[1], polarity: topic[3] };
}

export async function refreshFields(store, brain, universe, signal) {
  let cursor = store.fieldCursor(universe);
  if (cursor.restartAt > Date.now()) return { pages: 0, more: false };
  if (cursor.restartAt) cursor = { topic: 0, offsets: {}, restartAt: 0 };
  let pages = 0;
  const skipped = [];
  while (pages + skipped.length < topics.length && !signal?.aborted) {
    const index = cursor.topic;
    const offset = cursor.offsets[index] ?? 0;
    let page;
    try {
      page = await brain.fieldPage(universe, topics[index][0], offset);
      pages++;
    } catch (error) {
      if (!(error instanceof BrainError) || error.status !== 400 || offset === 0) throw error;
      skipped.push({ topic: topics[index][0], offset });
      page = { rows: [], more: false };
    }
    const fields = page.rows.map(classify).filter(Boolean);
    cursor.offsets[index] = page.more ? offset + page.rows.length : -1;
    do { cursor.topic = (cursor.topic + 1) % topics.length; }
    while (cursor.offsets[cursor.topic] === -1 && cursor.topic !== index);
    if (Object.values(cursor.offsets).filter(x => x === -1).length === topics.length) {
      cursor.restartAt = Date.now() + 24 * 3600_000;
    }
    store.saveFieldPage(universe, fields, cursor);
    if (cursor.restartAt) break;
  }
  return { pages, skipped, more: !cursor.restartAt };
}

// Ratios keep monetary quantities comparable across companies. Each proxy can
// be used only when all its fields have worked in this universe.
const proxies = [
  ["cash-yield", "valuation", "cashflow_op / cap"],
  ["enterprise-yield", "valuation", "ebitda / enterprise_value"],
  ["book-yield", "valuation", "equity / cap"],
  ["profit-margin", "quality", "operating_income / sales"],
  ["asset-efficiency", "quality", "sales / assets"],
  ["cash-accrual", "accounting", "(cashflow_op - income) / assets"],
  ["funding-need", "credit", "-cashflow_fin / assets"],
  ["leverage", "credit", "-liabilities / assets"],
  ["participation", "liquidity", "volume / adv20"],
  ["execution-pressure", "flow", "(vwap - close) / close"],
  ["intraday-range", "risk", "-(high - low) / close"],
  ["option-slope", "options", "implied_volatility_call_30 - implied_volatility_call_120"],
  ["downside-premium", "options", "implied_volatility_put_120 - historical_volatility_120"],
];

export function orderFieldStudies(ranked, history, universe) {
  const trials = history.filter(j => j.candidate.fieldStudy && j.candidate.settings.universe === universe);
  const domains = Map.groupBy(trials, j => j.candidate.fieldStudy.domain);
  const explored = Map.groupBy(trials.filter(j => j.candidate.fieldStudy.version === "multiscale"), j => j.candidate.fieldStudy.primary);
  const score = ({ candidate, priority }) => priority
    + 0.4 / Math.sqrt(1 + (domains.get(candidate.fieldStudy.domain)?.length ?? 0))
    + 0.4 / Math.sqrt(1 + (explored.get(candidate.fieldStudy.primary)?.length ?? 0));
  const ordered = ranked.toSorted((a, b) => score(b) - score(a));
  // Offer the best proposal for each primary before its other interactions.
  const visits = new Map();
  const rounds = [];
  for (const proposal of ordered) {
    const primary = proposal.candidate.fieldStudy.primary;
    const round = visits.get(primary) ?? 0;
    (rounds[round] ??= []).push(proposal);
    visits.set(primary, round + 1);
  }
  return rounds.flat();
}

export function fieldCandidates(universe, account, history, catalog, screen) {
  const fields = new Set(account.filter(a => a.expression && a.settings?.universe === universe &&
    a.settings.region === "USA" && a.settings.delay === 1 && Number.isFinite(a.evaluation?.metrics?.sharpe))
    .flatMap(a => expressionFeatures(a.expression).fields));
  const seeds = proxies.filter(([, , expr]) => expressionFeatures(expr).fields.every(f => fields.has(f)))
    .map(([id, domain, expr]) => ({ id, domain, expr }));
  const trials = history.filter(j => j.candidate.fieldStudy && j.candidate.settings.universe === universe);
  const usage = new Map();
  const closed = new Set();
  const attempted = new Set();
  const evidence = Map.groupBy(trials.filter(j => Number.isFinite(j.result?.training?.fitness)), j => j.candidate.family);
  for (const [family, jobs] of evidence) {
    if (jobs.length >= 4 && jobs.every(j => j.result.training.fitness < 0.5)) closed.add(family);
  }
  for (const { candidate, state, result } of trials) {
    attempted.add(candidate.id);
    const { primary, partner } = candidate.fieldStudy;
    for (const id of [primary, partner].filter(Boolean)) usage.set(id, (usage.get(id) ?? 0) + 1);
    if (state === "SUBMITTABLE" || result?.failed?.some(x => x.name === "SELF_CORRELATION")) closed.add(candidate.family);
    if (result?.message) {
      const bad = /unknown (?:variable|field):?\s*"([a-z]\w*)"/i.exec(result.message);
      if (bad) closed.add("field-" + bad[1]);
    }
  }
  const perDomain = Map.groupBy(catalog.filter(f => !closed.has("field-" + f.id)), f => f.domain);
  // Bound work per planning call and rotate in untouched catalog fields first.
  for (const records of perDomain.values()) {
    const sorted = records.toSorted((a,b) => (usage.get(a.id) ?? 0) - (usage.get(b.id) ?? 0) || a.id.localeCompare(b.id));
    seeds.push(...sorted.slice(0, 4).map(f => ({ ...f, expr: f.polarity < 0 ? "-" + f.id : f.id })));
  }
  const proposals = [];
  function add(primary, partner, mechanism, expression, thesis) {
    const family = `field-${primary.id}-${mechanism}`;
    const id = [family, "multiscale", universe, partner?.id ?? "standalone"].join(":");
    if (attempted.has(id) || closed.has(family) || screen.blocked.has(family)) return;
    proposals.push({ id, family, thesis, experiment: thesis,
      risk: "Coverage, reporting lags and shared industry exposures can weaken the effect.",
      fieldStudy: { primary: primary.id, partner: partner?.id, domain: primary.domain, mechanism, version: "multiscale" },
      settings: { ...settings, universe, decay: 6, neutralization: "INDUSTRY" },
      expression, features: expressionFeatures(expression) });
  }
  for (const a of seeds) {
    // Reporting data changes more slowly than quotes or order flow.
    const slowData = ["valuation", "quality", "accounting", "credit"].includes(a.domain);
    const fast = slowData ? 21 : 5;
    const slow = slowData ? 126 : 42;
    const setup = `fd_x = ${a.expr};\nfd_slow = ts_mean(fd_x, ${slow});\n`;
    const level = "fd_level = group_rank(fd_slow, industry) - 0.5;\n";
    const shift = `fd_fast = ts_mean(fd_x, ${fast});\nfd_shift = group_rank(fd_fast - fd_slow, industry) - 0.5;\n`;
    const reliability = `fd_reliability = 0.5 + abs(ts_mean(sign(fd_fast - fd_slow), ${fast}));\n`;
    add(a, null, "innovation", setup + shift + reliability + "fd_shift * fd_reliability",
      `Test whether a recent improvement in ${a.id} relative to its own history predicts returns among industry peers.`);
    add(a, null, "persistence", setup + level + `fd_history = group_rank(ts_mean(ts_rank(fd_x, ${slow}), ${fast}), industry) - 0.5;
add(0.5 * fd_level, 0.5 * fd_history, filter=true)`,
      `Test persistence of high ${a.id} within each stock's historical distribution.`);
    for (const b of seeds) {
      if (a.domain === b.domain || a.id === b.id) continue;
      const paired = setup + level + shift + `fd_y = ${b.expr};
fd_peer = group_rank(ts_mean(fd_y, 21), industry) - 0.5;\n`;
      add(a, b, "conditional-change", paired +
        reliability + "fd_primary = add(0.7 * fd_shift, 0.3 * fd_level, filter=true);\nfd_primary * fd_reliability * (1 + fd_peer)",
        `Test whether the change in ${a.id} carries more information among stocks scoring highly on ${b.id}.`);
      if (a.id < b.id) {
        add(a, b, "agreement", paired +
          "fd_primary = add(0.7 * fd_level, 0.3 * fd_shift, filter=true);\nfd_disagreement = abs(fd_primary - fd_peer);\nif_else(fd_primary * fd_peer > 0, (fd_primary + fd_peer) / (2 * (1 + fd_disagreement)), 0)",
          `Test long and short signals only when industry-relative ${a.id} and ${b.id} agree.`);
      }
    }
  }
  return proposals;
}
