import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { parseAutomaticLimits, runAutomaticReplay } from "../simulation/paper-automatic.js";
import { createPaperMarket } from "../simulation/paper-market.js";
import { createTelegramSimulation } from "../simulation/telegram.js";

const settings = "ALFA,BETA,GAMA 100000 6000 600 80";

test("replay compartilha uma carteira, executa os ticks e reconcilia dois ativos, taxas e impacto", () => {
  const result = runAutomaticReplay(settings, "principal");
  const movement = result.decisions.filter(({ units }) => units);
  assert.deepEqual(movement.map(({ tick, asset, action, cash }) => [tick, asset, action, cash]), [
    [1, "ALFA", "entrada", 94_864], [1, "BETA", "entrada", 89_728],
    [2, "BETA", "saída", 93_760], [3, "ALFA", "saída", 99_280],
  ]);
  assert.deepEqual(movement.map(({ debit, grossRevenue, netRevenue, fee, impact, netResult }) =>
    [debit, grossRevenue, netRevenue, fee, impact, netResult]), [
    [5_136, 0, 0, 100, 92, null], [5_136, 0, 0, 100, 92, null],
    [0, 4_132, 4_032, 100, 92, -1_104], [0, 5_620, 5_520, 100, 92, 384],
  ]);
  assert.ok(result.decisions.filter(({ asset }) => asset === "GAMA")
    .every(({ action, reason }) => action === "abstenção" && reason.includes("liquidez")));
  assert.ok(result.decisions.some(({ asset, tick, reason }) => asset === "ALFA" && tick === 2 && reason.includes("migração")));
  assert.deepEqual({ cash: result.cash, fees: result.fees, net: result.net, baseline: result.baseline, open: result.open },
    { cash: 99_280, fees: 400, net: -720, baseline: 100_000, open: [] });
  assert.deepEqual(runAutomaticReplay(settings, "principal"), result);
});

test("a mesma hipótese roda no cenário adverso e filtra cotação vencida e falta de liquidez", () => {
  const result = runAutomaticReplay(settings, "adverso");
  assert.deepEqual(result.decisions.filter(({ units }) => units).map(({ asset, action, reason, netResult }) => [asset, action, reason, netResult]), [
    ["ALFA", "entrada", "alta de 5% com liquidez e ida e volta dentro dos limites", null],
    ["ALFA", "saída", "stop de perda", -770],
  ]);
  assert.ok(result.decisions.some(({ asset, reason }) => asset === "BETA" && reason === "cotação vencida"));
  assert.equal(result.cash, 99_230);
  assert.equal(result.net, -770);
  assert.equal(result.fees, 200);
});

test("respeita piso de saída e orçamento, sem contabilizar posição aberta como resultado fechado", () => {
  const blocked = runAutomaticReplay("BETA 100000 6000 600 100", "principal");
  assert.equal(blocked.net, null);
  assert.equal(blocked.realizedNet, 0);
  assert.equal(blocked.open.length, 1);
  assert.equal(blocked.cash + blocked.open[0].cost, blocked.baseline);
  const abstained = runAutomaticReplay("ALFA 1000 100 50 80", "principal");
  assert.equal(abstained.net, 0);
  assert.equal(abstained.cash, 1_000);
  assert.ok(abstained.decisions.every(({ action }) => action === "abstenção"));
  for (const invalid of ["mint-real 50 20 5 1", "ALFA,ALFA 50 20 5 1", "ALFA 10 20 5 1", "ALFA 10 5 6 1", "ALFA 10 5 2 1.5"]) {
    assert.throws(() => parseAutomaticLimits(invalid));
  }
});

test("comando automático aceita só o operador autorizado e existe apenas no handler local habilitado", () => {
  const market = createPaperMarket();
  const update = (id: number) => ({
    message: { from: { id }, chat: { id: 42, type: "private" }, text: `/automatico ${settings}` },
  });
  const standard = createTelegramSimulation(42, market);
  const requests: string[] = [];
  const local = createTelegramSimulation(42, market, {
    runAutomatic: (input) => { requests.push(input); return "replay concluído"; },
  });
  assert.doesNotMatch(JSON.stringify(standard(update(42))), /replay concluído|Configuração automática/);
  assert.deepEqual(local(update(99)), []);
  const [reply] = local(update(42));
  assert.equal(reply.method, "sendMessage");
  assert.equal(reply.params.chat_id, 42);
  assert.equal(reply.params.text, "replay concluído");
  assert.deepEqual(requests, [settings]);
});

test("CLI executa toda a demo automática com uma configuração e sem callbacks de confirmação", () => {
  const result = spawnSync(process.execPath, ["--import", "tsx", "telegram-sim.ts", "--auto", settings], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines.filter(({ action }) => action === "entrada").length, 2);
  assert.equal(lines.filter(({ action }) => action === "saída").length, 2);
  assert.equal(lines.find(({ tipo }) => tipo === "resumo").net, -720);
  assert.equal(lines.filter(({ method }) => method === "sendMessage").length, 1);
  assert.equal(lines.some(({ method }) => method === "answerCallbackQuery"), false);
});
