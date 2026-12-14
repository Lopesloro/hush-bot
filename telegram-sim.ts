import { parseArgs } from "node:util";
import { createInterface } from "node:readline";
import { parseAutomaticLimits, runAutomaticReplay } from "./simulation/paper-automatic.js";
import { replays, type ReplayName } from "./simulation/paper-replay.js";
import { createPaperMarket } from "./simulation/paper-market.js";
import { createTelegramSimulation, type TelegramReply } from "./simulation/telegram.js";

import { reportSummary } from "./simulation/distribution-report.js";

async function main() {
  const { values } = parseArgs({ options: {
    stdin: { type: "boolean" }, report: { type: "string" }, auto: { type: "string" }, replay: { type: "string" },
  } });
  if (values.stdin && values.auto !== undefined) throw new Error("Use --stdin ou --auto em uma execução.");
  const replay = values.replay ?? "principal";
  if (!Object.hasOwn(replays, replay)) throw new Error("Escolha o replay principal ou adverso.");
  const operatorId = 42;
  const market = createPaperMarket();
  const distribution = values.report ? reportSummary(values.report) : undefined;
  const handle = createTelegramSimulation(operatorId, market, {
    distribution,
    runAutomatic: (input) => {
      const result = runAutomaticReplay(input, replay as ReplayName);
      for (const decision of result.decisions) console.log(JSON.stringify({ replay, ...decision }));
      const { decisions: _, ...summary } = result;
      console.log(JSON.stringify({ tipo: "resumo", ...summary }));
      const net = result.net === null ? "em aberto" : `${result.net} lamports`;
      return `Replay ${replay}. Caixa: ${result.cash} lamports. Taxas: ${result.fees}. Resultado líquido: ${net}. Em aberto: ${result.open.length}. Referência sem operar: ${result.baseline} lamports.`;
    },
  });
  function show(replies: TelegramReply[]) {
    for (const reply of replies) console.log(JSON.stringify(reply));
    return replies;
  }

  if (values.stdin) {
    for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      let input: unknown;
      try {
        input = JSON.parse(line);
      } catch {
        console.error("Entrada inválida. Envie um objeto JSON por linha.");
        continue;
      }
      if (input && typeof input === "object" && "fixture" in input && input.fixture === "advance") {
        console.log(JSON.stringify({ phase: market.advance() }));
      } else {
        show(handle(input));
      }
    }
    return;
  }

  let updateId = 0;
  const from = { id: operatorId };
  const chat = { id: operatorId, type: "private" };
  const command = (text: string) => show(handle({ update_id: ++updateId, message: { from, chat, text } }));
  const click = (data: string) =>
    show(handle({ update_id: ++updateId, callback_query: { id: String(updateId), from, message: { chat }, data } }));
  function confirm(replies: TelegramReply[]) {
    const quote = replies.find((reply) => reply.method === "sendMessage");
    const data = quote?.params.reply_markup?.inline_keyboard[0][0].callback_data;
    if (!data) throw new Error("O cenário esperava um botão de confirmação.");
    click(data);
  }

  if (values.auto !== undefined) {
    parseAutomaticLimits(values.auto);
    command(`/automatico ${values.auto}`);
    return;
  }

  command("/distribuicao");
  command("/saldo");
  confirm(command("/comprar"));
  market.advance();
  click("sell:half");
  market.advance();
  command("/saldo");
  confirm(click("sell:half"));
  confirm(click("sell:all"));
  command("/saldo");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Falha ao executar cenário local.");
  process.exitCode = 1;
});
