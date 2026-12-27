import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("link do simulador pareia só o chat privado e atende sem bot.db", async t => {
  const cwd = process.cwd();
  const argv = process.argv;
  const env = process.env;
  t.after(() => { process.chdir(cwd); process.argv = argv; process.env = env; });
  process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "hush-pair-test-")));
  process.env = { HUSH_TELEGRAM_TOKEN: "123:offline" };
  process.argv = ["node", "telegram-bot.ts", "--pair"];
  let code: string | undefined;
  let calls = 0;
  const replies: { chat_id: number; text: string }[] = [];
  t.mock.method(console, "log", (s: string) => {
    if (s.includes("?start=")) code = s.match(/testbot\?start=([a-f0-9]{16})$/)?.[1];
  });
  function msg(update_id: number, id: number, text: string, type = "private") {
    return { update_id, message: { chat: { id, type }, from: { id }, text } };
  }
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    let result: unknown = true;
    if (url.endsWith("/getMe")) result = { username: "testbot" };
    if (url.endsWith("/getUpdates")) {
      if (!code || calls > 1) {
        process.emit("SIGTERM", "SIGTERM");
        result = [];
      } else if (calls++ === 0) {
        result = [msg(1, 9, "/start " + code, "group"), msg(2, 7, "/start " + code)];
      } else result = [msg(3, 9, "/saldo"), msg(4, 7, "/carteiras")];
    }
    if (url.endsWith("/sendMessage")) replies.push(JSON.parse(String(init.body)));
    return Response.json({ ok: true, result });
  });
  await import("../telegram-bot.js");
  assert.ok(code);
  assert.deepEqual(JSON.parse(fs.readFileSync(".env.telegram.operator", "utf8")), { userId: 7, chatId: 7 });
  assert.deepEqual(replies.map(r => r.chat_id), [7]);
  assert.match(replies[0].text, /Carteiras indisponíveis/);
});
