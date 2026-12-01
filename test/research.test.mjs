import assert from "node:assert/strict";
import { mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BrainClient, BrainError, BrainNetworkError } from "../lib/brain.mjs";
import { assessResearch, dailyPnl, evaluate, trainingPnl } from "../lib/evaluate.mjs";
import { canonicalSignal, expressionFeatures, rankCandidates, simulationIdentity } from "../lib/hypotheses.mjs";
import { benchmark, operatorCalls } from "../lib/benchmark.mjs";
import { ResearchStore } from "../lib/store.mjs";
import { plan, run, syncAccount } from "../lib/workflow.mjs";

const passChecks = [
  "LOW_SHARPE", "LOW_FITNESS", "LOW_TURNOVER", "HIGH_TURNOVER", "CONCENTRATED_WEIGHT",
  "LOW_SUB_UNIVERSE_SHARPE", "SELF_CORRELATION", "MATCHES_COMPETITION",
].map((name) => ({ name, result: "PASS" }));

function response(data, body = {}) {
  return new Response(data == null ? null : JSON.stringify(data), body);
}

function pnlRecord(change) {
  let cumulative = 600;
  const records = Array.from({ length: 740 }, (_, index) => {
    const day = new Date(Date.UTC(2021, 0, 1 + index)).toISOString().slice(0, 10);
    cumulative += change(index);
    return [day, cumulative];
  });
  return { schema: { properties: [{ name: "date" }, { name: "pnl" }] }, records };
}

function verified(store, candidate, alphaId, daily) {
  let job = store.enqueue(candidate);
  job = store.update(job, "CHECKING", { alphaId });
  return store.archive(job, evaluate({ is: { checks: passChecks }, test: { sharpe: 1.1 } }), daily);
}

const brokenConnection = code => new TypeError("fetch failed", { cause: Object.assign(new Error("transport"), { code }) });

test("safe reads retry transport errors and a simulation POST keeps its uncertainty explicit", async () => {
  const attempts = [];
  const brain = new BrainClient(async (url, request) => {
    attempts.push([request.method, url.pathname]);
    if (request.method === "GET" && attempts.length === 2) return response({ id: "READ" });
    throw brokenConnection(request.method === "POST" ? "ECONNRESET" : "UND_ERR_SOCKET");
  }, async () => {});
  assert.deepEqual(await brain.alpha("READ"), { id: "READ" });
  await assert.rejects(brain.start({ expression: "rank(close)", settings: {} }),
    error => error instanceof BrainNetworkError && !error.notSent && /POST \/simulations \(ECONNRESET\)/.test(error.message));
  assert.equal(attempts.filter(([method]) => method === "POST").length, 1);
  const noDns = new BrainClient(async () => { throw brokenConnection("ENOTFOUND"); });
  await assert.rejects(noDns.start({ expression: "rank(close)", settings: {} }), error => error.notSent === true);
});

test("an interrupted simulation POST does not stop existing simulations or get replayed", async () => {
  const store = new ResearchStore(":memory:");
  try {
    const [{ candidate: a }] = plan(store, "TOP3000");
    store.enqueue(a);
    let requests = 0;
    const brain = {
      async start() {
        if (++requests === 1) return { location: "first", retrySeconds: 0.3 };
        throw new BrainNetworkError("POST", "/simulations", brokenConnection("ECONNRESET"));
      },
      async simulation() { return { alphaId: "FINISHED" }; },
      async alpha(id) { return { id, name: "Alpha 01", regular: { code: a.expression }, settings: a.settings, is: { checks: passChecks } }; },
      async pnl() { return { data: null }; },
    };
    const result = await run(store, brain, { universe: "TOP3000", parallel: 3, limit: 3, waitSeconds: 2 });
    assert.equal(requests, 2);
    assert.equal(result.started, 1);
    assert.equal(result.resync, true);
    assert.equal(store.job(a.id).state, "SUBMITTABLE");
    const unresolved = store.history().find(job => job.state === "NEEDS_REVIEW");
    assert.ok(unresolved && !unresolved.simulation_url);
    const candidate = unresolved.candidate;
    const draft = id => ({ id, status: "UNSUBMITTED", regular: { code: candidate.expression }, settings: candidate.settings,
      dateCreated: new Date().toISOString() });
    const sync = (...entries) => syncAccount(store, { async *accountAlphas() { yield* entries; } });
    await sync(draft("MATCH1"), draft("MATCH2"));
    assert.equal(store.job(unresolved.id).state, "NEEDS_REVIEW");
    await sync({ ...draft("OLD"), dateCreated: "2020-01-01T00:00:00Z" }, draft("MATCH1"),
      { ...draft("SETTINGS2"), settings: { ...candidate.settings, testPeriod: "P2Y" } });
    assert.equal(store.job(unresolved.id).state, "CHECKING");
    assert.equal(store.job(unresolved.id).alpha_id, "MATCH1");
    assert.equal(requests, 2);
    assert.notEqual(unresolved.id, a.id);
  } finally { store.close(); }
});

test("a connection failure reading an Alpha keeps the transition to CHECKING", async () => {
  const store = new ResearchStore(":memory:");
  try {
    const [{ candidate }] = plan(store, "TOP3000");
    store.update(store.enqueue(candidate), "SIMULATING", { location: "first" });
    const brain = {
      async simulation() { return { alphaId: "FRESH" }; },
      async alpha() { throw new BrainNetworkError("GET", "/alphas/FRESH", brokenConnection("UND_ERR_SOCKET")); },
      async start() { assert.fail("Should finish the deferred read before starting another simulation"); },
    };
    const result = await run(store, brain, { universe: "TOP3000", parallel: 3, limit: 2, waitSeconds: 1 });
    assert.equal(result.started, 0);
    assert.equal(store.job(candidate.id).state, "CHECKING");
    assert.equal(store.job(candidate.id).alpha_id, "FRESH");
    assert.ok(result.retryAt > Date.now());
  } finally { store.close(); }
});

test("OS, holdout and overall grade are recorded separately, including absent period grades", () => {
  const result = evaluate({grade:"average", test:{sharpe:2.1}, os:{sharpe:0.71,grade:"good"}});
  assert.equal(result.grade,"AVERAGE");
  assert.equal(result.holdout.sharpe,2.1);
  assert.equal(result.os.grade,"GOOD");
  assert.equal(result.os.sharpe,0.71);
  assert.equal(evaluate({grade:"GOOD",os:{fitness:1.8}}).os.grade,null);
  assert.equal(evaluate({test:{sharpe:2}}).os,null);
});

