import { createHash } from "node:crypto";
import { expressionFeatures, settings, simulationIdentity } from "./hypotheses.mjs";
import { fieldMethods, objectives, profilesByGate } from "./field-methods.mjs";
import { expressionOperations, maxOperations, simulationRules } from "./simulation-rules.mjs";

// Keep source offsets. Quoted options, names on assignments and categorical
// arguments must never be rewritten as numeric inputs.
const tokenPattern = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\/|\/\/[^\n]*|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|[a-z_]\w*|==|!=|>=|<=|[^\s]/gi;
const tokenize = expression => [...expression.matchAll(tokenPattern)].filter(m => !m[0].startsWith("//") && !m[0].startsWith("/*"));
export function tunableFields(expression) {
  const tokens = tokenize(expression);
  const names = new Set(expressionFeatures(expression).fields);
  const protectedNames = new Set();
  const aliases = [];
  const stack = [];
  const sites = [];
  const vectors = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i][0], next = tokens[i + 1]?.[0], prev = tokens[i - 1]?.[0];
    if (token === "(") {
      stack.push({ op: prev, start: i - 1, arg: 0 });
    } else if (token === ")") {
      const call = stack.pop();
      if (call?.vector) {
        const start = tokens[call.start].index;
        vectors.push({ name: call.vector, start, end: tokens[i].index + 1 });
      }
    } else if (token === ",") {
      if (stack.length) stack.at(-1).arg++;
    } else if (/^[a-z_]\w*$/i.test(token)) {
      if ((i === 0 || prev === ";") && next === "=" && /^[a-z_]\w*$/i.test(tokens[i + 2]?.[0] ?? "") && tokens[i + 3]?.[0] === ";") {
        aliases.push([token, tokens[i + 2][0]]);
      }
      const call = stack.at(-1);
      const groupArgument = call?.op === "densify" || call?.op === "group_cartesian_product" ||
        (call?.op?.startsWith("group_") && (call.arg > 0 || tokens[i-2]?.[0] === "group"));
      if (groupArgument && [",", "(", "="].includes(prev) && [",", ")"].includes(next)) {
        protectedNames.add(token);
      }
      if (call?.op?.startsWith("vec_") && call.arg === 0 && prev === "(" && [",", ")"].includes(next)) {
        protectedNames.add(token);
        if (names.has(token)) call.vector = token;
      }
      if (names.has(token) && next !== "(" && next !== "=") {
        sites.push({ name: token, start: tokens[i].index, end: tokens[i].index + token.length });
      }
    }
  }
  for (const [alias, original] of aliases.reverse()) {
    if (protectedNames.has(alias)) protectedNames.add(original);
  }
  return Map.groupBy([...sites.filter(s => !protectedNames.has(s.name)), ...vectors], s => s.name);
}

export function tuneField(expression, sites, method, window, factor = false) {
  if (!sites?.length || !Number.isSafeInteger(window) || window < 2) throw new Error("Field hoặc cửa sổ không hợp lệ.");
  const replacements = sites.toSorted((a, b) => b.start - a.start);
  const groups = factor && sites.length > 1 ? Map.groupBy(sites, ({ start, end }) => expression.slice(start, end)) : new Map();
  const declarations = [];
  const aliases = new Map();
  const words = groups.size ? tokenize(expression).map(token => token[0].toLowerCase()) : [];
  const locals = new Set(words.filter((word, index) =>
    (index === 0 || words[index - 1] === ";") && words[index + 1] === "="));
  const names = new Set(words);
  let nextAlias = 1;
  let code = expression;
  for (const { start, end } of replacements) {
    const x = expression.slice(start, end);
    const params = { X: x, W: String(window), L: String(3 * window) };
    const render = template => template.replace(/\b[XYWL]\b/g, key => params[key]);
    params.Y = "(" + render(method.formula) + ")";
    let replacement = method.rule === "Y" ? params.Y : "(" + render(method.rule) + ")";
    // A field appearing several times can share one calculation. Do not
    // hoist a calculation if its inputs are bound by an earlier statement.
    if (groups.get(x)?.length > 1 && !(replacement.match(/\b[a-z_]\w*\b/gi) ?? []).some(name => locals.has(name.toLowerCase()))) {
      if (!aliases.has(x)) {
        let name;
        do { name = "ft_cached_" + nextAlias++; } while (names.has(name));
        aliases.set(x, name);
        declarations.push(name + " = " + replacement + ";");
      }
      replacement = aliases.get(x);
    }
    code = code.slice(0, start) + replacement + code.slice(end);
  }
  return [...declarations, code].join("\n");
}

