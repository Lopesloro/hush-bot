import assert from "node:assert/strict";
import test from "node:test";
import { createPaperMarket } from "../simulation/paper-market.js";
import { createTelegramSimulation } from "../simulation/telegram.js";
import { createTelegramApi, discoverPrivateChats, pairPrivateChat, pollTelegram } from "../simulation/telegram-api.js";

const token = "fixture-value";
const operator = { id: 42 };
const chat = { id: 42, type: "private" };

function command(update_id: number, text: string, from = operator, room = chat) {
  return { update_id, message: { text, from, chat: room } };
}

function callback(update_id: number, data: string, id: string) {
  return { update_id, callback_query: { id, from: operator, message: { chat }, data } };
}

test("transporte Telegram faz polling, usa IDs distintos para autorizar, reconhece clique e avança o cursor", async () => {
  const stop = new AbortController();
  const market = createPaperMarket();
  const handle = createTelegramSimulation(operator.id, market, { chatId: chat.id, sessionId: "local-test" });
  const offsets: (number | undefined)[] = [];
  const answers: { callback_query_id: string; text?: string }[] = [];
  const sent: { chat_id: number; text: string; reply_markup?: { inline_keyboard: { callback_data: string }[][] } }[] = [];
  const waits: number[] = [];
  const attempts: string[] = [];
  let polls = 0;
  let replyAttempts = 0;

  const api = createTelegramApi(token, async (url, init) => {
    assert.equal(init?.method, "POST");
    assert.equal(init.redirect, "error");
    const method = String(url).split("/").at(-1);
    assert.equal(String(url), `https://api.telegram.org/bot${token}/${method}`);
    const params = JSON.parse(String(init.body));
    attempts.push(method ?? "");
    if (method === "getUpdates") {
      offsets.push(params.offset);
      assert.equal(params.timeout, 25);
      assert.deepEqual(params.allowed_updates, ["message", "callback_query"]);
      polls++;
      if (polls === 1) return Response.json({ ok: false, error_code: 429, parameters: { retry_after: 2 } }, { status: 429 });
      if (polls === 2) return Response.json({ ok: true, result: [
        command(9, "/comprar", { id: 99 }),
        command(10, "/comprar", operator, { id: 77, type: "private" }),
        command(11, "/comprar"),
      ] });
      const confirm = sent[0].reply_markup?.inline_keyboard[0][0].callback_data;
      assert.match(confirm ?? "", /^confirm:local-test:/);
      if (polls === 3) return Response.json({ ok: true, result: [
        command(11, "/comprar"),
        callback(12, confirm!, "click-1"),
        callback(13, confirm!, "click-1"),
        callback(14, confirm!, "click-2"),
        command(15, "/avancar"),
        command(16, "/avancar"),
      ] });
      stop.abort();
      return Response.json({ ok: true, result: [] });
    }
    if (method === "answerCallbackQuery") answers.push(params);
    else {
      assert.equal(method, "sendMessage");
      assert.equal(params.chat_id, chat.id);
      if (params.text.startsWith("Saldo simulado:") && replyAttempts++ === 0) {
        return Response.json({ ok: false, error_code: 502 }, { status: 502 });
      }
      sent.push(params);
    }
    return Response.json({ ok: true, result: true });
  });

  await pollTelegram(api, handle, stop.signal, { wait: async (ms) => { waits.push(ms); } });
  assert.deepEqual(offsets, [undefined, undefined, 12, 17]);
  assert.deepEqual(waits, [2_000, 1_000]);
  assert.deepEqual(answers, [
    { callback_query_id: "click-1", text: "Simulação confirmada." },
    { callback_query_id: "click-1", text: "Clique já processado." },
    { callback_query_id: "click-2", text: "Cotação inválida ou já processada." },
  ]);
  assert.equal(sent.length, 4);
  assert.equal(replyAttempts, 2);
  assert.equal(attempts.filter((method) => method === "sendMessage").length, 5);
  assert.deepEqual(market.position(), { phase: "PumpSwap", lamports: 69_500, units: 101, fees: 500 });
});

test("descoberta lê /start privado e devolve só os IDs sem enviar resposta nem avançar o cursor", async () => {
  let calls = 0;
  const api = createTelegramApi(token, async (url, init) => {
    assert.match(String(url), /\/getUpdates$/);
    assert.deepEqual(JSON.parse(String(init?.body)), { timeout: 0, allowed_updates: ["message", "callback_query"] });
    calls++;
    return Response.json({ ok: true, result: [
      command(1, "/saldo"),
      command(2, "/start", operator, { id: 42, type: "group" }),
      command(3, "/start"),
      command(4, "/start"),
    ] });
  });
  assert.deepEqual(await discoverPrivateChats(api), [{ userId: 42, chatId: 42 }]);
  assert.equal(calls, 1);
});

