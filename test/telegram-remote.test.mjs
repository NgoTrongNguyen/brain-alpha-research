import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createLocalServer } from "../local-web.mjs";
import { remoteCommand } from "../lib/telegram-remote.mjs";
import { BrainError } from "../lib/brain.mjs";

test("Telegram supports a bounded batch, a target and familiar Vietnamese requests", () => {
  assert.deepEqual(remoteCommand("Chạy nghiên cứu 3 alpha TOP1000 tốt parallel=1"), {
    action: "run", options: { universe: "TOP1000", target: 3, limit: 3, parallel: 1, waitSeconds: 900, goodOnly: true, newTarget: true },
  });
  assert.deepEqual(remoteCommand("/batch 5").options, {
    universe: "TOP3000", target: null, limit: 5, parallel: 2, waitSeconds: 900, goodOnly: false,
  });
  assert.equal(remoteCommand("Xem tiến độ").action, "status");
  assert.equal(remoteCommand("Dừng phiên").action, "stop");
  const resumed = remoteCommand("/run 2 resume limit=8 wait=600");
  assert.equal(resumed.options.newTarget, false);
  assert.equal(resumed.options.limit, 8);
  assert.equal(resumed.options.waitSeconds, 600);
  assert.equal(remoteCommand("/run 1 top1000 submit good").options.autoSubmit, true);
  const batchSubmit = remoteCommand("/batch 5 top3000 submit").options;
  assert.equal(batchSubmit.autoSubmit, true);
  assert.equal(batchSubmit.target, null);
  assert.equal(batchSubmit.limit, 5);
  assert.equal(remoteCommand("/run 2 ops=compact").options.complexity, "compact");
  assert.equal(remoteCommand("/run 2 ops=auto").options.complexity, "auto");
  for (const input of ["/run 101", "/run 2 3", "/run 1 TOP500", "/run 1 submit submit", "/run 2; hostname",
    "/run 3 parallel=4", "/run wait=3601", "/run limit=0"]) {
    assert.equal(remoteCommand(input).action, "help");
  }
});