const windowArg = new Map([
  ...["ts_mean", "ts_median", "ts_std_dev", "ts_min", "ts_max", "ts_delta", "ts_delay", "ts_rank", "ts_zscore",
    "ts_decay_linear", "ts_sum", "ts_backfill", "ts_arg_min", "ts_arg_max", "ts_quantile"].map(op => [op, 1]),
  ["ts_corr", 2], ["ts_covariance", 2],
]);

// Only literal windows and multipliers with a known numeric role are editable.
// Resolve local signal names so a field stays tunable after it is assigned.
export function fieldParameters(expression, fields = tunableFields(expression)) {
  const tokens = tokenize(expression);
  const inputs = new Map();
  for (const [field, sites] of fields) for (const site of sites) inputs.set(site.start, field);
  const byField = new Map([...fields.keys()].map(f => [f, []]));
  const aliases = new Map();
  const stack = [];
  let assigned, dependencies = new Set();
  const add = (names, token, kind) => {
    const shared = [...names].length > 1;
    for (const f of names) byField.get(f).push({ kind, start: token.index, length: token[0].length, value: Number(token[0]), shared });
  };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i], word = t[0], prev = tokens[i-1]?.[0], next = tokens[i+1]?.[0];
    if ((prev === ";" || i === 0) && next === "=") assigned = word;
    if (word === ";") {
      if (assigned) aliases.set(assigned, dependencies);
      assigned = undefined;
      dependencies = new Set();
    } else if (word === "(") {
      stack.push({ op: prev, arg: 0, fields: new Set() });
    } else if (word === ")") {
      stack.pop();
    } else if (word === ",") {
      if (stack.length) stack.at(-1).arg++;
    } else {
      const names = inputs.has(t.index) ? [inputs.get(t.index)] : aliases.get(word) ?? [];
      for (const f of names) {
        dependencies.add(f);
        for (const call of stack) call.fields.add(f);
      }
      const call = stack.at(-1);
      if (call && call.arg === windowArg.get(call.op) && prev === "," && [",", ")"].includes(next) && /^\d+$/.test(word)) {
        add(call.fields, t, "window");
      }
      // A multiplier must attach to a single field or local, not only the
      // first token of a call or of a number in scientific notation.
      if (next !== "(") {
        const literal = prev === "*" && tokens[i-3]?.[0] !== "/" ? tokens[i-2] : next === "*" ? tokens[i+2] : null;
        if (literal && /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(literal[0])) add(names, literal, "weight");
      }
    }
  }
  return byField;
}

export function adjustParameter(expression, parameter, direction) {
  const up = direction === "up";
  const { value, start, length, kind } = parameter;
  let adjusted;
  if (kind === "window") adjusted = up ? Math.max(value + 1, Math.round(value * 1.5)) : Math.max(1, Math.round(value / 1.5));
  else adjusted = Number((up ? value * 1.25 : value * 0.8).toPrecision(8));
  if (!Number.isFinite(adjusted) || (up ? adjusted <= value : adjusted >= value)) return null;
  return { expression: expression.slice(0, start) + adjusted + expression.slice(start + length), adjusted };
}

function hash(key) {
  return createHash("sha256").update(key).digest().readUInt32BE(0);
}

