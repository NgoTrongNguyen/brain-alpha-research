import { setTimeout as delay } from "node:timers/promises";
import { telegramRequest } from "./telegram.mjs";
import { operatorProfiles } from "./operator-budget.mjs";

const help = [
  "Ví dụ",
  "/run 3 top1000",
  "→ Chạy đến khi tìm đủ 3 Alpha đạt chuẩn.",
  "",
  "/run 2 top3000 good submit",
  "→ Chạy đến khi BRAIN xác nhận đã nộp 2 Alpha từ Good trở lên.",
  "",
  "/batch 5 top3000 parallel=2",
  "→ Chạy một đợt, tối đa 5 mô phỏng mới, 2 mô phỏng đồng thời.",
  "",
  "Thêm vào cuối lệnh khi cần",
  "• submit — tự nộp Alpha qua kiểm tra BRAIN. Có thể dùng cả bản nháp đã đủ điều kiện.",
  "• good — chọn Alpha có grade trước nộp từ Good trở lên.",
  "• ops=auto — luân phiên Gọn → Cân bằng → Sâu (mặc định).",
  "• ops=compact — tối đa 24 operator. ops=balanced — tối đa 48. ops=deep — tối đa 64.",
  "• parallel=3 — chạy tối đa 3 mô phỏng đồng thời (1–3, mặc định 2).",
  "• limit=5 — với /run, thử tối đa 5 mô phỏng mới mỗi đợt (mặc định 3).",
  "• wait=900 — thời gian chờ mỗi đợt, tính bằng giây (mặc định 900).",
  "• resume — gửi lại cùng lệnh /run và thêm resume để nối mục tiêu cũ.",
  "",
  "Bỏ trống số sẽ dùng 1. Bỏ trống Universe sẽ dùng TOP3000.",
  "Thêm submit sau /batch để bật tự nộp trong đợt đó.",
  "",
  "/status — xem tiến độ",
  "/stop — dừng và lưu tiến độ",
].join("\n");

export function remoteCommand(text) {
  if (typeof text !== "string" || text.length > 160) return { action: "help" };
  const normalized = text.trim().toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replaceAll("đ", "d")
    .replace(/\s+/g, " ");
  if (/^(?:\/status|trang thai|tien do|xem tien do)$/.test(normalized)) return { action: "status" };
  if (/^(?:\/stop|dung|dung phien)$/.test(normalized)) return { action: "stop" };
  const match = /^\/(run|batch)(?: (.*))?$/.exec(normalized)
    ?? /^(chay)(?: nghien cuu)?(?: (.*))?$/.exec(normalized);
  if (!match) return { action: "help" };

  const options = { universe: "TOP3000", target: null, limit: 3, parallel: 2, waitSeconds: 900, goodOnly: false };
  const seen = new Set();
  let count = 1;
  const batch = match[1] === "batch";
  for (const part of (match[2] ?? "").split(" ").filter(Boolean)) {
    if (part === "alpha" && match[1] === "chay") continue;
    let key;
    if (/^[1-9]\d?$|^100$/.test(part)) { key = "count"; count = Number(part); }
    else if (/^top(?:1000|3000)$/.test(part)) { key = "universe"; options.universe = part.toUpperCase(); }
    else if (part === "good" || part === "tot") { key = "good"; options.goodOnly = true; }
    else if (part === "submit") { key = "submit"; options.autoSubmit = true; }
    else if (part.startsWith("ops=") && Object.hasOwn(operatorProfiles, part.slice(4))) {
      key = "ops"; options.complexity = part.slice(4);
    }
    else if (/^parallel=[1-3]$/.test(part)) { key = "parallel"; options.parallel = Number(part.at(-1)); }
    else if (!batch && /^limit=(?:[1-9]\d?|100)$/.test(part)) { key = "limit"; options.limit = Number(part.slice(6)); }
    else if (/^wait=[1-9]\d{0,3}$/.test(part) && Number(part.slice(5)) <= 3600) { key = "wait"; options.waitSeconds = Number(part.slice(5)); }
    else if (!batch && part === "resume") key = "resume";
    else return { action: "help" };
    if (seen.has(key)) return { action: "help" };
    seen.add(key);
  }
  if (batch) options.limit = count;
  else {
    options.target = count;
    options.newTarget = !seen.has("resume");
  }
  return { action: "run", options };
}

