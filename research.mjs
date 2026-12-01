import { resolve } from "node:path";
import { text as readStreamText } from "node:stream/consumers";
import { setTimeout as wait } from "node:timers/promises";
import { parseArgs } from "node:util";
import { BrainClient, BrainError, BrainNetworkError } from "./lib/brain.mjs";
import { startTelegram, telegramConfig } from "./lib/telegram.mjs";
import { refreshFields } from "./lib/field-research.mjs";
import { fieldMethods, objectives, profilesByGate } from "./lib/field-methods.mjs";
import { adjustParameter, fieldParameters, tunableFields, tuneField } from "./lib/field-tuning.mjs";
import { benchmark } from "./lib/benchmark.mjs";
import { fitOperatorBudget, operatorProfiles } from "./lib/operator-budget.mjs";
import { ResearchStore } from "./lib/store.mjs";
import { hasSubmissionsToProcess } from "./lib/submission.mjs";
import { attach, plan, run, syncAccount } from "./lib/workflow.mjs";

const session = new AbortController();
let notices, interrupted = false;
if (process.connected) {
  process.on("message", (message) => {
    if (message?.type === "stop") session.abort();
  });
}

const help = `
WorldQuant BRAIN Alpha Research · Node.js 24+

  node research.mjs plan [--limit 3] [--universe TOP3000] [--engine v2]
  node research.mjs run [--target 2] [--auto-submit] [--new-target] [--limit 3] [--parallel 2] [--universe TOP3000] [--wait 600] [--watch] [--engine v2]
  node research.mjs status
  node research.mjs archive [--shortlist]
  node research.mjs benchmark [--universe TOP3000]
  node research.mjs methods [--gate LOW_FITNESS]
  node research.mjs tune <method-id> <field> "<expression>" [--window 10]
  node research.mjs tune <window-up|window-down|weight-up|weight-down> <field> "<expression>" [--occurrence 1]
  node research.mjs sync
  node research.mjs os [--universe TOP3000]
  node research.mjs attach <candidate-id> <alpha-id>

plan     Xếp hạng các thí nghiệm còn lại, in công thức và giả thuyết.
run      Đồng bộ tài khoản, xác minh bản nháp gần đạt chuẩn, rồi chạy tối đa --limit mô phỏng mới mỗi đợt.
status   Xem kết quả và việc còn chờ.
benchmark  So sánh kết quả thực tế của bộ sinh cũ và V2 theo Universe.
methods  In 500 phương pháp, công thức mẫu và chiều điều chỉnh của từng chỉ số.
tune     Áp dụng một phương pháp vào field được chọn và in công thức để mô phỏng.
archive  Xuất Alpha đạt các kiểm tra trước nộp của Challenge dưới dạng JSON.
         --shortlist lọc thêm theo PnL khác biệt, ổn định theo năm, Sharpe dương
         ở giai đoạn Test 1 năm và không có cảnh báo BRAIN.
sync     Đọc toàn bộ Alpha đã nộp và chưa nộp của tài khoản qua API.
attach   Nối Alpha ID vào job bị gián đoạn trong trường hợp đã có kết quả bên BRAIN.

--universe: TOP3000 hoặc TOP1000. Mô phỏng USA Equity Delay 1.
--engine: v2 (mặc định) hoặc legacy để so sánh với bộ sinh cũ.
--good-only: ưu tiên cải thiện Fitness trong V2. Chỉ đếm và tự nộp Alpha có grade GOOD, EXCELLENT hoặc SPECTACULAR từ BRAIN.
--telegram: gửi kết quả phiên đến bot và chat trong TELEGRAM_BOT_TOKEN và TELEGRAM_CHAT_ID.
--target: số Alpha mới cần SUBMITTABLE. Bật chạy nhiều đợt và lưu tiến độ theo Universe.
--auto-submit: tự Submit Alpha đã xác minh với BRAIN, kể cả bản nháp có sẵn. Khi bật,
               --target đếm Alpha mới được BRAIN xác nhận đã nộp.
--new-target: bắt đầu đếm từ kho hiện tại. Bỏ tùy chọn này khi tiếp tục mục tiêu cũ.
--wait: ngân sách chờ mô phỏng mỗi đợt, tính bằng giây.
--parallel: số mô phỏng đồng thời, từ 1 đến 3. Mặc định 2.
--complexity: auto (mặc định cho V2), compact (tối đa 24), balanced (tối đa 48), deep (tối đa 64).
--watch: tiếp tục theo đợt và tôn trọng thời gian chờ của BRAIN.
--db: đổi đường dẫn SQLite. Mặc định .research/brain.sqlite trong workspace.
run, sync và attach cần BRAIN_EMAIL, BRAIN_PASSWORD trong môi trường tiến trình
và tài khoản có quyền API. Thông tin đăng nhập không được ghi vào SQLite.
PENDING và kiểm tra bị thiếu không vào kho submittable.
`.trim();