function tuningGoalScore(job) {
  const { sharpe, fitness } = job.result.training;
  return Math.min(sharpe / 1.25, fitness);
}

const methodCost = new Map(fieldMethods.map(m => [m.id, expressionOperations(m.formula + ";" + m.rule).count]));
function* modifications(expression, field, sites, parameters, profiles, gate, tried, budget) {
  const direct = { LOW_TURNOVER: ["window", "down"], HIGH_TURNOVER: ["window", "up"],
    CONCENTRATED_WEIGHT: ["weight", "down"] }[gate];
  if (direct && !tried.some(j => j.candidate.fieldTuning.field === field && j.candidate.fieldTuning.parameter)) {
    for (const parameter of parameters.filter(p => p.kind === direct[0] && !p.shared)) {
      const edit = adjustParameter(expression, parameter, direct[1]);
      if (edit) yield { expression: edit.expression, methodId: direct.join("-"), parameter: { ...parameter, adjusted: edit.adjusted } };
    }
  }
  const distinctInputs = new Set(sites.map(({ start, end }) => expression.slice(start, end))).size;
  for (const { id, method, window } of profiles) {
    if (methodCost.get(method.id) * distinctInputs > budget) continue;
    yield { expression: tuneField(expression, sites, method, window, true), methodId: method.id, profileId: id, window };
  }
}