test("strict submission rereads the live pre-submit grade and counts only confirmed Good or better", async () => {
  const store = new ResearchStore(":memory:");
  try {
    const ids = ["AVG","MISSING","STRONG"];
    const candidates = plan(store,"TOP3000").slice(0,3).map(r=>r.candidate);
    ids.forEach((id,i) => verified(store,candidates[i],id,[]));
    store.updateArchivedGrade("AVG","GOOD");
    const sent = [];
    const brain = {
      async alpha(id) {
        const c = candidates[ids.indexOf(id)];
        return {id, grade:{AVG:"AVERAGE",STRONG:"EXCELLENT"}[id], status:sent.includes(id)?"ACTIVE":"UNSUBMITTED",
          dateSubmitted:sent.includes(id)?"2026-11-28":null, settings:c.settings, regular:{code:c.expression}, is:{checks:passChecks,fitness:2}};
      },
      async checks() {return {data:{checks:passChecks}};},
      async submit(id) {sent.push(id);return {};},
    };
    await run(store,brain,{universe:"TOP3000",waitSeconds:1,limit:0,autoSubmit:true,goodOnly:true});
    assert.deepEqual(sent,["STRONG"]);
    assert.equal(store.countSubmittable("TOP3000",true),1);
    assert.equal(store.countSubmittable("TOP3000"),3);
    assert.equal(store.countSubmitted("TOP3000",true),1);
    assert.equal(store.submission("AVG"),undefined);
    assert.equal(store.setTarget("TOP3000",1,false,false,true).baseline,1);
  } finally {store.close();}
});

test("BRAIN controls eligibility, including pending checks and its Sharpe exception", () => {
  const alpha = { is: { checks: passChecks.slice(0, -2), sharpe: 1.84 } };
  assert.equal(evaluate(alpha).state, "CHECKING");
  const pending = evaluate(alpha, {
    checks: [
      { name: "SELF_CORRELATION", result: "PENDING" },
      { name: "MATCHES_COMPETITION", result: "PASS" },
    ],
  });
  assert.deepEqual(pending.pending, ["SELF_CORRELATION"]);
  const passed = evaluate(alpha, {
    is: { checks: [
      { name: "SELF_CORRELATION", result: "PASS", value: 0.801 },
      { name: "MATCHES_COMPETITION", result: "PASS", competitions: [{ id: "challenge" }] },
    ] },
  });
  assert.equal(passed.state, "SUBMITTABLE");
  assert.equal(evaluate(alpha, [{ name: "LOW_SHARPE", result: "FAIL" }]).state, "REJECTED");
  assert.equal(evaluate({ is: { checks: passChecks } }, [
    { name: "MATCHES_COMPETITION", result: "PASS", competitions: [{ id: "iqc" }] },
  ]).state, "REJECTED");
});

test("PnL comparisons use increments, aligned intervals and absolute correlation", () => {
  const positive = dailyPnl(pnlRecord((day) => 3 + 4 * Math.sin(day / 7)));
  const negative = dailyPnl(pnlRecord((day) => -3 - 4 * Math.sin(day / 7)));
  assert.equal(positive.length, 739);
  assert.ok(Math.abs(positive[0][2] - (3 + 4 * Math.sin(1 / 7))) < 1e-9);
  const findings = assessResearch(positive, [{ alphaId: "OPPOSITE", daily: negative }], "FRESH");
  assert.equal(findings.novelty, "SIMILAR");
  assert.ok(findings.closest.correlation < -0.999);
  assert.equal(findings.consistent, true);
  assert.equal(assessResearch(positive, [{ alphaId: "SHORT", daily: positive.slice(0, 120) }], "FRESH").novelty, "UNVERIFIED");
});

test("the planner skips exact archived expressions and generates evidence-based blends", () => {
  const store = new ResearchStore(":memory:");
  try {
    const pool = plan(store, "TOP3000").map(({ candidate }) => candidate);
    const assets = pool.find(({ family }) => family === "capital-discipline");
    const accruals = pool.find(({ family }) => family === "accrual-quality");
    verified(store, assets, "ASSET1", dailyPnl(pnlRecord((day) => 2 + Math.sin(day / 5))));
    verified(store, accruals, "CASH1", dailyPnl(pnlRecord((day) => 2 + Math.cos(day / 17))));
    const choices = plan(store, "TOP3000");
    assert.ok(!choices.some(({ candidate }) => [assets.id, accruals.id].includes(candidate.id)));
    assert.ok(choices.some(({ candidate }) => candidate.family.includes("+")
      && Math.abs(candidate.parentCorrelation) < 0.35
      && candidate.expression.includes("a_leg_") && candidate.expression.includes("b_leg_")));
    store.bindAccount("mine");
    assert.throws(() => store.bindAccount("someone-else"), /tài khoản BRAIN khác/);
  } finally {
    store.close();
  }
});

test("the second process can read archived Alpha evidence from SQLite", () => {
  const folder = mkdtempSync(join(tmpdir(), "brain-research-"));
  const path = join(folder, "research.sqlite");
  try {
    const writer = new ResearchStore(path);
    const candidate = plan(writer, "TOP3000")[0].candidate;
    try {
      verified(writer, candidate, "LATEST", dailyPnl(pnlRecord((day) => 2 + Math.sin(day / 3))));
    } finally {
      writer.close();
    }
    const reader = new ResearchStore(path);
    try {
      assert.equal(reader.references()[0].alphaId, "LATEST");
      assert.ok(!plan(reader, "TOP3000").some((choice) => choice.candidate.id === candidate.id));
    } finally {
      reader.close();
    }
  } finally {
    unlinkSync(path);
    rmdirSync(folder);
  }
});