function positiveInteger(value, name, maximum) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > maximum) {
    throw new Error(`${name} phải là số nguyên từ 1 đến ${maximum}.`);
  }
  return number;
}

function platformUrl(alphaId) {
  return alphaId ? `https://platform.worldquantbrain.com/alpha/${encodeURIComponent(alphaId)}` : undefined;
}

function displayAlpha(store, id, alphaId) {
  const naming = store.alphaName(id);
  const submission = store.submission(alphaId);
  return {
    alphaId, name: naming?.name, nameOnBrain: naming && naming.remote === 1, platformUrl: platformUrl(alphaId),
    submissionState: submission?.state, submissionMessage: submission?.message, submittedAt: submission?.submitted_at,
  };
}

function archive(store, shortlist) {
  return store.reviewArchive().filter(({ result }) =>
    !shortlist
      || (result.research.consistent && result.research.novelty === "DISTINCT"
        && result.holdout?.sharpe > 0 && !result.warnings.length))
    .map(({ id, candidate, alpha_id: alphaId, result, updated_at: updated }) => ({
      id, ...displayAlpha(store, id, alphaId),
      savedAt: new Date(updated).toISOString(), ...candidate,
      metrics: result.metrics, training: result.training, holdout: result.holdout,
      checks: result.checks, grade: result.grade ?? null, research: result.research, quality: result.quality,
    }));
}

async function credentials(fromStdin) {
  if (!fromStdin) return { email: process.env.BRAIN_EMAIL, password: process.env.BRAIN_PASSWORD };
  try {
    return JSON.parse(await readStreamText(process.stdin));
  } catch {
    throw new Error("Không đọc được thông tin đăng nhập từ dashboard.");
  }
}