const phaseNames = {
  idle: "Sẵn sàng", running: "Đang chạy", stopping: "Đang dừng",
  stopped: "Đã dừng", finished: "Đã kết thúc", failed: "Gặp lỗi",
};

function statusText(state) {
  const rows = [phaseNames[state.phase] ?? "Chưa xác định"];
  if (state.options) rows.push(state.options.universe + " · Delay 1");
  const profile = operatorProfiles[state.options?.complexity];
  if (state.options?.complexity === "auto") rows.push("Operator · Tự động · Gọn → Cân bằng → Sâu");
  else if (profile) rows.push("Operator · " + profile.label + " · tối đa " + profile.max);
  if (state.options?.autoSubmit) rows.push("Tự nộp · bật");
  if (state.progress) {
    const unit = state.options?.autoSubmit ? " Alpha đã nộp" : " Alpha đạt chuẩn";
    rows.push("Tiến độ " + state.progress.current + "/" + state.progress.target + unit);
  }
  if (state.phase === "failed") rows.push("Xem Terminal trên dashboard để biết lỗi.");
  return rows.join("\n");
}

export async function pollTelegramRemote(config, controller, { fetcher = fetch, signal, log = () => {},
  now = Date.now, wait = delay } = {}) {
  // Commands queued before startup are informational. A stale /run must
  // never start a fresh research session after the host reconnects.
  const startedAt = now();
  let offset;
  let lastUpdateAt = startedAt;
  let retryDelay = 1000;
  while (!signal?.aborted) {
    let updates;
    try {
      // Telegram can choose a new random update ID after a week without updates.
      if (now() - lastUpdateAt > 6 * 86_400_000) offset = undefined;
      updates = await telegramRequest(config.token, "getUpdates", { offset, timeout: 25, allowed_updates: ["message"] },
        { fetcher, signal, timeout: 35000 });
      if (!Array.isArray(updates)) throw new Error("Telegram trả danh sách tin nhắn không hợp lệ.");
      retryDelay = 1000;
    } catch (error) {
      if (signal?.aborted) return;
      log(error.message);
      await wait(retryDelay, undefined, { signal }).catch(() => {});
      retryDelay = Math.min(60_000, retryDelay * 2);
      continue;
    }
    for (const update of updates) {
      if (signal?.aborted) return;
      if (!Number.isSafeInteger(update?.update_id) || (offset !== undefined && update.update_id < offset)) continue;
      offset = update.update_id + 1;
      lastUpdateAt = now();
      const message = update.message;
      if (message?.chat?.type !== "private" || message.from?.is_bot ||
        String(message.chat.id) !== config.chatId || String(message.from?.id) !== config.chatId ||
        typeof message.text !== "string") continue;
      const command = remoteCommand(message.text);
      const receivedAt = message.date * 1000;
      let reply;
      if (!Number.isSafeInteger(message.date) || message.date <= 0) continue;
      if (receivedAt < startedAt || receivedAt < now() - 5 * 60_000) continue;
      if (command.action === "status") reply = statusText(controller.state());
      else if (command.action === "stop") reply = controller.stop() ? "Đang dừng và lưu tiến độ." : "Không có phiên đang chạy.";
      else if (command.action === "run") reply = controller.run(command.options);
      else reply = help;
      try {
        await telegramRequest(config.token, "sendMessage", { chat_id: config.chatId, text: reply }, { fetcher, signal });
      } catch (error) {
        if (!signal?.aborted) log("Chưa gửi được phản hồi Telegram · " + error.message);
      }
    }
  }
}