test("simulated BRAIN flow resumes an incomplete check and archives exactly once", async () => {
  const requests = [];
  let simulation;
  let remoteName;
  let releaseCheck = false;
  const brain = new BrainClient(async (url, request) => {
    requests.push(`${request.method} ${url.pathname}`);
    if (url.pathname === "/authentication") {
      return response({ user: { id: "local-test" } }, { status: 201, headers: { "Set-Cookie": "t=test; Secure" } });
    }
    assert.equal(request.headers.Cookie, "t=test");
    if (url.pathname === "/users/self/alphas") {
      const nextPage = url.searchParams.get("offset") === "1";
      const row = nextPage
        ? { id: "DRAFT1", name: "Alpha 07", status: "UNSUBMITTED", regular: { code: "rank(volume)" } }
        : { id: "SEED1", name: "Alpha 04", status: "ACTIVE", regular: { code: "-rank(close)" } };
      return response({
        results: [{ ...row, settings: { region: "USA", universe: "TOP3000", delay: 1 } }],
        count: 2,
      });
    }
    if (request.method === "POST" && url.pathname === "/simulations") {
      simulation = JSON.parse(request.body);
      return response(null, { status: 201, headers: { Location: "/simulations/42" } });
    }
    if (url.pathname === "/simulations/42") return response({ alpha: "NEWSIM1", status: "COMPLETE" });
    if (url.pathname === "/alphas/NEWSIM1") {
      if (request.method === "PATCH") {
        remoteName = JSON.parse(request.body).name;
        return response(null, { status: 204 });
      }
      return response({
        id: "NEWSIM1", name: remoteName, settings: simulation.settings, regular: { code: simulation.regular },
        is: { checks: passChecks.filter(({ name }) => name !== "SELF_CORRELATION"), fitness: 1.4 },
        test: { sharpe: 1.2 },
      });
    }
    if (url.pathname === "/alphas/NEWSIM1/check") {
      return response({ is: { checks: [{ name: "SELF_CORRELATION", result: releaseCheck ? "PASS" : "PENDING" }] } });
    }
    if (url.pathname.endsWith("/recordsets/pnl")) {
      return response(pnlRecord((day) => 3 + Math.sin(day / 9)));
    }
    assert.fail(`Unexpected request: ${request.method} ${url.pathname}`);
  });
  const store = new ResearchStore(":memory:");
  const settings = { universe: "TOP3000", limit: 1, waitSeconds: 5 };
  try {
    store.bindAccount(await brain.login("local@example.test", "test-only"));
    assert.deepEqual(await syncAccount(store, brain), { total: 2, submitted: 1, unsubmitted: 1 });
    assert.equal(store.accountAlphas().find(({ alphaId }) => alphaId === "DRAFT1").expression, "rank(volume)");
    await run(store, brain, settings);
    const [checking] = store.history();
    assert.equal(checking.state, "CHECKING");
    assert.equal(store.references().length, 1);
    releaseCheck = true;
    store.update(checking, "CHECKING", { retryAt: 0 });
    await run(store, brain, { ...settings, limit: 0 });
    const [saved] = store.history();
    assert.equal(saved.state, "SUBMITTABLE");
    assert.equal(saved.result.research.novelty, "SIMILAR");
    assert.equal(saved.result.holdout.sharpe, 1.2);
    assert.equal(store.references().length, 2);
    assert.equal(remoteName, "Alpha 08");
    assert.equal(store.alphaName(saved.id).name, "Alpha 08");
    assert.equal(requests.filter((line) => line.startsWith("PATCH ")).length, 1);
    assert.deepEqual(requests.filter((line) => line.startsWith("POST ")),
      ["POST /authentication", "POST /simulations"]);
  } finally {
    store.close();
  }
});

test("the target counts new PASS Alphas, persists on retry and stops before over-running", async () => {
  const store = new ResearchStore(":memory:");
  try {
    const candidate = plan(store, "TOP3000")[0].candidate;
    verified(store, candidate, "OLD1", []);
    const goal = store.setTarget("TOP3000", 2);
    assert.deepEqual(goal, { baseline: 1, desired: 2 });
    let started = 0;
    let recentCandidate;
    const brain = {
      async start(proposed) {
        started++;
        recentCandidate = proposed;
        return { alphaId: `NEW${started}` };
      },
      async alpha(id) {
        return {
          id,
          settings: recentCandidate.settings,
          regular: { code: recentCandidate.expression },
          is: { checks: started === 1
            ? passChecks.map((check) => check.name === "LOW_SHARPE" ? { ...check, result: "FAIL" } : check)
            : passChecks },
        };
      },
      async rename() {},
      async pnl() { return { data: null }; },
    };
    const options = { universe: "TOP3000", limit: 7, waitSeconds: 5, targetTotal: goal.baseline + goal.desired };
    await run(store, brain, options);
    assert.equal(started, 3);
    assert.equal(store.countSubmittable("TOP3000"), 3);
    assert.deepEqual(store.setTarget("TOP3000", 2), goal);
    assert.equal((await run(store, brain, options)).started, 0);
    assert.deepEqual(store.setTarget("TOP3000", 1, true), { baseline: 3, desired: 1 });
  } finally {
    store.close();
  }
});

test("tuning changes the experiment based on training and leaves good holdout alone", () => {
  const store = new ResearchStore(":memory:");
  try {
    const initial = plan(store, "TOP3000").map(({ candidate }) => candidate)
      .find(({ family }) => family === "option-demand");
    const result = evaluate({
      is: { checks: passChecks.map((check) => check.name === "LOW_FITNESS"
        ? { ...check, result: "FAIL" } : check) },
      train: { sharpe: 1.45, fitness: 0.93, turnover: 0.24 },
      test: { sharpe: 3.5 },
    });
    store.update(store.enqueue(initial), "REJECTED", { result, alphaId: "PARENT1" });
    const next = plan(store, "TOP3000").map(({ candidate }) => candidate)
      .find(({ family }) => family === "option-demand");
    assert.equal(next.tuning.profile, "stable");
    assert.equal(next.tuning.parentAlphaId, "PARENT1");
    assert.ok(next.settings.decay > initial.settings.decay);
    assert.notEqual(next.expression, initial.expression);
  } finally {
    store.close();
  }
});

test("the planner uses prior BRAIN drafts as evidence for parameter tuning", () => {
  const store = new ResearchStore(":memory:");
  try {
    const initial = plan(store, "TOP3000").map(({ candidate }) => candidate)
      .find(({ family }) => family === "capital-discipline");
    store.rememberAccountAlpha({
      alphaId: "EXTERNAL1",
      name: "Alpha 09",
      settings: initial.settings,
      expression: initial.expression,
      evaluation: evaluate({}, [{ name: "LOW_SUB_UNIVERSE_SHARPE", result: "FAIL" }]),
      submitted: false,
    });
    const next = plan(store, "TOP3000").map(({ candidate }) => candidate)
      .find(({ family }) => family === "capital-discipline");
    assert.equal(next.tuning.profile, "robust");
    assert.equal(next.tuning.parentAlphaId, "EXTERNAL1");
    assert.notEqual(next.expression, initial.expression);
  } finally {
    store.close();
  }
});

