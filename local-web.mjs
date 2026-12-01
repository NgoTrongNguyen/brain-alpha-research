import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { deliverTelegram, recentPrivateChat, startTelegram, telegramConfig, telegramRequest } from "./lib/telegram.mjs";
import { pollTelegramRemote } from "./lib/telegram-remote.mjs";
import { windowsRemoteSettings } from "./lib/remote-settings.mjs";
import { BrainClient, BrainError } from "./lib/brain.mjs";
import { operatorProfiles } from "./lib/operator-budget.mjs";

const projectRoot = fileURLToPath(new URL("./", import.meta.url));
const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.css", ["app.css", "text/css; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/alpha-logo.png", ["alpha-logo.png", "image/png"]],
].map(([path, [name, type]]) => [path, { type, buffer: readFileSync(new URL(`./web/${name}`, import.meta.url)) }]));

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function launchResearch(args) {
  const env = { ...process.env };
  delete env.BRAIN_EMAIL;
  delete env.BRAIN_PASSWORD;
  delete env.TELEGRAM_BOT_TOKEN;
  delete env.TELEGRAM_CHAT_ID;
  return fork(resolve(projectRoot, "research.mjs"), args, {
    cwd: projectRoot,
    env,
    execArgv: [],
    silent: true,
    windowsHide: true,
  });
}

function integer(value, max, label) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new HttpError(400, `${label} phải từ 1 đến ${max}.`);
  }
  return value;
}

function parseRun(value) {
  if (!value || typeof value !== "object") throw new HttpError(400, "Thông tin phiên chạy không hợp lệ.");
  const email = typeof value.email === "string" ? value.email.trim() : "";
  const password = typeof value.password === "string" ? value.password : "";
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpError(400, "Nhập địa chỉ email BRAIN hợp lệ.");
  }
  if (!password || password.length > 512) throw new HttpError(400, "Nhập mật khẩu BRAIN.");
  if (!["TOP3000", "TOP1000"].includes(value.universe)) throw new HttpError(400, "Universe không hợp lệ.");
  const complexity = value.complexity ?? "auto";
  if (typeof complexity !== "string" || !Object.hasOwn(operatorProfiles, complexity)) {
    throw new HttpError(400, "Chế độ operator không hợp lệ.");
  }
  const options = {
    universe: value.universe,
    target: value.target == null ? null : integer(value.target, 100, "Mục tiêu"),
    limit: integer(value.limit, 100, "Số mô phỏng mỗi đợt"),
    parallel: integer(value.parallel, 3, "Mô phỏng đồng thời"),
    complexity,
    waitSeconds: integer(value.waitSeconds, 3600, "Thời gian chờ"),
    autoSubmit: value.autoSubmit === true,
    goodOnly: value.goodOnly === true,
    telegram: value.telegram === true,
    watch: value.watch === true,
    newTarget: value.newTarget === true,
  };
  if (options.newTarget && options.target === null) throw new HttpError(400, "Đặt số mục tiêu để bắt đầu đếm lại.");
  const args = [
    "run", "--credentials-stdin", "--universe", options.universe, "--parallel", String(options.parallel),
    "--limit", String(options.limit), "--wait", String(options.waitSeconds),
  ];
  if (options.target !== null) args.push("--target", String(options.target));
  if (complexity !== "auto") args.push("--complexity", complexity);
  if (options.autoSubmit) args.push("--auto-submit");
  if (options.goodOnly) args.push("--good-only");
  if (options.watch) args.push("--watch");
  if (options.newTarget) args.push("--new-target");
  return { args, options, credentials: { email, password } };
}