test("web setup starts Telegram and reuses saved credentials for web and owner commands", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-remote-"));
  const path = join(dir, "notices.sqlite");
  const inbox = new EventEmitter();
  const outgoing = new EventEmitter();
  const sent = [];
  const launches = [];
  const token = "12345:fake-token";
  let saved;
  let loginCalls = 0;
  let child;
  let credentials;
  let batch = null;
  const dashboard = createLocalServer({
    remoteSettings: { async save(config) { saved = config; } },
    async login(email, password) {
      loginCalls++;
      if (password === "wrong") throw new BrainError("BRAIN từ chối đăng nhập.", 401);
      return email === "second@example.test" ? "other-account" : "test-account";
    },
    accountDatabase: id => id + ".sqlite",
    telegramOptions: { path, async fetcher(url, request) {
      const body = JSON.parse(request.body);
      if (url.endsWith("/getChat")) return Response.json({ ok: true, result: { id: 42, type: "private" } });
      if (url.endsWith("/sendMessage")) {
        sent.push(body);
        outgoing.emit("message");
        return Response.json({ ok: true, result: {} });
      }
      assert.equal(url, "https://api.telegram.org/bot" + token + "/getUpdates");
      const updates = batch ?? (await once(inbox, "updates", { signal: request.signal }))[0];
      batch = null;
      return Response.json({ ok: true, result: updates });
    } },
    launch(args) {
      launches.push(args);
      child = new EventEmitter();
      child.connected = true;
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin.on("data", data => { credentials = JSON.parse(data.toString()); });
      child.send = (message, callback) => {
        assert.equal(message.type, "stop");
        callback();
        child.connected = false;
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      };
      return child;
    },
  });
  const message = (update_id, text, { chat = 42, from = chat, type = "private", stale = false } = {}) => ({
    update_id, message: { text, chat: { id: chat, type }, from: { id: from },
      date: Math.ceil(Date.now() / 1000) - (stale ? 600 : 0) },
  });
  function deliver(...updates) {
    if (inbox.listenerCount("updates")) inbox.emit("updates", updates);
    else batch = updates;
  }
  async function received(pattern) {
    const signal = AbortSignal.timeout(3000);
    while (!sent.some(body => pattern.test(body.text))) await once(outgoing, "message", { signal });
  }
  dashboard.server.listen(0, "127.0.0.1");
  await once(dashboard.server, "listening");
  const base = "http://127.0.0.1:" + dashboard.server.address().port;
  const post = (route, payload, origin = base) => fetch(base + route, {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(payload),
  });
  try {
    const readState = async () => (await (await fetch(base + "/api/state")).json()).state;
    const runOptions = { universe: "TOP3000", limit: 2, parallel: 2, waitSeconds: 30 };
    assert.equal((await readState()).profileReady, false);
    assert.equal((await post("/api/run", runOptions)).status, 401);
    const settings = { email: "owner@example.test", password: "test-only", botToken: token, chatId: "42" };
    assert.equal((await post("/api/profile", settings, "http://other.invalid")).status, 403);
    assert.equal((await post("/api/profile", { ...settings, chatId: "41" })).status, 400);
    assert.equal((await post("/api/profile", { email: settings.email, password: "wrong" })).status, 401);
    assert.equal(saved, undefined);
    assert.equal((await post("/api/profile", { email: settings.email, password: settings.password })).status, 200);
    assert.equal((await readState()).profileReady, true);
    assert.equal((await readState()).telegramRemote, false);
    assert.deepEqual(saved, { email: settings.email, password: settings.password, accountId: "test-account", botToken: null, chatId: null });
    assert.equal((await post("/api/profile", { email: settings.email, botToken: token, chatId: "42" })).status, 200);
    assert.equal(loginCalls, 2);
    assert.deepEqual(saved, { ...settings, accountId: "test-account" });
    assert.deepEqual(await (await fetch(base + "/api/profile")).json(), { email: settings.email, chatId: "42", telegram: true });
    const snapshot = await (await fetch(base + "/api/state")).text();
    assert.match(snapshot, /"telegramRemote":true/);
    assert.ok(!snapshot.includes(settings.password) && !snapshot.includes(settings.botToken));
    deliver(message(1, "/run 9", { chat: 43 }), message(2, "/run 9", { from: 43 }),
      message(3, "/run 9", { type: "group" }), message(4, "/run 9", { stale: true }),
      message(5, "/run 2 top1000 good submit ops=deep"), message(5, "/stop"), message(6, "/run 2"));
    await received(/Đang có phiên/);
    assert.equal(sent.length, 2);
    assert.equal(launches.length, 1);
    assert.deepEqual(launches[0].slice(-9), ["--target", "2", "--complexity", "deep", "--auto-submit", "--good-only", "--new-target", "--db", "test-account.sqlite"]);
    assert.deepEqual(credentials, { email: "owner@example.test", password: "test-only" });
    child.emit("message", { type: "progress", current: 1, target: 2 });
    deliver(message(7, "/help"), message(8, "/status"), message(9, "dừng"));
    await received(/parallel=3.*3 mô phỏng đồng thời/);
    await received(/Tiến độ 1\/2 Alpha đã nộp/);
    await received(/Bạn đã dừng phiên/);
    assert.ok(sent.every(body => body.chat_id === "42" && !body.text.includes(token) && !body.text.includes("test-only")));
    const res = await fetch(base + "/api/state");
    assert.equal((await res.json()).state.phase, "stopped");
    assert.equal((await post("/api/run", { ...runOptions, telegram: false })).status, 202);
    assert.equal(launches.length, 2);
    assert.deepEqual(credentials, { email: settings.email, password: settings.password });
    assert.equal((await post("/api/profile", { email: settings.email, disableTelegram: true })).status, 409);
    assert.equal((await post("/api/stop", {})).status, 202);
    assert.equal((await post("/api/profile", { email: "second@example.test", password: "new-pass", disableTelegram: true })).status, 200);
    assert.equal((await readState()).telegramRemote, false);
    assert.equal((await post("/api/run", runOptions)).status, 202);
    assert.equal(launches[2].at(-1), "other-account.sqlite");
    assert.deepEqual(credentials, { email: "second@example.test", password: "new-pass" });
  } finally {
    const closed = once(dashboard.server, "close");
    dashboard.shutdown();
    await closed;
    unlinkSync(path);
    rmdirSync(dir);
  }
});