test("an exhausted study can retry a near-pass by changing only Decay", () => {
  const store = new ResearchStore(":memory:");
  try {
    const baseline = plan(store, "TOP3000").map(({ candidate }) => candidate)
      .find(({ family }) => family === "option-demand");
    const nearPass = evaluate({
      is: {
        checks: passChecks.map((check) => check.name === "LOW_FITNESS" ? { ...check, result: "FAIL" } : check),
        sharpe: 1.76, fitness: 0.96, turnover: 0.30,
      },
      train: { sharpe: 1.83, fitness: 1.04, turnover: 0.30 },
    });
    for (const profile of ["baseline", "stable", "robust"]) {
      const candidate = { ...baseline, id: `${baseline.id}:${profile}`, tuning: { ...baseline.tuning, profile } };
      const job = store.enqueue(candidate);
      store.update(job, "REJECTED", { result: nearPass, alphaId: `PARENT${profile}` });
    }
    const retry = plan(store, "TOP3000")[0].candidate;
    assert.equal(retry.continuation.parameter, "decay");
    assert.equal(retry.expression, baseline.expression);
    assert.deepEqual(retry.settings, { ...baseline.settings, decay: baseline.settings.decay + 2 });

    const pending = store.enqueue(retry);
    assert.ok(!plan(store, "TOP3000").some(({ candidate }) => candidate.continuation));
    store.update(pending, "REJECTED", {
      result: { ...nearPass, training: { sharpe: 1.85, fitness: 1.09, turnover: 0.25 } },
      alphaId: "FURTHER1",
    });
    const followUps = plan(store, "TOP3000").map(({ candidate }) => candidate)
      .filter((candidate) => candidate.continuation);
    assert.ok(followUps.some(({ continuation }) => continuation.step === 2));
    assert.ok(followUps.some(({ continuation }) => continuation.parameter === "vwapWindow"));
  } finally {
    store.close();
  }
});

test("the planner gives a reserved-variable error one syntax-only repair", () => {
  const store = new ResearchStore(":memory:");
  try {
    const initial = plan(store, "TOP3000").map(({ candidate }) => candidate)
      .find(({ family }) => family === "operating-efficiency");
    const result = { message: 'Attempted to use reserved variable name: "efficiency_score".' };
    store.update(store.enqueue(initial), "REJECTED", { result });
    const repaired = plan(store, "TOP3000")[0].candidate;
    assert.equal(repaired.repair.parentCandidateId, initial.id);
    assert.ok(!repaired.expression.includes("efficiency_score"));
    assert.deepEqual(repaired.features, initial.features);
    assert.deepEqual(repaired.settings, initial.settings);
    store.update(store.enqueue(repaired), "REJECTED", { result });
    assert.ok(!plan(store, "TOP3000").some(({ candidate }) => candidate.repair));
  } finally {
    store.close();
  }
});

test("formula similarity identifies fields from account Alphas outside the local catalog", () => {
  const features = expressionFeatures(
    'new_score = ts_mean(anl83_future_estimate, 5); group_rank(add(new_score, cashflow_op, filter=true), industry)',
  );
  assert.deepEqual(features.fields, ["anl83_future_estimate", "cashflow_op"]);
  assert.deepEqual(features.operators, ["add", "group_rank", "ts_mean"]);
});

test("the research generator replenishes distinct candidates after fixed studies are exhausted", () => {
  const store = new ResearchStore(":memory:");
  try {
    const fixed = plan(store, "TOP3000", "legacy").filter(({ candidate }) => !candidate.search);
    assert.equal(fixed.length, 6);
    const weak = evaluate({ train: { sharpe: 0.2, fitness: 0.1 } }, [
      { name: "LOW_SHARPE", result: "FAIL" },
    ]);
    for (const { candidate } of fixed) store.update(store.enqueue(candidate), "REJECTED", { result: weak });
    const seen = new Set();
    for (let index = 0; index < 35; index++) {
      const candidate = plan(store, "TOP3000", "legacy")[0].candidate;
      assert.ok(candidate.search);
      const expressionAndSettings = JSON.stringify([candidate.expression, candidate.settings]);
      assert.ok(!seen.has(expressionAndSettings));
      seen.add(expressionAndSettings);
      store.update(store.enqueue(candidate), "REJECTED", { result: weak });
    }
    assert.equal(seen.size, 35);
    assert.ok(plan(store, "TOP3000", "legacy")[0].candidate.search);
  } finally {
    store.close();
  }
});

test("V2 generates layered signals and refines one axis using Train", () => {
  const store = new ResearchStore(":memory:");
  try {
    const initial = plan(store, "TOP3000").map(({ candidate }) => candidate).filter(({ engine }) => engine === "v2");
    assert.equal(initial.length, 9);
    assert.ok(initial.every(({ expression, policy }) => operatorCalls(expression) >= 10 && policy === "pnl-screened"));
    assert.ok(initial.some(({ family, expression }) => family === "far-iv-demand-coverage" && !expression.includes("implied_volatility_call_30")));
    store.rememberAccountAlpha({
      alphaId: "NEWS1", submitted: false, status: "UNSUBMITTED",
      expression: "rank(scl12_buzz)", settings: initial[0].settings,
    });
    assert.ok(plan(store, "TOP3000").some(({ candidate }) => candidate.family === "attention-conditioned-pressure"));
    assert.ok(plan(store, "TOP3000", "legacy").every(({ candidate }) => candidate.engine !== "v2"));

    const original = initial.find(({ family }) => family === "sell-impact-reversion");
    const result = evaluate({ train: { sharpe: 1.4, fitness: 0.85, turnover: 0.3 } },
      [{ name: "LOW_FITNESS", result: "FAIL" }]);
    store.update(store.enqueue(original), "REJECTED", { alphaId: "TRAIN1", result });
    const next = plan(store, "TOP3000").map(({ candidate }) => candidate).find(({ family }) => family === original.family);
    assert.equal(next.v2.parentAlphaId, "TRAIN1");
    assert.equal(next.expression, original.expression);
    assert.deepEqual(next.settings, { ...original.settings, decay: 10 });
  } finally {
    store.close();
  }
});

test("V2 combines different near-passes using aligned PnL from Train only", () => {
  const store = new ResearchStore(":memory:");
  try {
    const candidates = plan(store, "TOP3000").map(({ candidate }) => candidate).filter(({ engine }) => engine === "v2");
    const dates = { training: { endDate: "2021-12-31" }, holdout: { startDate: "2022-01-01" } };
    const a = dailyPnl(pnlRecord((index) => index < 365 ? Math.sin(index / 4) : 10 * Math.sin(index / 5)));
    const b = dailyPnl(pnlRecord((index) => index < 365 ? Math.cos(index / 13) : 10 * Math.sin(index / 5)));
    assert.ok(assessResearch(a, [{ alphaId: "OTHER", daily: b }], "FOCUS").closest.correlation > 0.8);
    const [left, right] = [a, b].map((series) => trainingPnl(series, dates));
    assert.ok(left.length >= 126 && left.every(([date]) => date < dates.holdout.startDate));
    assert.deepEqual(trainingPnl(a, {}), []);
    // Use compact, distinct parents whose combined expression fits the
    // platform limit. The first two V2 families alone cost 70 operations.
    const parents = ["skipped-residual-trend", "earnings-cash-confirmation"].map(family => candidates.find(c => c.family === family));
    for (const [index, daily] of [left, right].entries()) {
      const result = evaluate({ train: { sharpe: 1.5, fitness: 0.9 } }, [{ name: "LOW_FITNESS", result: "FAIL" }]);
      const job = store.enqueue(parents[index]);
      store.update(job, "REJECTED", { alphaId: `NEAR${index}`, result: { ...result, trainDaily: daily } });
    }
    const blend = plan(store, "TOP3000").map(({ candidate }) => candidate).find(({ id }) => id.startsWith("train-blend:"));
    assert.ok(blend && Math.abs(blend.parentCorrelation) < 0.35);
    assert.ok(blend.expression.includes("a_leg_") && blend.expression.includes("b_leg_"));
  } finally {
    store.close();
  }
});