async function main(argv) {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      limit: { type: "string", default: "3" },
      parallel: { type: "string", default: "2" },
      complexity: { type: "string" },
      engine: { type: "string", default: "v2" },
      target: { type: "string" },
      "new-target": { type: "boolean" },
      "auto-submit": { type: "boolean" },
      "good-only": { type: "boolean" },
      telegram: { type: "boolean" },
      wait: { type: "string", default: "600" },
      universe: { type: "string", default: "TOP3000" },
      db: { type: "string", default: ".research/brain.sqlite" },
      shortlist: { type: "boolean" },
      window: { type: "string" },
      occurrence: { type: "string" },
      gate: { type: "string" },
      watch: { type: "boolean" },
      "credentials-stdin": { type: "boolean" },
    },
  });
  const [command, ...args] = positionals;
  if (values.help || !command) {
    console.log(help);
    return;
  }
  if (!["plan", "run", "status", "archive", "benchmark", "sync", "os", "attach", "methods", "tune"].includes(command)) {
    throw new Error(`Lệnh không hợp lệ: ${command}. Xem --help.`);
  }
  const expectedArgs = command === "attach" ? 2 : command === "tune" ? 3 : 0;
  if (args.length !== expectedArgs) throw new Error("Tham số không hợp lệ. Xem --help.");
  if (values.window !== undefined && command !== "tune") throw new Error("--window chỉ dùng với tune.");
  if (values.occurrence !== undefined && command !== "tune") throw new Error("--occurrence chỉ dùng với tune.");
  if (values.gate !== undefined && command !== "methods") throw new Error("--gate chỉ dùng với methods.");
  if (values.watch && command !== "run") throw new Error("--watch chỉ dùng với run.");
  const autoSubmit = values["auto-submit"] ?? false;
  const goodOnly = values["good-only"] ?? false;
  if (values.telegram && command !== "run") throw new Error("--telegram dùng với run.");
  if (goodOnly && !["run", "plan"].includes(command)) throw new Error("--good-only dùng với run hoặc plan.");
  if (autoSubmit && command !== "run") throw new Error("--auto-submit chỉ dùng với run.");
  if (values.target !== undefined && command !== "run") throw new Error("--target chỉ dùng với run.");
  if (values["new-target"] && values.target === undefined) throw new Error("--new-target yêu cầu --target.");
  if (!["TOP3000", "TOP1000"].includes(values.universe)) throw new Error("Chọn TOP3000 hoặc TOP1000.");
  if (values.complexity !== undefined && !Object.hasOwn(operatorProfiles, values.complexity)) {
    throw new Error("Chọn --complexity auto, compact, balanced hoặc deep.");
  }
  const complexity = values.complexity ?? (values.engine === "v2" ? "auto" : undefined);
  if (!["v2", "legacy"].includes(values.engine)) throw new Error("Chọn bộ sinh v2 hoặc legacy.");
  const limit = positiveInteger(values.limit, "--limit", 100);
  const parallel = positiveInteger(values.parallel, "--parallel", 3);
  const target = values.target === undefined ? undefined : positiveInteger(values.target, "--target", 100);
  const waitSeconds = positiveInteger(values.wait, "--wait", 3600);
  const print = (data) => console.log(JSON.stringify(data, null, 2));
  if (values.telegram) {
    notices = startTelegram(telegramConfig(), values.universe, { log: console.error });
    process.once("SIGINT", () => session.abort());
    process.once("SIGTERM", () => { interrupted = true; session.abort(); });
  }
  if (command === "methods") {
    if (values.gate !== undefined) {
      const gate = values.gate.toUpperCase();
      if (!profilesByGate.has(gate)) throw new Error("Chọn một mã kiểm tra trong danh mục methods.");
      print({ gate, objective: objectives[gate], profiles: profilesByGate.get(gate) });
      return;
    }
    const profiles = Object.fromEntries([...profilesByGate].map(([gate, rows]) =>
      [gate, rows.map(({ method, window }) => ({ methodId: method.id, window }))]));
    print({ objectives, placeholders: { X: "field", Y: "transformed field", W: "window", L: "3 * window" },
      methods: fieldMethods, profiles });
    return;
  }
  if (command === "tune") {
    const [methodId, field, expression] = args;
    const direct = /^(window|weight)-(up|down)$/.exec(methodId);
    if (direct) {
      if (values.window !== undefined) throw new Error("Khi chỉnh tham số có sẵn, chọn --occurrence.");
      const options = fieldParameters(expression).get(field)?.filter(p => p.kind === direct[1]) ?? [];
      if (!options.length) throw new Error("Field này không có tham số số học thuộc loại đã chọn.");
      const index = positiveInteger(values.occurrence ?? "1", "--occurrence", options.length) - 1;
      const edit = adjustParameter(expression, options[index], direct[2]);
      if (!edit) throw new Error("Tham số đã ở giới hạn theo chiều đã chọn.");
      console.log(edit.expression);
      return;
    }
    if (values.occurrence !== undefined) throw new Error("--occurrence chỉ dùng để chọn tham số có sẵn.");
    const method = fieldMethods.find(m => m.id === methodId);
    if (!method) throw new Error("Mã phương pháp không hợp lệ. Xem lệnh methods.");
    const sites = tunableFields(expression).get(field);
    if (!sites) throw new Error("Không tìm thấy field định lượng này trong công thức.");
    console.log(tuneField(expression, sites, method, positiveInteger(values.window ?? "10", "--window", 504)));
    return;
  }
  const store = new ResearchStore(values.db === ":memory:" ? values.db : resolve(values.db));
  try {
    if (command === "plan") {
      print(plan(store, values.universe, values.engine, goodOnly, complexity).slice(0, limit));
      return;
    }
    if (command === "os") {
      print(store.accountAlphas().filter(a => a.submitted && a.settings?.universe === values.universe).map(a => ({
        alphaId: a.alphaId, name: a.name, alphaGrade: a.evaluation?.grade ?? null, isFitness: a.evaluation?.metrics?.fitness ?? null,
        os: a.evaluation?.os ?? null,
      })));
      return;
    }
    if (command === "status") {
      print(store.history().map(({ id, state, alpha_id: alphaId, result, retry_at: retry }) => ({
        id, state, ...displayAlpha(store, id, alphaId),
        metrics: result?.metrics, grade: result?.grade ?? null, training: result?.training, message: result?.message,
        issues: result?.failed?.length ? result.failed.map(({ name }) => name) : result?.pending,
        retryAt: retry ? new Date(retry).toISOString() : undefined,
      })));
      return;
    }
    if (command === "archive") {
      print(archive(store, values.shortlist));
      return;
    }
    if (command === "benchmark") {
      print(benchmark(values.universe, store.history()));
      return;
    }

    const { email, password } = await credentials(values["credentials-stdin"]);
    if (!email || !password) throw new Error("Thiếu BRAIN_EMAIL hoặc BRAIN_PASSWORD. Có thể chạy plan để xem công thức.");
    const brain = new BrainClient();
    store.bindAccount(await brain.login(email, password));
    if (session.signal.aborted) return;

    if (command === "attach") {
      await attach(store, brain, ...args);
      console.log("Đã nối Alpha ID. Chạy run để lấy kiểm tra BRAIN.");
      return;
    }
    let goal;
    const progress = () => {
      const count = autoSubmit ? store.countSubmitted(values.universe, goodOnly) : store.countSubmittable(values.universe, goodOnly);
      return Math.max(0, count - goal.baseline);
    };
    const progressLabel = (autoSubmit ? "Alpha mới đã nộp (BRAIN xác nhận)" : "Alpha mới đạt chuẩn") + (goodOnly ? " · Good trở lên" : "");
    const reportProgress = () => {
      const current = progress();
      console.log(`${progressLabel}: ${current}/${goal.desired}.`);
      notices?.progress(current, goal.desired);
      if (process.connected) process.send({ type: "progress", current, target: goal.desired });
      return current;
    };
    const refreshAccount = async () => {
      try {
        const { total, submitted, unsubmitted } = await syncAccount(store, brain, session.signal, goodOnly, console.log);
        console.log(`Đã đọc ${total} Alpha của tài khoản · ${submitted} đã nộp · ${unsubmitted} chưa nộp.`);
      } catch (error) {
        if (error instanceof BrainNetworkError && command !== "sync") {
          console.log(error.message + " Tạm dùng dữ liệu tài khoản đã lưu.");
          return;
        }
        if (command === "sync" || !(error instanceof BrainError) || ![403, 404, 405].includes(error.status)) throw error;
        console.error("API chưa mở danh sách Alpha của tài khoản. Luồng dùng dữ liệu đã lưu.");
      }
    };
    await refreshAccount();
    goal = target === undefined ? undefined : store.setTarget(values.universe, target, values["new-target"], autoSubmit, goodOnly);
    const targetTotal = goal && goal.baseline + goal.desired;
    if (goal && reportProgress() >= goal.desired) return;
    if (goodOnly) console.log("Mục tiêu Good trở lên · xác nhận bằng grade BRAIN.");
    const gradeRetry = new Map();
    const expandCatalog = async () => {
      try {
        const update = await refreshFields(store, brain, values.universe, session.signal);
          for (const page of update.skipped ?? []) console.log("Danh mục " + page.topic + " · HTTP 400 tại offset " + page.offset + " · thử lại ở chu kỳ sau.");
        if (update.pages) console.log(`Đã đọc ${update.pages} trang danh mục BRAIN · ${store.fieldCatalog(values.universe).length} trường phù hợp trong ${values.universe}.`);
        return update.more;
      } catch (error) {
        if (error instanceof BrainNetworkError) {
          console.log(error.message + " Tiếp tục với danh mục trường đã lưu.");
          return false;
        }
        if (!(error instanceof BrainError) || ![400, 403, 404, 405].includes(error.status)) throw error;
        console.log(`Danh mục trường trả HTTP ${error.status}. Luồng tiếp tục với dữ liệu đã lưu.`);
        return false;
      }
    };
    if (command === "sync" && values.engine === "v2" && !session.signal.aborted) await expandCatalog();
    if (command === "sync" || session.signal.aborted) return;

    const continuous = values.watch || Boolean(goal);
    console.log(`Bộ sinh Alpha · ${values.engine === "v2" ? "V2 · Khám phá có phản hồi" : "Phiên bản cũ"}.`);
    let authenticatedAt = Date.now();
    const renewSession = async (error) => {
      if (!(error instanceof BrainError) || error.status !== 401 || Date.now() - authenticatedAt < 60_000) return false;
      store.bindAccount(await brain.login(email, password));
      authenticatedAt = Date.now();
      console.log("Đã làm mới phiên BRAIN. Tiếp tục từ tiến độ đã lưu.");
      return true;
    };
    let catalogRequested = values.engine === "v2";
    let moreFieldPages = false;
    let resyncRequested = false;
    do {
      let result;
      try {
        if (resyncRequested) {
          resyncRequested = false;
          await refreshAccount();
        }
        if (catalogRequested) {
          moreFieldPages = await expandCatalog();
          catalogRequested = false;
        }
        result = await run(store, brain, {
          universe: values.universe,
          limit,
          parallel,
          engine: values.engine,
          waitSeconds,
          targetTotal,
          autoSubmit,
          goodOnly,
          complexity,
          gradeRetry,
          signal: session.signal,
          report: (message) => console.log(message),
        });
      } catch (error) {
        if (continuous && error instanceof BrainNetworkError) {
          console.log(error.message + " Đã giữ tiến độ. Thử kết nối lại sau 20 giây.");
          await wait(20_000, undefined, { signal: session.signal });
          continue;
        }
        if (continuous && await renewSession(error)) continue;
        if (!(continuous && error instanceof BrainError && error.status === 429)) throw error;
        const seconds = error.retryAfter || 60;
        console.log(`BRAIN giới hạn yêu cầu. Tiếp tục sau ${Math.ceil(seconds)} giây.`);
        await wait(seconds * 1000, undefined, { signal: session.signal });
        continue;
      }
      console.log(`Số ứng viên mới đã xử lý: ${result.started}.`);
      if (result.waiting) console.log(`Đã lưu tiến độ ${result.waiting}. Đợt sau tiếp tục từ cùng mô phỏng.`);
      if (result.waitingSubmission) console.log(`Đang chờ BRAIN xác nhận Submit Alpha ${result.waitingSubmission}.`);
      if (goal && reportProgress() >= goal.desired) break;
      if (!continuous || session.signal.aborted) break;
      if (result.resync) {
        resyncRequested = true;
        await wait(Math.max(1_000, (result.retryAt ?? Date.now()) - Date.now()), undefined, { signal: session.signal });
        continue;
      }
      const unfinished = store.history().some(({ state, candidate }) =>
        ["SIMULATING", "CHECKING"].includes(state)
        || (state === "READY" && candidate.settings.universe === values.universe && fitOperatorBudget(candidate, complexity)));
      const submissionsPending = autoSubmit && hasSubmissionsToProcess(store, values.universe, goodOnly);
      const candidatesAvailable = unfinished || Boolean(plan(store, values.universe, values.engine, goodOnly, complexity).length);
      if (!candidatesAvailable && !submissionsPending) {
        if (values.engine === "legacy") {
          console.log("Đã dùng hết ứng viên trong chế độ legacy. Tiến độ mục tiêu vẫn được lưu.");
          break;
        }
        catalogRequested = true;
        const minutes = moreFieldPages ? 1 : 30;
        console.log(`Đã hết ứng viên hiện tại. Sẽ kiểm tra lại danh mục và dữ liệu tài khoản sau ${minutes} phút.`);
        await wait(minutes * 60 * 1000, undefined, { signal: session.signal });
        try {
          await refreshAccount();
        } catch (error) {
          if (await renewSession(error)) await refreshAccount();
          else if (error instanceof BrainError && error.status === 429) {
            console.log("BRAIN đang giới hạn đồng bộ. Luồng giữ tiến độ và sẽ thử lại.");
            await wait((error.retryAfter || 60) * 1000, undefined, { signal: session.signal });
          } else throw error;
        }
        continue;
      }
      const retryAt = result.waitingSubmission ? store.outstandingSubmission()?.retry_at : result.retryAt;
      if (retryAt !== undefined) {
        await wait(Math.max(1_000, retryAt - Date.now()), undefined, { signal: session.signal });
      } else if (!candidatesAvailable) {
        await wait(60_000, undefined, { signal: session.signal });
      }
    } while (!session.signal.aborted);
  } finally {
    store.close();
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  if (!(session.signal.aborted && error.name === "AbortError")) {
    console.error(error.message);
    process.exitCode = 1;
  }
} finally {
  if (notices) {
    const outcome = process.exitCode || interrupted ? "Tiến trình nghiên cứu dừng bất thường." :
      session.signal.aborted ? "Bạn đã dừng phiên nghiên cứu." : "Phiên nghiên cứu đã hoàn tất.";
    await notices.finish(outcome).catch(() => console.error("Chưa lưu được thông báo Telegram."));
  }
  if (session.signal.aborted) console.log("Đã dừng phiên. Tiến độ đã lưu.");
  if (process.connected) process.disconnect();
}
