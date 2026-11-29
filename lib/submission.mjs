import { BrainError } from "./brain.mjs";
import { checkRows, evaluate, goodGrades, validateAlpha } from "./evaluate.mjs";

function failureReason(data) {
  const failed = checkRows(data).filter((check) => String(check?.result).toUpperCase() === "FAIL")
    .map(({ name }) => name).filter(Boolean);
  if (failed.length) return failed.join(", ");
  if (["FAIL", "FAILED", "REJECTED", "ERROR", "CANCELLED", "CANCELED"].includes(String(data?.status).toUpperCase())) {
    return String(data.message ?? data.detail ?? data.status).slice(0, 300);
  }
  return null;
}

function isSubmitted(alpha) {
  return ["ACTIVE", "SUBMITTED"].includes(alpha?.status) && Boolean(alpha.dateSubmitted);
}

function recordFinal(store, entry, state, details, report) {
  if (store.advanceSubmission(entry, state, details)) {
    report(`${entry.alpha_id} · Submit ${state}${details.message ? ` · ${details.message}` : ""}`);
  }
}

async function reconcile(store, brain, entry, report) {
  if (entry.retry_at > Date.now()) return entry.alpha_id;
  const alpha = await brain.alpha(entry.alpha_id);
  if (alpha?.id !== entry.alpha_id) throw new Error("BRAIN trả Alpha ID khác với yêu cầu Submit.");
  if (isSubmitted(alpha)) {
    recordFinal(store, entry, "ACTIVE", { submittedAt: alpha.dateSubmitted }, report);
    return null;
  }
  let progress;
  try {
    progress = await brain.submission(entry.alpha_id);
  } catch (error) {
    if (!(error instanceof BrainError) || ![400, 403, 404, 405].includes(error.status)) throw error;
    progress = { data: error.data, retrySeconds: error.retryAfter };
  }
  const failure = failureReason(progress.data);
  if (failure) {
    recordFinal(store, entry, "REJECTED", { message: failure }, report);
    return null;
  }
  store.advanceSubmission(entry, "PENDING", {
    message: "BRAIN chưa xác nhận trạng thái ACTIVE.",
    retryAt: Date.now() + (progress.retrySeconds || 60) * 1000,
  });
  return entry.alpha_id;
}

async function send(store, brain, reserved, report) {
  let response;
  try {
    response = await brain.submit(reserved.alpha_id);
  } catch (error) {
    const status = error instanceof BrainError ? error.status : undefined;
    const failure = status !== undefined && failureReason(error.data);
    if (failure) {
      recordFinal(store, reserved, "REJECTED", { message: failure }, report);
      return null;
    }
    if ([400, 401, 403, 404, 405, 429].includes(status)) {
      store.advanceSubmission(reserved, "DEFERRED", {
        message: error.message, retryAt: Date.now() + (error.retryAfter || 60) * 1000,
      });
      throw error;
    }
    store.advanceSubmission(reserved, "PENDING", {
      message: "Chưa xác minh được phản hồi Submit của BRAIN.",
      retryAt: Date.now() + ((status !== undefined && error.retryAfter) || 60) * 1000,
    });
    report(`${reserved.alpha_id} · chưa xác minh Submit · sẽ đọc lại trạng thái BRAIN`);
    return reserved.alpha_id;
  }

  const failure = failureReason(response.data);
  if (failure) {
    recordFinal(store, reserved, "REJECTED", { message: failure }, report);
    return null;
  }
  store.advanceSubmission(reserved, "PENDING", {
    message: "Đã gửi yêu cầu Submit.",
    retryAt: Date.now() + (response.retrySeconds || 0) * 1000,
  });
  report(`${reserved.alpha_id} · đã gửi yêu cầu Submit`);
  const pending = store.outstandingSubmission();
  return pending ? reconcile(store, brain, pending, report) : null;
}

export function hasSubmissionsToProcess(store, universe, goodOnly = false) {
  if (store.outstandingSubmission()) return true;
  return store.history().some(({ state, alpha_id: id, candidate, result }) =>
    state === "SUBMITTABLE" && id && candidate.settings.universe === universe
    && (!goodOnly || goodGrades.includes(result?.grade)) && [undefined, "DEFERRED"].includes(store.submission(id)?.state));
}

export async function advanceAutoSubmit(store, brain, { universe, targetTotal, goodOnly = false, gradeRetry = new Map(), signal, report }) {
  if (signal?.aborted) return null;
  const outstanding = store.outstandingSubmission();
  if (outstanding) {
    const waiting = await reconcile(store, brain, outstanding, report);
    if (waiting) return waiting;
  }
  const reached = () => targetTotal !== undefined && store.countSubmitted(universe, goodOnly) >= targetTotal;
  for (const job of store.reviewArchive()) {
    if (signal?.aborted || reached()) break;
    const id = job.alpha_id;
    if (!id || job.state !== "SUBMITTABLE" || job.candidate.settings.universe !== universe) continue;
    if (goodOnly && !goodGrades.includes(job.result.grade) && (gradeRetry.get(id) ?? 0) > Date.now()) continue;
    const previous = store.submission(id);
    if (previous && (previous.state !== "DEFERRED" || previous.retry_at > Date.now())) continue;

    const alpha = await brain.alpha(id);
    validateAlpha(job, alpha);
    const { grade } = evaluate(alpha);
    if (alpha?.dateSubmitted || ["ACTIVE", "SUBMITTED", "DECOMMISSIONED"].includes(alpha?.status)) {
      store.noteUnsentSubmission(job, "ALREADY_SUBMITTED", { message: "BRAIN đã ghi nhận Alpha này trước đó." });
      continue;
    }
    if (alpha?.status !== "UNSUBMITTED") {
      store.noteUnsentSubmission(job, "DEFERRED", {
        message: "Chưa xác minh được trạng thái UNSUBMITTED.",
        retryAt: Date.now() + 60_000,
      });
      continue;
    }

    if (grade || goodOnly) store.updateArchivedGrade(id, grade);
    if (goodOnly && !goodGrades.includes(grade)) {
      gradeRetry.set(id, Date.now() + 30 * 60_000);
      report(id + " · giữ trong kho · BRAIN " + (grade ?? "chưa trả grade") + " · mục tiêu Good trở lên");
      continue;
    }
    const { data, retrySeconds } = await brain.checks(id);
    if (signal?.aborted) return null;
    const checks = evaluate(alpha, data);
    const liveCorrelation = checkRows(data).find((check) =>
      String(check?.name).toUpperCase() === "SELF_CORRELATION")?.result;
    if (checks.state === "REJECTED") {
      const message = checks.failed.map(({ name }) => name).join(", ");
      store.noteUnsentSubmission(job, "REJECTED", { message });
      report(`${id} · kiểm tra lại trước Submit · ${message}`);
      continue;
    }
    if (checks.state !== "SUBMITTABLE" || retrySeconds || String(liveCorrelation).toUpperCase() !== "PASS") {
      store.noteUnsentSubmission(job, "DEFERRED", {
        message: `Đang chờ kiểm tra trước Submit${checks.pending.length ? ` · ${checks.pending.join(", ")}` : ""}.`,
        retryAt: Date.now() + (retrySeconds || 60) * 1000,
      });
      continue;
    }
    const reserved = store.reserveSubmission(job, targetTotal, goodOnly);
    if (!reserved) return store.outstandingSubmission()?.alpha_id ?? null;
    const waiting = await send(store, brain, reserved, report);
    if (waiting) return waiting;
  }
  return null;
}