test("benchmark counts completed simulations by cohort and detects renamed duplicate signals", () => {
  const candidate = { settings: { universe: "TOP3000" }, expression: "rank(ts_mean(returns, 3))" };
  const result = { metrics: { sharpe: 1.3 }, holdout: { fitness: 0.6, sharpe: 1 } };
  const history = [
    { candidate, state: "SUBMITTABLE", result },
    { candidate, state: "REJECTED", result },
    { candidate: { ...candidate, engine: "v2" }, state: "SUBMITTABLE", result },
    { candidate: { ...candidate, engine: "v2" }, state: "SIMULATING" },
    { candidate: { ...candidate, policy: "pnl-screened" }, state: "REJECTED", result },
  ];
  const report = benchmark("TOP3000", history);
  assert.equal(report.legacy.simulated, 2);
  assert.equal(report.v2.simulated, 1);
  assert.equal(report.screened.simulated, 1);
  assert.equal(report.screened.qualified, 0);
  assert.equal(report.observedPassRateRatio, 2);
  assert.equal(report.v2.medianOperatorCalls, 2);
  assert.equal(canonicalSignal("a = rank(close); ts_mean(a,3)"), canonicalSignal("/* note */ z=rank(close); ts_mean(z, 3);"));
});

test("the generator changes only one parameter after strong Train and pivots away from correlated signals", () => {
  const store = new ResearchStore(":memory:");
  try {
    const routine = "session-dislocation";
    const seed = plan(store, "TOP3000").map(({ candidate }) => candidate).find(({ family }) => family === routine);
    const fit = evaluate({
      train: { sharpe: 1.45, fitness: 0.82, turnover: 0.25 },
    }, [{ name: "LOW_FITNESS", result: "FAIL" }]);
    const job = store.update(store.enqueue(seed), "REJECTED", { result: fit, alphaId: "STRONG1" });
    let choices = plan(store, "TOP3000").map(({ candidate }) => candidate).filter(({ family }) => family === routine);
    const refinement = choices.find(({ search }) => search.parentAlphaId === "STRONG1");
    assert.ok(refinement);
    assert.equal(refinement.expression, seed.expression);
    assert.deepEqual(refinement.settings, { ...seed.settings, decay: 8 });

    const correlated = evaluate({ train: fit.training }, [{ name: "SELF_CORRELATION", result: "FAIL", value: 0.8562 }]);
    store.update(job, "REJECTED", { result: correlated });
    choices = plan(store, "TOP3000").map(({ candidate }) => candidate);
    assert.ok(choices.length && choices.every(({ family }) => family !== routine));
    const legacy = plan(store, "TOP3000", "legacy").map(({ candidate }) => candidate)
      .filter(({ family }) => family === routine);
    assert.ok(legacy.length);
    assert.ok(legacy.every(({ search }) => search.parameters.gate !== seed.search.parameters.gate));
  } finally {
    store.close();
  }
});

test("screening uses independent formula observations against submitted Train PnL across universes", () => {
  const store = new ResearchStore(":memory:");
  try {
    const family = "residual-close-flow";
    const find = (universe) => plan(store, universe).find(({ candidate }) => candidate.family === family)?.candidate;
    const baseline = find("TOP3000");
    const pnl = dailyPnl(pnlRecord((index) => Math.sin(index / 4)));
    const trainDaily = pnl.slice(0, 250);
    const reference = { alphaId: "REF1", daily: pnl, settings: baseline.settings, expression: "rank(vwap)" };
    const rejected = evaluate({ train: { sharpe: 1.5, fitness: 0.98, turnover: 0.3 } },
      [{ name: "LOW_FITNESS", result: "FAIL" }]);
    const record = (candidate, alphaId) => store.update(store.enqueue(candidate), "REJECTED", {
      alphaId, result: { ...rejected, trainDaily },
    });

    record(baseline, "BASE1");
    record({ ...baseline, id: "DECAY2", settings: { ...baseline.settings, decay: 11 } }, "DECAY2");
    store.rememberSubmitted(reference);
    assert.ok(find("TOP1000"));

    record({ ...baseline, id: "SIGNAL3", expression: baseline.expression.replace("ts_mean(q2_close, 3)", "ts_mean(q2_close, 5)") },
      "SIGNAL3");
    assert.equal(find("TOP3000"), undefined);
    assert.equal(find("TOP1000"), undefined);
    assert.ok(plan(store, "TOP3000").some(({ candidate }) => candidate.family === "skipped-residual-trend"));
  } finally {
    store.close();
  }
});

test("the default planner caps weak legacy parameter sweeps and keeps the explicit legacy mode", () => {
  const store = new ResearchStore(":memory:");
  try {
    const family = "range-closing-pressure";
    const seen = ({ candidate }) => candidate.search?.routine === family && candidate.search.parameters.gate === "range";
    const initial = plan(store, "TOP3000", "legacy").find(seen).candidate;
    const weak = evaluate({ train: { sharpe: 0.9, fitness: 0.5 } }, [{ name: "LOW_FITNESS", result: "FAIL" }]);
    for (const decay of [3, 5]) {
      const candidate = { ...initial, id: `weak-${decay}`, settings: { ...initial.settings, decay } };
      store.update(store.enqueue(candidate), "REJECTED", { alphaId: `WEAK${decay}`, result: weak });
    }
    assert.equal(plan(store, "TOP3000").some(seen), false);
    assert.equal(plan(store, "TOP3000", "legacy").some(seen), true);
  } finally {
    store.close();
  }
});

