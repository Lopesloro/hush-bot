import { createPaperMarket, type PaperAction } from "./paper-market.js";

type Chat = { id: number; type: string };
type Sender = { id: number };
type Update = {
  update_id?: number;
  message?: { from?: Sender; chat?: Chat; text?: string };
  callback_query?: { id?: string; from?: Sender; data?: string; message?: { chat?: Chat } };
};
type Button = { text: string; callback_data: string };
export type TelegramReply =
  | { method: "sendMessage"; params: { chat_id: number; text: string; reply_markup?: { inline_keyboard: Button[][] } } }
  | { method: "answerCallbackQuery"; params: { callback_query_id: string; text?: string } };

export type DistributionSummary = { total: number; confirmed: number; expectedLamports: number; receivedLamports: number };

const sellButtons = [
  { text: "Vender 50%", callback_data: "sell:half" },
  { text: "Vender tudo", callback_data: "sell:all" },
];
const TTL_MS = 30_000;
const PAGE_SIZE = 8;
const back = [{ text: "Voltar ao menu", callback_data: "menu:home" }];
const mainMenu = [
  [{ text: "Carteiras", callback_data: "menu:wallets" }, { text: "Operar", callback_data: "menu:trade" }],
  [{ text: "Posições", callback_data: "menu:positions" }, { text: "Mercado", callback_data: "menu:market" }],
  [{ text: "Histórico", callback_data: "menu:history" }, { text: "Distribuição", callback_data: "menu:distribution" }],
  [{ text: "Ajuda", callback_data: "menu:help" }],
];

export const botCommands = [
  { command: "menu", description: "Abrir menu do Hush Bot" },
  { command: "carteiras", description: "Ver master, abastecimento e operacionais" },
  { command: "saldo", description: "Consultar o saldo simulado" },
  { command: "comprar", description: "Cotar uma compra simulada" },
  { command: "posicoes", description: "Ver posições e opções de venda" },
  { command: "mercado", description: "Ver a fase do mercado simulado" },
  { command: "historico", description: "Ver operações confirmadas nesta sessão" },
  { command: "distribuicao", description: "Ver o relatório de distribuição" },
  { command: "ajuda", description: "Ver como usar o bot" },
];

const commandRoutes = new Map([
  ["/start", "home"], ["/menu", "home"], ["/carteiras", "wallets"], ["/saldo", "positions"],
  ["/comprar", "buy"], ["/posicoes", "positions"], ["/mercado", "market"], ["/avancar", "advance"],
  ["/historico", "history"], ["/distribuicao", "distribution"], ["/ajuda", "help"],
]);

type WalletDirectory = {
  master?: string;
  funding?: string;
  operational: string[];
};