function parseProfile(value, previous) {
  const email = typeof value?.email === "string" ? value.email.trim() : "";
  const sameEmail = email.toLowerCase() === previous?.credentials.email.toLowerCase();
  const password = value?.password || (sameEmail ? previous.credentials.password : "");
  const { credentials } = parseRun({ email, password, universe: "TOP3000", parallel: 2, limit: 3, waitSeconds: 900 });
  const token = (typeof value?.botToken === "string" ? value.botToken.trim() : "") || previous?.config?.token;
  const chatId = typeof value?.chatId === "string" ? value.chatId.trim() : previous?.config?.chatId;
  if (value?.disableTelegram === true || (!token && !chatId)) return { credentials, config: null };
  if (!token || !chatId) throw new HttpError(400, "Nhập cả bot token và Chat ID để bật Telegram, hoặc để trống cả hai.");
  if (!/^\d+:[\w-]+$/.test(token)) throw new HttpError(400, "Bot token Telegram không đúng định dạng.");
  if (!/^[1-9]\d{0,15}$/.test(chatId)) throw new HttpError(400, "Điều khiển từ xa cần Chat ID dạng số của chat riêng.");
  return { credentials, config: { token, chatId } };
}

function databaseForAccount(accountId) {
  const primary = resolve(projectRoot, ".research", "brain.sqlite");
  if (!accountId || !existsSync(primary)) return primary;
  const store = new DatabaseSync(primary, { readOnly: true });
  try {
    const meta = store.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
    const owner = meta && store.prepare("SELECT value FROM meta WHERE key = 'brain_user'").get()?.value;
    if (!owner || owner === accountId) return primary;
  } finally { store.close(); }
  const key = createHash("sha256").update(accountId).digest("hex");
  return resolve(projectRoot, ".research", "accounts", key + ".sqlite");
}

async function readJson(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) {
    throw new HttpError(415, "Yêu cầu phải có kiểu application/json.");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 8192) throw new HttpError(413, "Yêu cầu quá lớn.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Dữ liệu JSON không hợp lệ.");
  }
}