test("existing drafts use their original BRAIN IDs and stop the target only after official checks", async () => {
  const store = new ResearchStore(":memory:");
  try {
    const template = plan(store, "TOP3000")[0].candidate;
    const pending = passChecks.map((check) => check.name === "SELF_CORRELATION"
      ? { ...check, result: "PENDING" } : check);
    const remote = new Map();
    const checked = [];
    for (const [id, fitness] of [["DRAFTA", 1.5], ["DRAFTB", 1.3], ["DRAFTC", 1.05]]) {
      const alpha = {
        id, status: "UNSUBMITTED", settings: template.settings, regular: { code: template.expression },
        is: { checks: pending, sharpe: 1.5, fitness },
      };
      remote.set(id, alpha);
      store.rememberAccountAlpha({
        alphaId: id, status: alpha.status, expression: alpha.regular.code, settings: alpha.settings, evaluation: evaluate(alpha),
      });
    }
    const brain = {
      alpha: async (id) => remote.get(id),
      checks: async (id) => {
        checked.push(id);
        return { data: { checks: [{
          name: "SELF_CORRELATION", result: id === "DRAFTA" ? "FAIL" : "PASS",
        }] } };
      },
      pnl: async () => ({ data: pnlRecord(Math.sin) }),
      start: async () => assert.fail("A draft check must not create a duplicate simulation"),
      rename: async () => assert.fail("Draft checks must preserve the user's existing names"),
      submit: async () => assert.fail("Auto-submit is off"),
    };
    const result = await run(store, brain, { universe: "TOP3000", limit: 1, waitSeconds: 2, targetTotal: 1 });
    assert.equal(result.started, 0);
    assert.deepEqual(checked, ["DRAFTA", "DRAFTB"]);
    assert.equal(store.job("account-draft:DRAFTA").state, "REJECTED");
    assert.equal(store.job("account-draft:DRAFTB").state, "SUBMITTABLE");
    assert.equal(store.countSubmittable("TOP3000"), 1);
    assert.equal(benchmark("TOP3000", store.history()).legacy.simulated, 0);
  } finally {
    store.close();
  }
});

test("a strong IV draft with concentration failure is used for bounded coverage experiments", () => {
  const store = new ResearchStore(":memory:");
  try {
    const config = plan(store, "TOP3000")[0].candidate.settings;
    const expression = "implied_volatility_call_120 - implied_volatility_put_120";
    const result = evaluate({ is: { sharpe: 2.18, fitness: 1.5 } }, [
      { name: "CONCENTRATED_WEIGHT", result: "FAIL" }, { name: "LOW_SUB_UNIVERSE_SHARPE", result: "FAIL" },
    ]);
    store.rememberAccountAlpha({ alphaId: "IVSEED", status: "UNSUBMITTED", expression, settings: config, evaluation: result });
    const repair = () => plan(store, "TOP3000", "legacy").find(({ candidate }) => candidate.accountRepair)?.candidate;
    const first = repair();
    assert.equal(first.accountRepair.alphaId, "IVSEED");
    assert.ok(first.expression.includes(expression) && first.expression.includes("is_nan(rq_iv)"));
    const pending = store.enqueue(first);
    assert.equal(repair(), undefined);
    store.update(pending, "REJECTED", { alphaId: "REPAIR1", result });
    const second = repair();
    assert.notEqual(second.accountRepair.variant, first.accountRepair.variant);
    store.update(store.enqueue(second), "REJECTED", { alphaId: "REPAIR2", result });
    assert.equal(repair(), undefined);
  } finally {
    store.close();
  }
});

test("automation preserves the raw IV magnitude and reuses a manual simulation before adapting one setting", () => {
  const store = new ResearchStore(":memory:");
  try {
    const universe = "TOP3000";
    const config = plan(store, universe)[0].candidate.settings;
    const source = (alphaId, expression, result) => store.rememberAccountAlpha({
      alphaId, expression, evaluation: result, settings: config, status: "UNSUBMITTED",
    });
    const result = evaluate({ is: { sharpe: 2.18, fitness: 1.5 } }, [
      { name: "CONCENTRATED_WEIGHT", result: "FAIL" }, { name: "LOW_SUB_UNIVERSE_SHARPE", result: "FAIL" },
    ]);
    source("IV120", "implied_volatility_call_120 - implied_volatility_put_120", result);
    source("MIXED", "implied_volatility_call_30 - implied_volatility_put_120", result);
    const get = () => plan(store, universe).map(({ candidate }) => candidate).filter(({ signalRepair }) => signalRepair);
    const [base] = get();
    assert.equal(get().length, 1);
    assert.equal(base.signalRepair.sourceAlphaId, "IV120");
    assert.ok(base.expression.includes("group_neutralize(rk_smooth, rk_bucket)"));
    assert.ok(base.expression.includes("add(rk_core, 0.015 * rk_cov, filter=true)"));
    assert.ok(!base.expression.includes("rank(rk_smooth)"));

    const manual = base.expression.replaceAll("rk_", "manual_");
    const fitFail = evaluate({ is: { sharpe: 1.58, fitness: 0.92, turnover: 0.19 } }, [
      { name: "LOW_FITNESS", result: "FAIL" },
    ]);
    source("MANUAL", manual, fitFail);
    const [confirm] = get();
    assert.equal(confirm.signalRepair.parentAlphaId, "MANUAL");
    assert.equal(confirm.signalRepair.change, "decay");
    assert.equal(confirm.expression, base.expression);
    assert.deepEqual(confirm.settings, { ...base.settings, decay: base.settings.decay + 2 });
    store.update(store.enqueue(confirm), "REJECTED", { alphaId: "CONFIRM1", result: fitFail });
    assert.deepEqual(get(), []);
  } finally {
    store.close();
  }
});

