import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

export function telegramConfig(token = process.env.TELEGRAM_BOT_TOKEN, chatId = process.env.TELEGRAM_CHAT_ID) {
  token = token?.trim();
  chatId = chatId?.trim();
  if (!/^\d+:[\w-]+$/.test(token ?? "") || !/^-?\d+$/.test(chatId ?? "")) {
    throw new Error("Điền Telegram bot token và Chat ID dạng số, hoặc đặt TELEGRAM_BOT_TOKEN và TELEGRAM_CHAT_ID.");
  }
  return { token, chatId };
}

export async function telegramRequest(secret, method, body, { fetcher = fetch, signal, timeout = 8000 } = {}) {
  let response;
  try {
    const deadline = AbortSignal.timeout(timeout);
    response = await fetcher("https://api.telegram.org/bot" + secret + "/" + method, {
      method: "POST", redirect: "error", signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (error?.name === "TimeoutError" || ["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"].includes(error?.cause?.code)) {
      throw new Error("Kết nối Telegram Bot API hết thời gian chờ. Kiểm tra mạng trên máy chạy dashboard rồi thử lại.");
    }
    throw new Error("Máy chạy dashboard chưa kết nối được với api.telegram.org. Kiểm tra mạng hoặc VPN rồi thử lại.");
  }
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.ok) {
    // Telegram's description can contain untrusted text. Only show our own messages.
    const code = Number.isInteger(data?.error_code) ? data.error_code : response.status;
    if (code === 401 || code === 404) throw new Error("Telegram không chấp nhận bot token. Sao chép lại toàn bộ token hiện tại trong BotFather.");
    if (code === 409 && /webhook/i.test(data?.description ?? "")) {
      throw new Error("Bot đang dùng webhook nên dashboard không đọc được /start. Dùng bot riêng cho dashboard hoặc nhập Chat ID đã biết.");
    }
    if (code === 409) throw new Error("Một chương trình khác đang đọc tin nhắn của bot. Dừng chương trình đó, gửi lại /start rồi thử lại.");
    if (code === 429) {
      const seconds = data?.parameters?.retry_after;
      throw new Error(Number.isSafeInteger(seconds) && seconds > 0 ? "Telegram đang giới hạn yêu cầu. Thử lại sau " + seconds + " giây."
        : "Telegram đang giới hạn yêu cầu. Chờ một lát rồi thử lại.");
    }
    const status = Number.isInteger(code) && code >= 400 ? " (HTTP " + code + ")" : "";
    const error = new Error("Telegram Bot API trả phản hồi không đọc được" + status + ". Thử lại sau.");
    error.telegramCode = code;
    throw error;
  }
  return data.result;
}

export async function recentPrivateChat(token = process.env.TELEGRAM_BOT_TOKEN, fetcher = fetch, challenge = "") {
  const secret = typeof token === "string" ? token.trim() : "";
  if (!/^\d+:[\w-]+$/.test(secret)) throw new Error("Dán toàn bộ bot token BotFather cấp, gồm cả dấu hai chấm.");
  if (typeof challenge !== "string" || (challenge && !/^alpha_[a-f0-9]{32}$/.test(challenge))) {
    throw new Error("Mã kết nối không hợp lệ. Tải lại dashboard để lấy mã mới.");
  }
  const updates = await telegramRequest(secret, "getUpdates", { allowed_updates: ["message"], timeout: 0 }, { fetcher });
  if (!Array.isArray(updates)) throw new Error("Telegram trả danh sách tin nhắn không hợp lệ.");
  const ids = new Set();
  for (const update of updates) {
    const message = update?.message;
    if (message?.chat?.type !== "private" || !Number.isSafeInteger(message.chat.id)) continue;
    const messageText = typeof message.text === "string" ? message.text.trim() : "";
    const start = /^\/start(?:@\w+)?(?:\s+([-\w]+))?$/.exec(messageText);
    if (challenge ? start?.[1] === challenge || messageText === challenge : start && !start[1]) {
      ids.add(String(message.chat.id));
    }
  }
  if (ids.size === 1) return { chatId: [...ids][0] };
  if (challenge && ids.size > 1) throw new Error("Nhiều chat đã gửi cùng mã. Tải lại dashboard để tạo mã riêng.");
  if (challenge) return { waiting: true };
  const bot = await telegramRequest(secret, "getMe", {}, { fetcher });
  if (typeof bot?.username !== "string" || !/^[a-z0-9_]{5,32}$/i.test(bot.username)) {
    throw new Error("Telegram chưa trả username hợp lệ của bot.");
  }
  return { waiting: true, botUsername: bot.username, challenge: "alpha_" + randomUUID().replaceAll("-", "") };
}

const defaultFile = new URL("../.research/telegram.sqlite", import.meta.url);
const filename = fileURLToPath(defaultFile);
const retries = new Map();
function journal(path) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS notices (id TEXT PRIMARY KEY, recipient TEXT, pid INTEGER, universe TEXT, started TEXT, progress TEXT, outcome TEXT, next_try INTEGER DEFAULT 0)");
  return db;
}
function recipient({ token, chatId }) {
  return createHash("sha256").update(token.split(":")[0] + "/" + chatId).digest("hex");
}
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code !== "ESRCH"; }
}