test("reinício invalida a confirmação anterior e falha de autenticação omite o corpo da API", async () => {
  const original = createTelegramSimulation(42, createPaperMarket(), { sessionId: "first" });
  const [message] = original(command(1, "/comprar"));
  assert.equal(message.method, "sendMessage");
  const data = message.params.reply_markup?.inline_keyboard[0][0].callback_data;
  assert.ok(data);
  const market = createPaperMarket();
  const restarted = createTelegramSimulation(42, market, { sessionId: "second" });
  restarted(command(2, "/comprar"));
  assert.match(JSON.stringify(restarted(callback(3, data, "antigo"))), /Cotação inválida/);
  assert.equal(market.position().units, 0);

  const api = createTelegramApi(token, async () =>
    Response.json({ ok: false, error_code: 401, description: token }, { status: 401 }));
  await assert.rejects(api.getUpdates(undefined, 0), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /Telegram getUpdates falhou \(401\)/);
    assert.equal(error.message.includes(token), false);
    return true;
  });
});

test("pareia apenas o chat privado que envia o código da sessão", async () => {
  const offsets: (number | undefined)[] = [];
  const api = createTelegramApi(token, async (url, init) => {
    const method = String(url).split("/").at(-1);
    if (method === "getMe") return Response.json({ ok: true, result: { username: "hush_fixture_bot" } });
    assert.equal(method, "getUpdates");
    const params = JSON.parse(String(init?.body));
    offsets.push(params.offset);
    const result = offsets.length === 1
      ? [command(7, "/start"), command(8, "/start codigo-antigo"), command(9, "/start codigo-da-sessao", operator, { id: 77, type: "group" })]
      : [command(7, "/start codigo-da-sessao", { id: 13 }, { id: 13, type: "private" }), command(10, "/start codigo-da-sessao")];
    return Response.json({ ok: true, result });
  });
  const signal = new AbortController().signal;
  assert.equal(await api.username(signal), "hush_fixture_bot");
  assert.deepEqual(await pairPrivateChat(api, "codigo-da-sessao", signal), { userId: 42, chatId: 42 });
  assert.deepEqual(offsets, [undefined, 10]);
});

test("abre todas as opções do menu e pagina a lista pública apenas no chat autorizado", () => {
  const market = createPaperMarket();
  const operational = Array.from({ length: 40 }, (_, index) => `carteira_publica_${index + 1}`);
  const handle = createTelegramSimulation(operator.id, market, {
    wallets: () => ({ master: "master_publica", funding: "abastecimento_publico", operational }),
  });

  const [home] = handle(command(1, "/start codigo"));
  assert.equal(home.method, "sendMessage");
  const buttons = home.params.reply_markup?.inline_keyboard.flat() ?? [];
  assert.equal(buttons.length, 7);
  const expected = [/master_publica/, /Cotar compra/, /Nenhuma posição aberta/, /curva/, /Nenhuma operação confirmada/, /Relatório de distribuição/, /Ajuda/];
  for (const [index, button] of buttons.entries()) {
    const [ack, reply] = handle(callback(index + 2, button.callback_data, `menu-${index}`));
    assert.equal(ack.method, "answerCallbackQuery");
    assert.match(JSON.stringify(reply), expected[index]);
  }
  assert.match(JSON.stringify(handle(callback(20, "menu:wallets:0", "page-one"))), /carteira_publica_8/);
  assert.match(JSON.stringify(handle(callback(21, "menu:wallets:4", "page-five"))), /carteira_publica_40/);
  assert.doesNotMatch(JSON.stringify(handle({
    ...callback(22, "menu:wallets:4", "intruder"),
    callback_query: { ...callback(22, "menu:wallets:4", "intruder").callback_query, from: { id: 123 } },
  })), /carteira_publica/);
  assert.equal(market.position().units, 0);
});

test("publica os comandos no chat privado e preenche os dois campos de perfil", async () => {
  const calls = new Map<string, { chat_id?: number; scope?: { type: string; chat_id: number }; commands?: Array<{ command: string }>; description?: string; short_description?: string }>();
  const api = createTelegramApi(token, async (url, options) => {
    const method = String(url).split("/").at(-1)!;
    calls.set(method, JSON.parse(String(options?.body)));
    return Response.json({ ok: true, result: true });
  });
  await api.configureMenu(chat.id);
  assert.deepEqual(calls.get("setMyCommands")?.scope, { type: "chat", chat_id: chat.id });
  assert.ok(calls.get("setMyCommands")?.commands?.some(({ command }) => command === "carteiras"));
  assert.equal(calls.get("setChatMenuButton")?.chat_id, chat.id);
  assert.match(calls.get("setMyDescription")?.description ?? "", /simular/);
  assert.match(calls.get("setMyShortDescription")?.short_description ?? "", /Hush Bot/);
});