test("discovery continues across families after weak results and uses only an eligible Train anchor after reopening", () => {
  const folder = mkdtempSync(join(tmpdir(), "brain-discovery-"));
  const path = join(folder, "research.sqlite");
  let store = new ResearchStore(path);
  try {
    const candidates = () => plan(store, "TOP3000").filter(({ candidate }) => candidate.discovery);
    const weak = evaluate({ train: { sharpe: 0.3, fitness: 0.1 }, test: { sharpe: 3, fitness: 2 } },
      [{ name: "LOW_FITNESS", result: "FAIL" }]);
    const seen = new Set();
    const domains = new Set();
    for (let index = 0; index < 16; index++) {
      const { candidate } = candidates()[0];
      assert.equal(candidate.discovery.stage, "probe");
      const signature = simulationIdentity(candidate.expression, candidate.settings);
      assert.ok(!seen.has(signature));
      seen.add(signature);
      domains.add(candidate.discovery.domain);
      store.update(store.enqueue(candidate), "REJECTED", { alphaId: `WEAKDISC${index}`, result: weak });
    }
    assert.ok(domains.size >= 4);

    const { candidate: promising } = candidates()[0];
    const strong = evaluate({ train: { sharpe: 1.5, fitness: 0.92, turnover: 0.157 }, test: { sharpe: -1.1, fitness: -0.1 } },
      [{ name: "LOW_FITNESS", result: "FAIL" }]);
    store.update(store.enqueue(promising), "REJECTED", { alphaId: "STRONGDISC", result: strong });
    store.close();
    store = new ResearchStore(path);

    const { candidate: confirm } = candidates()[0];
    assert.equal(confirm.discovery.stage, "confirmation");
    assert.equal(confirm.discovery.parentAlphaId, "STRONGDISC");
    assert.equal(confirm.expression, promising.expression);
    assert.deepEqual(confirm.settings, { ...promising.settings, decay: promising.settings.decay + 3 });
    store.update(store.enqueue(confirm), "REJECTED", { alphaId: "CONFIRMDISC", result: weak });
    assert.ok(candidates().every(({ candidate }) => candidate.discovery.stage === "probe"
      && !seen.has(simulationIdentity(candidate.expression, candidate.settings))));
    assert.ok(candidates().length);
    assert.ok(plan(store, "TOP3000", "legacy").every(({ candidate }) => !candidate.discovery));
  } finally {
    store.close();
    unlinkSync(path);
    rmdirSync(folder);
  }
});

test("near-pass option signals sharing a submitted exposure generate structural repairs instead of decay sweeps", () => {
  const store = new ResearchStore(":memory:");
  try {
    const universe = "TOP3000";
    const get = (engine) => plan(store, universe, engine).map(({ candidate }) => candidate);
    const near = get().find(({ family, discovery }) =>
      family === "discovery-short-option-demand" && discovery.control === "profitability");
    const seedExpression = "implied_volatility_call_120 - implied_volatility_put_120";
    const weightFail = evaluate({ is: { sharpe: 2.18, fitness: 1.5 } }, [
      { name: "CONCENTRATED_WEIGHT", result: "FAIL" },
    ]);
    store.rememberAccountAlpha({
      alphaId: "OPTNEAR", settings: near.settings, status: "UNSUBMITTED", expression: seedExpression, evaluation: weightFail,
    });
    const first = get("legacy").find(({ accountRepair }) => accountRepair?.variant === "defensive");
    store.update(store.enqueue(first), "REJECTED", { alphaId: "DEFENSIVE", result: weightFail });
    const far = get("legacy").find(({ accountRepair }) => accountRepair?.variant === "profitability");
    const daily = dailyPnl(pnlRecord((index) => Math.sin(index / 5))).slice(0, 300);
    store.rememberSubmitted({ alphaId: "PORTFOLIO", expression: "rank(ebitda / cap)", settings: near.settings, daily });
    const result = evaluate({ is: { sharpe: 1.38, fitness: 0.96 }, train: { sharpe: 1.5, fitness: 0.94, turnover: 0.16 } },
      [{ name: "LOW_FITNESS", result: "FAIL", value: 0.96, limit: 1 }]);
    const record = (candidate, alphaId) => store.update(store.enqueue(candidate), "REJECTED", {
      alphaId, result: { ...result, trainDaily: daily },
    });
    record(near, "NEAR30");
    assert.ok(!get().some(({ exposureRepair }) => exposureRepair));
    assert.ok(!get().some(({ discovery }) => discovery?.parentAlphaId === "NEAR30"));
    record(far, "NEAR120");
    const repairs = get().filter(({ exposureRepair }) => exposureRepair);
    assert.deepEqual(repairs.map(({ family }) => family).sort(), ["option-exposure-120", "option-exposure-30"]);
    for (const proposal of repairs) {
      assert.equal(proposal.exposureRepair.referenceId, "PORTFOLIO");
      assert.ok(proposal.expression.includes("group_neutralize(rq_signal, rq_value_group)"));
      assert.ok(!proposal.expression.includes("0.25 * rq_secondary") && !proposal.expression.includes("0.25 * rq_broad"));
    }
  } finally {
    store.close();
  }
});

test("rate limiting preserves the job without retrying a simulation POST", async () => {
  let attempts = 0;
  const brain = { start: async () => {
    attempts++;
    throw new BrainError("Rate limited", 429, 30);
  } };
  const store = new ResearchStore(":memory:");
  try {
    const settings = { universe: "TOP3000", limit: 1, waitSeconds: 5 };
    await assert.rejects(() => run(store, brain, settings), /Rate limited/);
    assert.equal(store.history()[0].state, "READY");
    assert.ok((await run(store, brain, settings)).waiting);
    assert.equal(attempts, 1);
  } finally {
    store.close();
  }
});

test("parallel simulations use different families and stop checking new results once the target is met", async () => {
  const store = new ResearchStore(":memory:");
  try {
    const started = [];
    const open = new Set();
    let peak = 0;
    const brain = {
      async start(candidate) {
        const alphaId = `PAR${started.length + 1}`;
        started.push({ alphaId, candidate });
        open.add(alphaId);
        peak = Math.max(peak, open.size);
        return { location: alphaId };
      },
      async simulation(alphaId) {
        if (started.length < 2) return { retrySeconds: 0.02 };
        open.delete(alphaId);
        return { alphaId };
      },
      async alpha(id) {
        const { candidate } = started.find(({ alphaId }) => alphaId === id);
        return { id, settings: candidate.settings, regular: { code: candidate.expression }, is: { checks: passChecks } };
      },
      async rename() {},
      async pnl() { return { data: null }; },
    };
    const result = await run(store, brain, { universe: "TOP3000", limit: 3, parallel: 2, waitSeconds: 2, targetTotal: 1 });
    assert.equal(result.started, 2);
    assert.equal(peak, 2);
    assert.notEqual(started[0].candidate.family, started[1].candidate.family);
    assert.equal(store.countSubmittable("TOP3000"), 1);
    assert.equal(store.history().filter(({ state }) => state === "SIMULATING").length, 1);
  } finally {
    store.close();
  }
});

test("a concurrency limit preserves and completes the already-running simulation", async () => {
  const store = new ResearchStore(":memory:");
  try {
    let first;
    let requests = 0;
    const brain = {
      async start(candidate) {
        requests++;
        if (requests === 2) throw new BrainError("Already at simulation capacity", 429, 1);
        first = candidate;
        return { location: "ONLY1" };
      },
      async simulation(alphaId) {
        return requests === 1 ? { retrySeconds: 0.02 } : { alphaId };
      },
      async alpha(id) {
        return { id, settings: first.settings, regular: { code: first.expression }, is: { checks: passChecks } };
      },
      async rename() {},
      async pnl() { return { data: null }; },
    };
    const result = await run(store, brain, { universe: "TOP3000", limit: 3, parallel: 2, waitSeconds: 2, targetTotal: 1 });
    assert.equal(result.started, 1);
    assert.equal(requests, 2);
    assert.equal(store.countSubmittable("TOP3000"), 1);
    assert.equal(store.history().filter(({ state }) => state === "READY").length, 1);
  } finally {
    store.close();
  }
});

