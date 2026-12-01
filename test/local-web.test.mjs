import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { createLocalServer } from "../local-web.mjs";

test("the dashboard streams logs, routes options, redacts credentials and stops the child", async () => {
  const email = "local@example.test";
  const password = "test-only-<>?&";
  let args;
  let child;
  let stdin;
  let stopped = false;
  const dashboard = createLocalServer({
    launch(parameters) {
      args = parameters;
      child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.connected = true;
      stdin = "";
      child.stdin.setEncoding("utf8").on("data", (chunk) => { stdin += chunk; });
      child.send = (message, callback) => {
        assert.equal(message.type, "stop");
        stopped = true;
        callback();
        child.stdout.end("Đã dừng phiên. Tiến độ đã lưu.\n");
        child.stderr.end();
        child.emit("close", 0);
      };
      return child;
    },
  });

  dashboard.server.listen(0, "127.0.0.1");
  await once(dashboard.server, "listening");
  const base = `http://127.0.0.1:${dashboard.server.address().port}`;
  const send = (path, data, origin = base) => fetch(base + path, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  const data = {
    email, password, universe: "TOP1000", target: 2, limit: 3, parallel: 2, waitSeconds: 900,
    watch: false, autoSubmit: true, goodOnly: true, newTarget: false,
  };
  let reader;
  try {
    const page = await fetch(base);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /autocomplete="current-password"/);
    assert.match(html, /<option value="auto" selected>/);
    assert.equal((await fetch(base + "/app.css")).status, 200);
    assert.equal((await fetch(base + "/app.js")).status, 200);
    assert.equal((await send("/api/run", data, "http://other.invalid")).status, 403);
    assert.equal((await send("/api/run", { ...data, parallel: 4 })).status, 400);
    assert.equal(child, undefined);

    const stream = await fetch(base + "/api/events", { signal: AbortSignal.timeout(5_000) });
    reader = stream.body.getReader();
    const decoder = new TextDecoder();
    let events = "";
    async function readUntil(pattern) {
      while (!pattern.test(events)) {
        const part = await reader.read();
        assert.equal(part.done, false);
        events += decoder.decode(part.value, { stream: true });
      }
    }
    await readUntil(/"phase":"idle"/);

    assert.equal((await send("/api/run", data)).status, 202);
    assert.deepEqual(args, [
      "run", "--credentials-stdin", "--universe", "TOP1000", "--parallel", "2",
      "--limit", "3", "--wait", "900", "--target", "2", "--auto-submit", "--good-only",
    ]);
    assert.deepEqual(JSON.parse(stdin), { email, password });
    assert.equal((await send("/api/run", data)).status, 409);

    child.stdout.write(`Khởi chạy ${email} · ${password}\n`);
    child.emit("message", { type: "progress", current: 1, target: 2 });
    await readUntil(/"progress":\{"current":1,"target":2\}/);
    assert.match(events, /Khởi chạy \[ẩn\] · \[ẩn\]/);
    assert.ok(!events.includes(email) && !events.includes(password));

    assert.equal((await send("/api/stop", {})).status, 202);
    await readUntil(/"phase":"stopped"/);
    assert.ok(stopped);
    assert.match(events, /Tiến độ đã lưu/);
    const snapshot = await (await fetch(base + "/api/state")).json();
    assert.equal(snapshot.state.phase, "stopped");
    assert.equal(snapshot.state.options.complexity, "auto");
    assert.match(snapshot.lines.at(-1).text, /Tiến độ đã lưu/);
  } finally {
    if (reader) await reader.cancel().catch(() => {});
    dashboard.shutdown();
  }
});