export function createTelegramSimulation(
  operatorId: number,
  market: ReturnType<typeof createPaperMarket>,
  options: {
    chatId?: number; sessionId?: string; now?: () => number; distribution?: DistributionSummary;
    wallets?: () => WalletDirectory;
    runAutomatic?: (settings: string) => string;
  } = {},
) {
  const now = options.now ?? Date.now;
  const chatId = options.chatId ?? operatorId;
  type Quote = Exclude<ReturnType<typeof market.quote>, { error: string }>;
  let pending: { callback: string; quote: Quote; expiresAt: number } | undefined;
  let sequence = 0;
  const seenCallbacks = new Set<string>();
  const history: Quote[] = [];

  function message(text: string, keyboard: Button[][] = [back]): TelegramReply {
    return { method: "sendMessage", params: { chat_id: chatId, text, reply_markup: { inline_keyboard: keyboard } } };
  }

  function quoteAction(action: PaperAction) {
    const quote = market.quote(action);
    if (quote.error !== undefined) return message(quote.error);
    const id = ++sequence;
    const callback = options.sessionId ? `confirm:${options.sessionId}:${id}` : `confirm:${id}`;
    pending = { callback, quote, expiresAt: now() + TTL_MS };
    const caption = action === "buy" ? `Compra de ${quote.units} unidades. Débito total: ${-quote.net}`
      : `Venda de ${-quote.units} unidades. Crédito líquido: ${quote.net}`;
    return message(`Simulação. ${caption} lamports. Taxa: ${quote.fee} lamports. Confirme em até 30 s.`,
      [[{ text: "Confirmar simulação", callback_data: callback }], back]);
  }

  function walletsPage(route: string) {
    const wallets = options.wallets?.();
    if (!wallets) return message("Carteiras indisponíveis nesta execução.");
    if (route === "wallets") {
      return message([
        "Carteiras Solana · endereços públicos",
        `Master Phantom: ${wallets.master ?? "não cadastrada"}`,
        `Abastecimento: ${wallets.funding ?? "não cadastrada"}`,
        `Operacionais: ${wallets.operational.length} no SQLite`,
      ].join("\n\n"), [
        ...(wallets.operational.length ? [[{ text: "Listar operacionais", callback_data: "menu:wallets:0" }]] : []),
        [{ text: "Ver distribuição simulada", callback_data: "menu:distribution" }],
        back,
      ]);
    }

    const pages = Math.ceil(wallets.operational.length / PAGE_SIZE);
    const page = Number(route.slice("wallets:".length));
    if (!Number.isInteger(page) || page < 0 || page >= pages) return walletsPage("wallets");
    const start = page * PAGE_SIZE;
    const entries = wallets.operational.slice(start, start + PAGE_SIZE).map((address, index) =>
      `${start + index + 1}. ${address}`);
    const navigation: Button[] = [];
    if (page > 0) navigation.push({ text: "Anterior", callback_data: `menu:wallets:${page - 1}` });
    if (page + 1 < pages) navigation.push({ text: "Próxima", callback_data: `menu:wallets:${page + 1}` });
    return message([`Carteiras operacionais · ${page + 1}/${pages}`, "", ...entries].join("\n"), [
      ...(navigation.length ? [navigation] : []),
      [{ text: "Voltar a Carteiras", callback_data: "menu:wallets" }], back,
    ]);
  }

  function screen(route: string): TelegramReply {
    if (route === "wallets" || route.startsWith("wallets:")) return walletsPage(route);
    switch (route) {
      case "home":
        return message("Hush Bot · Modo simulação\nEscolha o que quer fazer.", mainMenu);
      case "trade":
        return message("Operar · Modo simulação\nConfira a cotação antes de confirmar uma operação.", [
          [{ text: "Cotar compra", callback_data: "menu:buy" }],
          [{ text: "Ver posição e vender", callback_data: "menu:positions" }],
          back,
        ]);
      case "buy":
        return quoteAction("buy");
      case "positions": {
        const { phase, lamports, units, fees } = market.position();
        const detail = units > 0 ? `Posição: ${units} unidades.` : "Nenhuma posição aberta. Comece em Cotar compra.";
        return message(`Simulação · ${phase}. Saldo: ${lamports} lamports. ${detail} Taxas: ${fees} lamports.`, [
          units > 0 ? sellButtons : [{ text: "Cotar compra", callback_data: "menu:buy" }],
          [{ text: "Ver mercado", callback_data: "menu:market" }], back,
        ]);
      }
      case "advance":
        market.advance();
        return marketScreen();
      case "market":
        return marketScreen();
      case "history": {
        if (!history.length) return message("Histórico simulado\nNenhuma operação confirmada nesta sessão.", [
          [{ text: "Operar", callback_data: "menu:trade" }], back,
        ]);
        return message(["Histórico desta sessão · simulação", ...history.slice(-12).reverse().map(({ action, units, net, fee }) =>
          `${action === "buy" ? "Compra" : "Venda"} · ${Math.abs(units)} unidades · ${net > 0 ? "+" : ""}${net} lamports líquidos · taxa ${fee}`)].join("\n"));
      }
      case "distribution": {
        const summary = options.distribution;
        return message(summary
          ? `Simulação confirmada: ${summary.confirmed}/${summary.total} destinos. Crédito esperado: ${summary.expectedLamports} lamports. Recebido: ${summary.receivedLamports} lamports.`
          : "Relatório de distribuição indisponível nesta execução.");
      }
      case "help":
        return message("Ajuda · Hush Bot\nCarteiras mostra endereços públicos cadastrados no SQLite. Operar, Posições e Mercado usam valores simulados. O Histórico registra confirmações da sessão atual. Use /menu para voltar.");
      default:
        return message("Opção indisponível. Abra o menu para escolher outra.");
    }
  }

  function marketScreen() {
    const { phase } = market.position();
    const detail = phase === "curva" ? "A cotação de compra está disponível se houver saldo e nenhuma posição."
      : phase === "migração" ? "O cenário aguarda a abertura da pool; a venda fica indisponível."
      : "Com posição aberta, veja a cotação de saída em Posições.";
    return message(`Cenário simulado · ${phase}.\n${detail}`, [
      ...(phase !== "PumpSwap" ? [[{ text: "Avançar cenário", callback_data: "menu:advance" }]] : []),
      [{ text: "Ver posições", callback_data: "menu:positions" }], back,
    ]);
  }

  function authorized(sender: Sender | undefined, chat: Chat | undefined): boolean {
    return sender?.id === operatorId && chat?.id === chatId && chat.type === "private";
  }

  return function handleUpdate(input: unknown): TelegramReply[] {
    if (!input || typeof input !== "object") return [];
    const update = input as Update;
    const query = update.callback_query;
    if (query && typeof query.id === "string" && query.id) {
      const callback_query_id = query.id;
      function answer(text?: string): TelegramReply {
        return { method: "answerCallbackQuery", params: { callback_query_id, ...(text && { text }) } };
      }
      if (!authorized(query.from, query.message?.chat)) return [answer("Acesso negado.")];
      if (seenCallbacks.has(query.id)) return [answer("Clique já processado.")];
      seenCallbacks.add(query.id);
      if (query.data === "sell:half") return [answer(), quoteAction("half")];
      if (query.data === "sell:all") return [answer(), quoteAction("all")];
      if (query.data?.startsWith("menu:")) return [answer(), screen(query.data.slice(5))];

      if (!pending || query.data !== pending.callback) return [answer("Cotação inválida ou já processada.")];
      const { quote, expiresAt } = pending;
      pending = undefined;
      if (now() >= expiresAt || !market.apply(quote)) {
        return [answer("Cotação vencida ou cenário alterado. Solicite outra.")];
      }
      history.push(quote);
      const { lamports, units } = market.position();
      return [answer("Simulação confirmada."), message(
        `Saldo simulado: ${lamports} lamports. Posição: ${units} unidades.`,
        [[{ text: "Ver posições", callback_data: "menu:positions" }], back])];
    }

    const incoming = update.message;
    if (!authorized(incoming?.from, incoming?.chat) || typeof incoming?.text !== "string") return [];
    const [rawCommand] = incoming.text.trim().split(/\s+/, 1);
    const command = rawCommand.split("@", 1)[0];
    if (command === "/automatico" && options.runAutomatic) {
      try {
        return [message(options.runAutomatic(incoming.text.trim().slice(rawCommand.length).trim()))];
      } catch (error) {
        return [message(error instanceof Error ? error.message : "O replay automático falhou.")];
      }
    }
    const route = commandRoutes.get(command);
    return route ? [screen(route)] : command.startsWith("/") ? [screen("home")] : [];
  };
}