export async function deliverTelegram(config, { path = filename, fetcher = fetch, log = () => {} } = {}) {
  if (!existsSync(path)) return;
  const db = journal(path);
  try {
    const rows = db.prepare("SELECT * FROM notices WHERE recipient=? AND next_try <= ? ORDER BY started").all(recipient(config), Date.now());
    for (const row of rows) {
      if (!row.outcome && alive(row.pid)) continue;
      const outcome = row.outcome || "Phiên bị gián đoạn. Hãy kiểm tra tiến độ đã lưu.";
      const claimed = db.prepare("UPDATE notices SET next_try=?, outcome=? WHERE id=? AND next_try=?")
        .run(Date.now() + 60_000, outcome, row.id, row.next_try);
      if (!claimed.changes) continue;
      const text = ["BRAIN · " + row.universe, outcome, row.progress, "Bắt đầu " + row.started].filter(Boolean).join("\n");
      try {
        const response = await fetcher("https://api.telegram.org/bot" + config.token + "/sendMessage", {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
          headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: config.chatId, text }),
        });
        const result = await response.json();
        if (!response.ok || !result.ok) {
          const retry = Number(result.parameters?.retry_after);
          if (Number.isFinite(retry) && retry > 60) db.prepare("UPDATE notices SET next_try=? WHERE id=?").run(Date.now() + retry * 1000, row.id);
          throw new Error("Telegram");
        }
        db.prepare("DELETE FROM notices WHERE id=?").run(row.id);
      } catch {
        log("Telegram chưa xác nhận tin nhắn. Đã lưu để gửi lại.");
      }
    }
    const next = db.prepare("SELECT min(next_try) AS at FROM notices WHERE recipient=? AND outcome IS NOT NULL").get(recipient(config)).at;
    const key = path + "/" + recipient(config);
    if (next !== null && !retries.has(key)) {
      const timer = setTimeout(() => {
        retries.delete(key);
        void deliverTelegram(config, { path, fetcher, log }).catch(() => log("Chưa đọc được hàng đợi Telegram."));
      }, Math.max(1000, Math.min(2_147_483_647, next - Date.now())));
      retries.set(key, timer);
      timer.unref();
    }
  } finally { db.close(); }
}

export function startTelegram(config, universe, options = {}) {
  const db = journal(options.path ?? filename);
  const id = randomUUID();
  db.prepare("INSERT INTO notices(id,recipient,pid,universe,started) VALUES(?,?,?,?,?)")
    .run(id, recipient(config), process.pid, universe, new Date().toISOString());
  const deliver = () => deliverTelegram(config, options).catch(() => options.log?.("Chưa đọc được hàng đợi Telegram."));
  void deliver();
  return {
    progress(current, target) {
      db.prepare("UPDATE notices SET progress=? WHERE id=?").run("Tiến độ " + current + "/" + target, id);
    },
    async finish(outcome) {
      db.prepare("UPDATE notices SET outcome=? WHERE id=?").run(outcome, id);
      db.close();
      await deliver();
    },
  };
}