export function createLocalServer({ launch = launchResearch, telegramOptions = {}, remote, remoteSettings,
  login = (email, password) => new BrainClient().login(email, password), accountDatabase = databaseForAccount } = {}) {
  const clients = new Set();
  let remoteSignal;
  let savingRemote = false;
  let shuttingDown = false;
  let child = null;
  let lines = [];
  let state = { phase: "idle", options: null, progress: null, startedAt: null, exitCode: null,
    profileReady: Boolean(remote), telegramRemote: Boolean(remote?.config), telegramRemoteSetup: Boolean(remoteSettings) };
  let nextLine = 0;

  function event(response, name, value) {
    if (response.writableLength > 256 * 1024) { response.end(); return; }
    response.write(`event: ${name}\ndata: ${JSON.stringify(value)}\n\n`);
  }

  function broadcast(name, value) {
    for (const response of clients) event(response, name, value);
  }

  function setState(changes) {
    state = { ...state, ...changes };
    broadcast("state", state);
  }

  function append(text, type, secrets = []) {
    let safe = stripVTControlCharacters(String(text)).trimEnd();
    for (const value of secrets) safe = safe.replaceAll(value, "[ẩn]");
    if (!safe) return;
    const line = { id: ++nextLine, text: safe.slice(0, 4000), type };
    lines.push(line);
    if (lines.length > 700) lines.shift();
    broadcast("line", line);
  }

  function snapshot() {
    return { state, lines };
  }

  function start(data) {
    if (child) throw new HttpError(409, "Một phiên nghiên cứu đang chạy.");
    if (savingRemote) throw new HttpError(409, "Đang lưu tài khoản. Hãy thử lại sau.");
    if (remoteSettings && !remote) throw new HttpError(401, "Đăng nhập BRAIN trước khi chạy nghiên cứu.");
    if (remoteSettings && data && typeof data === "object") {
      data = { ...data, ...remote.credentials, telegram: data.telegram ?? Boolean(remote.config) };
    } else if (remote && data && typeof data === "object") {
      const inputEmail = typeof data.email === "string" ? data.email.trim() : "";
      if (!data.password && (!inputEmail || inputEmail.toLowerCase() === remote.credentials.email.toLowerCase())) {
        data = { ...data, ...remote.credentials };
      }
    }
    const { args, options, credentials } = parseRun(data);
    if (remoteSettings && remote.accountId) args.push("--db", accountDatabase(remote.accountId));
    let notices;
    if (options.telegram) {
      let config;
      try { config = telegramConfig(data.botToken || remote?.config?.token, data.chatId || remote?.config?.chatId); }
      catch { throw new HttpError(400, "Điền bot token và Chat ID hợp lệ, hoặc đặt hai biến môi trường Telegram."); }
      notices = startTelegram(config, options.universe, { ...telegramOptions, log: msg => append(msg, "error") });
    }
    let active;
    try { active = launch(args); }
    catch (error) {
      void notices?.finish("Không khởi động được phiên nghiên cứu.").catch(() => append("Chưa lưu được thông báo Telegram.", "error"));
      throw error;
    }
    child = active;
    const secrets = [credentials.password, credentials.email].sort((a, b) => b.length - a.length);
    lines = [];
    nextLine = 0;
    state = { ...state, phase: "running", options, progress: null, startedAt: new Date().toISOString(), exitCode: null };
    broadcast("snapshot", snapshot());
    append(`Bắt đầu · ${options.universe} · Delay 1 · ${options.parallel} mô phỏng đồng thời`, "system");

    for (const [stream, type] of [[active.stdout, "output"], [active.stderr, "error"]]) {
      createInterface({ input: stream, crlfDelay: Infinity })
        .on("line", (line) => append(line, type, secrets));
    }
    active.on("message", (message) => {
      if (message?.type === "progress" && Number.isSafeInteger(message.current) && Number.isSafeInteger(message.target)) {
        setState({ progress: { current: message.current, target: message.target } });
        notices?.progress(message.current, message.target);
      }
    });
    active.once("error", () => append("Không khởi động được tiến trình nghiên cứu.", "error"));
    active.once("close", (code, signal) => {
      const stopped = state.phase === "stopping";
      const phase = code === 0 ? (stopped ? "stopped" : "finished") : "failed";
      if (!stopped || code !== 0) {
        append(code === 0 ? "Phiên chạy đã kết thúc." : `Tiến trình kết thúc với mã ${code ?? "không xác định"}.`, code === 0 ? "system" : "error");
      }
      child = null;
      secrets.length = 0;
      setState({ phase, exitCode: code });
      const outcome = phase === "finished" ? "Phiên nghiên cứu đã hoàn tất." : phase === "stopped" ? "Bạn đã dừng phiên nghiên cứu."
        : "Tiến trình nghiên cứu dừng bất thường (" + (signal || code || "không rõ nguyên nhân") + ").";
      void notices?.finish(outcome).catch(() => append("Chưa lưu được thông báo Telegram.", "error"));
    });
    active.stdin.on("error", () => append("Không gửi được thông tin đăng nhập vào tiến trình.", "error"));
    active.stdin.end(JSON.stringify(credentials));
  }

  function stop() {
    if (!child || state.phase === "stopping") return false;
    setState({ phase: "stopping" });
    append("Đang lưu tiến độ và dừng phiên…", "system");
    if (child.connected) child.send({ type: "stop" }, () => {});
    return true;
  }

  async function saveProfile(data) {
    if (!remoteSettings) throw new HttpError(404, "Mở dashboard bằng start-remote.ps1 để lưu cấu hình.");
    if (child || savingRemote) throw new HttpError(409, "Đợi phiên chạy hoặc lần lưu hiện tại kết thúc.");
    const next = parseProfile(data, remote);
    savingRemote = true;
    try {
      if (next.config && (next.config.token !== remote?.config?.token || next.config.chatId !== remote?.config?.chatId)) {
        let chat;
        try {
          chat = await telegramRequest(next.config.token, "getChat", { chat_id: next.config.chatId }, { fetcher: telegramOptions.fetcher });
        } catch (error) {
          if (error.telegramCode === 400 || error.telegramCode === 403) {
            throw new HttpError(400, "Bot chưa truy cập được Chat ID này. Gửi /start trong chat riêng rồi thử lại.");
          }
          throw new HttpError(400, error.message);
        }
        if (chat?.type !== "private" || String(chat.id) !== next.config.chatId) {
          throw new HttpError(400, "Chat ID phải là chat riêng với bot Telegram.");
        }
      }
      const unchanged = remote?.accountId && remote.credentials.email === next.credentials.email
        && remote.credentials.password === next.credentials.password;
      try {
        next.accountId = unchanged ? remote.accountId : await login(next.credentials.email, next.credentials.password);
      } catch (error) {
        throw error instanceof BrainError && error.status === 401 ? new HttpError(401, error.message)
          : new HttpError(503, "Chưa xác minh được đăng nhập BRAIN. Kiểm tra kết nối và thử lại.");
      }
      try {
        await remoteSettings.save({ ...next.credentials, accountId: next.accountId,
          botToken: next.config?.token ?? null, chatId: next.config?.chatId ?? null });
      } catch (error) {
        throw new HttpError(503, error.message);
      }
      if (!shuttingDown) {
        if (remote && remote.accountId !== next.accountId) {
          lines = [];
          nextLine = 0;
          state = { ...state, phase: "idle", options: null, progress: null, startedAt: null, exitCode: null };
        }
        activateRemote(next);
        broadcast("snapshot", snapshot());
      }
    } finally {
      savingRemote = false;
    }
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch((error) => {
      if (res.headersSent) { res.end(); return; }
      const status = error instanceof HttpError ? error.status : 500;
      json(res, status, { error: status === 500 ? "Dashboard gặp lỗi nội bộ." : error.message });
    });
  });

  function json(res, status, data) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(data));
  }

  async function handle(req, res) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    const port = server.address()?.port;
    const host = req.headers.host;
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(host)) throw new HttpError(403, "Chỉ hỗ trợ truy cập localhost.");
    const url = new URL(req.url, `http://${host}`);
    const asset = assets.get(url.pathname);
    if (req.method === "GET" && asset) {
      res.writeHead(200, { "Content-Type": asset.type });
      res.end(asset.buffer);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/state") return json(res, 200, snapshot());
    if (req.method === "GET" && url.pathname === "/api/profile") {
      if (!remoteSettings || !remote) throw new HttpError(404, "Chưa lưu tài khoản.");
      return json(res, 200, { email: remote.credentials.email, chatId: remote.config?.chatId ?? "", telegram: Boolean(remote.config) });
    }
    if (req.method === "GET" && url.pathname === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "X-Accel-Buffering": "no" });
      clients.add(res);
      event(res, "snapshot", snapshot());
      const heartbeat = setInterval(() => { if (!res.writableEnded) res.write(": keep-alive\n\n"); }, 20_000);
      res.on("close", () => { clearInterval(heartbeat); clients.delete(res); });
      return;
    }
    if (req.method === "POST" && ["/api/run", "/api/stop", "/api/telegram-chat", "/api/telegram-remote", "/api/profile"].includes(url.pathname)) {
      if (req.headers.origin !== `http://${host}`) throw new HttpError(403, "Nguồn yêu cầu không hợp lệ.");
      const data = await readJson(req);
      if (url.pathname === "/api/telegram-remote" || url.pathname === "/api/profile") {
        await saveProfile(data);
        return json(res, 200, { configured: true });
      }
      if (url.pathname === "/api/telegram-chat") {
        try {
          if (remote?.config && (!data.botToken || data.botToken.trim() === remote.config.token)) {
            return json(res, 200, { chatId: remote.config.chatId });
          }
          return json(res, 200, await recentPrivateChat(data.botToken || undefined, telegramOptions.fetcher, data.challenge));
        }
        catch (error) { throw new HttpError(400, error.message); }
      }
      if (url.pathname === "/api/run") start(data);
      else stop();
      return json(res, 202, { accepted: true });
    }
    throw new HttpError(404, "Không tìm thấy trang.");
  }

  function activateRemote(activeRemote) {
    remoteSignal?.abort();
    remote = activeRemote;
    const { config, credentials } = activeRemote;
    setState({ profileReady: true, telegramRemote: Boolean(config) });
    if (!config) return;
    remoteSignal = new AbortController();
    const signal = remoteSignal.signal;
    const noticeOptions = { ...telegramOptions, log: msg => append(msg, "error") };
    void deliverTelegram(config, noticeOptions).catch(() => append("Chưa đọc được hàng đợi Telegram.", "error"));
    void pollTelegramRemote(config, {
      state: () => state,
      stop,
      run(options) {
        if (child) return "Đang có phiên nghiên cứu. Nhắn /status để xem tiến độ.";
        try {
          start({ ...options, ...credentials, telegram: true, botToken: config.token, chatId: config.chatId });
          const scope = options.target === null ? "một đợt, tối đa " + options.limit + " mô phỏng mới" :
            (options.autoSubmit ? "tự nộp " : "tìm ") + options.target + " Alpha đạt chuẩn" + (options.goodOnly ? " từ Good trở lên" : "");
          const batchSubmit = options.target === null && options.autoSubmit ? " Tự nộp đang bật." : "";
          return "Đã khởi chạy " + options.universe + " · " + scope + "." + batchSubmit;
        } catch (error) {
          return error instanceof HttpError ? error.message : "Không khởi động được phiên. Xem Terminal trên dashboard.";
        }
      },
    }, { fetcher: telegramOptions.fetcher, signal, log: noticeOptions.log })
      .catch(() => append("Điều khiển Telegram bị gián đoạn. Khởi động lại dashboard.", "error"));
  }

  if (remote) server.once("listening", () => activateRemote(remote));

  return {
    server,
    shutdown() {
      shuttingDown = true;
      remoteSignal?.abort();
      stop();
      for (const client of clients) client.end();
      server.close();
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { port: { type: "string", default: "8765" }, "telegram-remote": { type: "boolean" } } });
  const port = Number(values.port);
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) {
    console.error("Cổng localhost phải từ 1024 đến 65535.");
    process.exitCode = 1;
  } else {
    let remote, remoteSettings;
    if (values["telegram-remote"]) {
      remoteSettings = windowsRemoteSettings();
      try {
        const saved = await remoteSettings.load();
        const env = { email: process.env.BRAIN_EMAIL, password: process.env.BRAIN_PASSWORD,
          botToken: process.env.TELEGRAM_BOT_TOKEN, chatId: process.env.TELEGRAM_CHAT_ID };
        if (saved) remote = { ...parseProfile(saved), accountId: typeof saved.accountId === "string" ? saved.accountId : null };
        else if (Object.values(env).every(Boolean)) remote = parseProfile(env);
      } catch (error) {
        console.error(error.message + " Mở dashboard để nhập lại cấu hình.");
      }
    }
    const dashboard = createLocalServer({ remote, remoteSettings });
    dashboard.server.on("error", (error) => {
      console.error(error.code === "EADDRINUSE" ? `Cổng ${port} đang được sử dụng.` : error.message);
      process.exitCode = 1;
    });
    dashboard.server.listen(port, "127.0.0.1", () => {
      console.log(`Alpha Research · http://127.0.0.1:${port}`);
      if (!remote && process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) {
        try { void deliverTelegram(telegramConfig(), { log: console.error }).catch(() => console.error("Chưa đọc được hàng đợi Telegram.")); }
        catch { console.error("Cấu hình Telegram chưa hợp lệ."); }
      }
      if (remote?.config) console.log("Da bat dieu khien Telegram. Nhan /help cho bot.");
    });
    process.once("SIGINT", dashboard.shutdown);
    process.once("SIGTERM", dashboard.shutdown);
  }
}