test("a dashboard stop keeps an accepted simulation available for resuming", async () => {
  const store = new ResearchStore(":memory:");
  const session = new AbortController();
  try {
    const brain = {
      async start() {
        setImmediate(() => session.abort());
        return { location: "https://api.worldquantbrain.com/simulations/pending1", retrySeconds: 30 };
      },
    };
    await assert.rejects(
      run(store, brain, { universe: "TOP3000", limit: 1, waitSeconds: 60, signal: session.signal }),
      { name: "AbortError" },
    );
    const [job] = store.history();
    assert.equal(job.state, "SIMULATING");
    assert.match(job.simulation_url, /pending1$/);
  } finally {
    store.close();
  }
});

test("ranking uses Train evidence and counts the same signal only once across settings", () => {
  const makeCandidate = (id, family, expression, decay = 4) => ({
    id, family, expression, features: expressionFeatures(expression), settings: { universe: "TOP3000", decay },
  });
  const strong = makeCandidate("next-strong", "strong", "rank(low)");
  const weak = makeCandidate("next-weak", "weak", "rank(high)");
  const history = [
    {
      candidate: makeCandidate("old-strong-1", "strong", "rank(open)", 5),
      state: "REJECTED", result: { training: { sharpe: 1.6, fitness: 0.98 }, holdout: { sharpe: -5 } },
    },
    {
      candidate: makeCandidate("old-strong-2", "strong", "rank(open)", 7),
      state: "REJECTED", result: { training: { sharpe: 1.6, fitness: 0.98 } },
    },
    {
      candidate: makeCandidate("old-weak", "weak", "rank(close)"),
      state: "REJECTED", result: { training: { sharpe: 0.3, fitness: 0.2 }, holdout: { sharpe: 5 } },
    },
  ];
  const ranked = rankCandidates([weak, strong], history, []);
  assert.equal(ranked[0].candidate.id, strong.id);
  assert.equal(ranked[0].trainingSamples, 1);
});

test("auto-submit rechecks current BRAIN gates and counts only confirmed submissions", async () => {
  const store = new ResearchStore(":memory:");
  const requests = [];
  let active = false;
  try {
    const plans = plan(store, "TOP3000");
    const clean = plans[0].candidate;
    const stale = plans[1].candidate;
    verified(store, clean, "GOOD1", []);
    verified(store, stale, "STALE1", []);
    const brain = new BrainClient(async (url, request) => {
      const [, , id, action] = url.pathname.split("/");
      requests.push(`${request.method} ${url.pathname}`);
      const candidate = id === "GOOD1" ? clean : stale;
      if (action === "check") {
        const result = id === "STALE1" ? "FAIL" : "PASS";
        return response({ is: { checks: [{ name: "SELF_CORRELATION", result }] } });
      }
      if (action === "submit") {
        assert.equal(id, "GOOD1");
        if (request.method === "POST") return response(null, { status: 201 });
        return response(null, { status: 202, headers: { "Retry-After": "9" } });
      }
      return response({
        id, status: id === "GOOD1" && active ? "ACTIVE" : "UNSUBMITTED",
        dateSubmitted: id === "GOOD1" && active ? "2026-11-27T09:00:00Z" : null,
        settings: candidate.settings, regular: { code: candidate.expression },
        is: { checks: passChecks },
      });
    });
    const options = { universe: "TOP3000", limit: 0, waitSeconds: 5, autoSubmit: true, targetTotal: 1 };
    assert.equal(store.countSubmittable("TOP3000"), 2);
    assert.deepEqual(store.setTarget("TOP3000", 1, false, true), { baseline: 0, desired: 1 });
    const sent = await run(store, brain, options);
    assert.equal(sent.waitingSubmission, "GOOD1");
    assert.equal(store.countSubmitted("TOP3000"), 0);
    assert.equal(store.submission("GOOD1").state, "PENDING");
    assert.ok(!store.reserveSubmission(store.job(stale.id), 1));
    active = true;
    store.advanceSubmission(store.submission("GOOD1"), "PENDING");
    await run(store, brain, options);
    assert.equal(store.countSubmitted("TOP3000"), 1);
    assert.equal(store.references().find(r => r.alphaId === "GOOD1").submitted, true);
    assert.equal(store.submission("GOOD1").submitted_at, "2026-11-27T09:00:00Z");
    assert.deepEqual(requests.filter((line) => line.startsWith("POST ")), ["POST /alphas/GOOD1/submit"]);
    assert.ok(!store.reserveSubmission(store.job(stale.id), 1));
    await run(store, brain, { ...options, targetTotal: 2 });
    assert.equal(store.submission("STALE1").state, "REJECTED");
    assert.deepEqual(requests.filter((line) => line.startsWith("POST ")), ["POST /alphas/GOOD1/submit"]);
  } finally {
    store.close();
  }
});

test("an ambiguous Submit response is reconciled without repeating the POST", async () => {
  const store = new ResearchStore(":memory:");
  try {
    const candidate = plan(store, "TOP3000")[0].candidate;
    verified(store, candidate, "AMBIG1", []);
    let posts = 0;
    const brain = {
      async alpha(id) {
        return {
          id, status: posts ? "ACTIVE" : "UNSUBMITTED", dateSubmitted: posts ? "2026-11-27T09:00:00Z" : null,
          regular: { code: candidate.expression }, settings: candidate.settings, is: { checks: passChecks },
        };
      },
      async checks() { return { data: { checks: passChecks }, retrySeconds: 0 }; },
      async submit() {
        posts++;
        throw new TypeError("Connection closed after sending the request");
      },
    };
    const options = { universe: "TOP3000", limit: 0, waitSeconds: 5, autoSubmit: true, targetTotal: 1 };
    await run(store, brain, options);
    assert.equal(store.submission("AMBIG1").state, "PENDING");
    await run(store, brain, options);
    assert.equal(posts, 1);
    store.advanceSubmission(store.submission("AMBIG1"), "PENDING");
    await run(store, brain, options);
    assert.equal(posts, 1);
    assert.equal(store.countSubmitted("TOP3000"), 1);
  } finally {
    store.close();
  }
});
