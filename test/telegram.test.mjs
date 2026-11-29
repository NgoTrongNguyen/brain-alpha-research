import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { startTelegram, deliverTelegram, recentPrivateChat, telegramConfig } from "../lib/telegram.mjs";

test("chat lookup reads a private /start and refuses to guess between recipients", async () => {
  const stub = (...chats) => async url => Response.json({
    ok: true,
    result: url.endsWith("/getMe") ? {username:"alpha_alert_bot"}
      : chats.map(([type,id,text])=>({message:{chat:{type,id},text}})),
  });
  const token = "12345:fake";
  assert.deepEqual(await recentPrivateChat(token,stub(["group",4,"/start"],["private",1,"/start"])), {chatId:"1"});
  const setup = await recentPrivateChat(token,stub(["private",4,"/start"],["private",1,"/start"]));
  assert.equal(setup.botUsername, "alpha_alert_bot");
  assert.match(setup.challenge, /^alpha_[a-f0-9]{32}$/);
  assert.deepEqual(await recentPrivateChat(token,stub(["private",1,"/start"],["group",4,setup.challenge]),setup.challenge), {waiting:true});
  assert.deepEqual(await recentPrivateChat(token,stub(["private",1,"/start " + setup.challenge]),setup.challenge), {chatId:"1"});
  assert.deepEqual(await recentPrivateChat(token,stub(["private",1,setup.challenge]),setup.challenge), {chatId:"1"});
  await assert.rejects(recentPrivateChat(token,stub(["private",4,setup.challenge],["private",1,setup.challenge]),setup.challenge),/Nhiều chat/);
});

test("chat lookup reports distinct API and network failures without exposing the token", async () => {
  const token = "12345:fake-secret";
  const api = (code, description, parameters) => async (url, options) => {
    assert.equal(url, "https://api.telegram.org/bot" + token + "/getUpdates");
    assert.deepEqual(JSON.parse(options.body), { allowed_updates: ["message"], timeout: 0 });
    return new Response(JSON.stringify({ok:false,error_code:code,description,parameters}), {status:code});
  };
  for (const [fetcher, expected] of [
    [api(401, token), /không chấp nhận bot token/],
    [api(409, "webhook " + token), /dùng webhook/],
    [api(409, token), /Một chương trình khác/],
    [api(429, token, {retry_after:17}), /17 giây/],
    [async () => { throw new DOMException(token, "TimeoutError"); }, /hết thời gian chờ/],
    [async () => { throw new Error(token); }, /chưa kết nối được/],
  ]) {
    await assert.rejects(recentPrivateChat(token, fetcher), error => expected.test(error.message) && !error.message.includes(token));
  }
});

test("opted-in sessions deliver progress once and recover dead owners only for the matching chat", async () => {
  const dir = mkdtempSync(join(tmpdir(),"brain-notify-"));
  const path = join(dir,"messages.sqlite");
  const config = telegramConfig("12345:test-token","-301");
  const messages = [];
  const options = {path, async fetcher(url,req) {
    assert.equal(url,"https://api.telegram.org/bot12345:test-token/sendMessage");
    messages.push(JSON.parse(req.body));
    return {ok:true, async json(){return {ok:true};}};
  }};
  try {
    const notice = startTelegram(config,"TOP3000",options);
    notice.progress(1,2);
    await notice.finish("Bạn đã dừng phiên nghiên cứu.");
    assert.equal(messages.length,1);
    assert.equal(messages[0].chat_id,"-301");
    assert.match(messages[0].text,/1\/2/);
    await deliverTelegram(config,options);
    assert.equal(messages.length,1);
    const recover = startTelegram(config,"TOP1000",options);
    const db = new DatabaseSync(path);
    db.exec("UPDATE notices SET pid=2147483646");
    await deliverTelegram({...config,chatId:"12"},options);
    assert.equal(messages.length,1);
    await deliverTelegram(config,options);
    assert.equal(messages.length,2);
    assert.match(messages[1].text,/gián đoạn/);
    assert.equal(db.prepare("SELECT count(*) AS n FROM notices").get().n,0);
    db.close();
    await recover.finish("finished");
    assert.equal(messages.length,2);
  } finally {unlinkSync(path);rmdirSync(dir);}
});