export function fieldTuningCandidates(universe, history, account, screen, issue = simulationRules(history, settings), operatorLimit = maxOperations) {
  const unavailable = new Set(fieldMethods.filter(m => issue(m.formula + ";" + m.rule)).map(m => m.id));
  const local = history.filter(j => j.candidate.settings.universe === universe);
  const trials = local.filter(j => j.candidate.fieldTuning);
  const byParent = Map.groupBy(trials, j => j.candidate.fieldTuning.parentId);
  const outcomes = new Map();
  for (const { result, candidate } of trials) {
    const { gate, methodId } = candidate.fieldTuning;
    const check = result?.checks?.find(c => c.name === gate);
    if (!["PASS", "FAIL"].includes(check?.result)) continue;
    const key = gate + ":" + methodId;
    const record = outcomes.get(key) ?? { wins: 0, count: 0 };
    record.count++;
    if (check.result === "PASS") record.wins++;
    outcomes.set(key, record);
  }
  const checked = new Set(local.map(j => j.alpha_id).filter(Boolean));
  const submitted = new Set(account.filter(a => a.submitted).map(a => a.alphaId));
  const parents = local.concat(account.filter(a => !a.submitted && !checked.has(a.alphaId) && a.expression &&
    a.settings?.universe === universe).map(a => ({ alpha_id: a.alphaId, state: a.evaluation?.state,
      result: a.evaluation, candidate: { family: "draft-" + a.alphaId, expression: a.expression, settings: a.settings } })))
    .filter(j => j.alpha_id && !submitted.has(j.alpha_id) && j.state === "REJECTED" && !j.candidate.fieldTuning && !j.candidate.floorStudy && j.candidate.expression
      && j.candidate.settings.region === "USA" && j.candidate.settings.delay === 1
      && j.result?.training?.fitness >= 0.7 && j.result.training.sharpe >= 1.05);
  const known = new Set([...local.map(j => j.candidate), ...account.filter(a => a.expression)]
    .map(c => simulationIdentity(c.expression, c.settings)));
  const proposals = new Map();
  const families = new Set();
  for (const parent of parents.sort((a,b) => tuningGoalScore(b) - tuningGoalScore(a) || a.alpha_id.localeCompare(b.alpha_id))) {
    const { candidate, alpha_id: id } = parent;
    const family = "field-tune-" + candidate.family;
    if (families.has(family) || screen.blocked.has(family) || issue(candidate.expression)) continue;
    const budget = operatorLimit - expressionOperations(candidate.expression).count;
    if (budget < 0) continue;
    const tried = byParent.get(id) ?? [];
    if (tried.some(j => j.state !== "REJECTED")) continue;
    const failed = new Set(parent.result.failed?.map(c => c.name));
    if (screen.blocked.has(candidate.family) && !screen.overlaps.has(id) && !failed.has("SELF_CORRELATION")) continue;
    const gates = failed.has("SELF_CORRELATION") ? ["SELF_CORRELATION"] : [...failed];
    const attempts = (key, value) => tried.filter(j => j.candidate.fieldTuning[key] === value).length;
    const remainingGates = gates.filter(g => profilesByGate.has(g) && (proposals.get(g)?.length ?? 0) < 12);
    if (!remainingGates.length) continue;
    const fields = tunableFields(candidate.expression);
    if (!fields.size) continue;
    const parameters = fieldParameters(candidate.expression, fields);
    remainingGates.sort((a,b) => attempts("gate", a) - attempts("gate", b)
      || (proposals.get(a)?.length ?? 0) - (proposals.get(b)?.length ?? 0));
    // Reopen further experiments only while the previous block of probes
    // resolved at least one targeted gate. Count official checks, not Test scores.
    const block = Math.max(3, fields.size, remainingGates.length);
    const measured = tried.filter(j => j.result?.checks?.length);
    if (measured.length >= block && !measured.sort((a,b) => (a.updated_at ?? 0) - (b.updated_at ?? 0))
      .slice((Math.floor(measured.length / block) - 1) * block, Math.floor(measured.length / block) * block)
      .some(j => j.result?.checks?.some(c => c.name === j.candidate.fieldTuning.gate && c.result === "PASS"))) continue;
    const orderedFields = [...fields].sort(([a], [b]) => attempts("field", a) - attempts("field", b) || hash(id+a) - hash(id+b));
    let found;
    for (const gate of remainingGates) {
      const score = m => {
        const record = outcomes.get(gate + ":" + m.id);
        return ((record?.wins ?? 0) + 1) / ((record?.count ?? 0) + 2);
      };
      const options = profilesByGate.get(gate).filter(p => !unavailable.has(p.method.id)).map(profile => ({ profile, score: score(profile.method),
        attempts: attempts("methodId", profile.method.id), order: hash(id + profile.id) }))
        .sort((a,b) => b.score - a.score || a.attempts - b.attempts || a.order - b.order)
        .map(row => row.profile);
      for (const [field, sites] of orderedFields) {
        for (const { expression, ...edit } of modifications(candidate.expression, field, sites, parameters.get(field), options, gate, tried, budget)) {
          const proposalId = ["field-tune", universe, id, field, edit.methodId, edit.parameter?.start ?? edit.window].join(":");
          if (tried.some(j => j.candidate.id === proposalId) || issue(expression)
            || (operatorLimit < maxOperations && expressionOperations(expression).count > operatorLimit)) continue;
          const identity = simulationIdentity(expression, candidate.settings);
          if (known.has(identity)) continue;
          known.add(identity);
          found = { id: proposalId, engine: "v2", family, expression, settings: candidate.settings,
            features: expressionFeatures(expression), fieldTuning: { parentId: id, gate, direction: objectives[gate][1], field, ...edit },
            thesis: candidate.thesis ?? "Test an observed input in an existing account Alpha.",
            experiment: [gate, field, edit.methodId].join(" · "), risk: "A change to an input can also move turnover, coverage and other gates." };
          break;
        }
        if (found) break;
      }
      if (found) break;
    }
    if (found) {
      const group = proposals.get(found.fieldTuning.gate) ?? [];
      group.push(found);
      proposals.set(found.fieldTuning.gate, group);
      families.add(family);
    }
  }
  const batch = [];
  for (let i = 0; i < 12 && batch.length < 12; i++) {
    for (const group of proposals.values()) if (group[i]) batch.push(group[i]);
  }
  return batch.slice(0, 12);
}
