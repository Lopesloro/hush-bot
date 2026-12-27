import { parseArgs } from "node:util";
import { PublicKey } from "@solana/web3.js";
import { CFG, LIVE } from "./config.js";
import { db, lockWalletOperations } from "./db.js";
import { requireMint, setMint } from "./pump.js";
import { configureMaster, getSetting, requireMasterAddress, setSetting } from "./wallet-store.js";
import {
  confirmSplit, previewSplit, type Split, associatedHoldings, balances, buyAll, chain, fundAll, fundPlan, fundingAddress, fundingBalance,
  operational, setWalletLimit, sellRest, sellPct, sweepToMaster,
} from "./engine.js";
import { sleep } from "./lib.js";

function need(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} vazio em .env.telegram`);
  return value;
}

const TOKEN = need("HUSH_TELEGRAM_TOKEN");
const OPERATOR = Number(need("HUSH_TELEGRAM_USER_ID"));
const CHAT = Number(need("HUSH_TELEGRAM_CHAT_ID"));
if (!Number.isSafeInteger(OPERATOR) || OPERATOR <= 0 || OPERATOR !== CHAT) {
  throw new Error("Use o ID do operador e seu chat privado.");
}
const API = `https://api.telegram.org/bot${TOKEN}`;

const { values: args } = parseArgs({ options: { live: { type: "boolean" }, limit: { type: "string" } } });
if (args.limit !== undefined && !/^[1-9]\d*$/.test(args.limit)) throw new Error("--limit exige um inteiro positivo");
setWalletLimit(args.limit === undefined ? undefined : Number(args.limit));
const MAX_BUY = CFG.buyMax * 4;
const MAX_FUND = 0.5;
const PENDING_MS = 120_000;
const ADDRESS = /[1-9A-HJ-NP-Za-km-z]{32,44}/g;
const PUBLIC_RPC = CFG.rpc.includes("api.mainnet-beta.solana.com");

let pending: { at: number; id: string; split?: Split } | null = null;
let job: { name: string; controller: AbortController } | null = null;

const log = (...a: unknown[]) => console.error(new Date().toISOString(), ...a);
const DEMO = process.env.HUSH_DEMO === "1"; // demo: Solana falsa (test/tg-demo.ts), Telegram de verdade
const mode = () => (DEMO ? "<b>DEMO falsa</b>" : LIVE ? "<b>REAL</b>" : "simulação");
const fmt = (n: number, d = 4) => n.toFixed(d);

// ---------- telegram ----------

async function call(method: string, body: unknown) {
  const r = await fetch(`${API}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(method === "getUpdates" ? 45_000 : 12_000),
    redirect: "error",
  });
  const json = (await r.json()) as any;
  if (!json.ok) throw new Error(`${method} ${json.error_code}: ${json.description}`);
  return json;
}

type Button = string | [text: string, data: string];
const keys = (rows: Button[][]) => ({
  inline_keyboard: rows.map((row) => row.map((b) =>
    typeof b === "string" ? { text: b, callback_data: b } : { text: b[0], callback_data: b[1] })),
});

export const MENU: Button[][] = [
  ["Token", "Comprar"],
  ["Dividir", "Saldo"],
  ["Abastecer"],
  ["Vender", "Sacar"],
  ["Status", "Master"],
  ["Parar"],
];

const PASTE = Symbol("paste");
const BIG = Symbol("big");      // teclado com um único botão VENDER TUDO ocupando a área do teclado
const NO_BIG = Symbol("nobig"); // tira o botão grande
export const SELL_ALL = "VENDER TUDO";

function markupFor(rows: Button[][] | typeof PASTE | typeof BIG | typeof NO_BIG | undefined) {
  if (rows === PASTE) return { reply_markup: { force_reply: true, input_field_placeholder: "Cole o CA do token aqui" } };
  if (rows === BIG) return { reply_markup: { keyboard: [[{ text: SELL_ALL }]], resize_keyboard: false, is_persistent: true } };
  if (rows === NO_BIG) return { reply_markup: { remove_keyboard: true } };
  return rows ? { reply_markup: keys(rows) } : {};
}

async function say(text: string, rows: Button[][] | typeof PASTE | typeof BIG | typeof NO_BIG | undefined = MENU) {
  const markup = markupFor(rows);
  try {
    return await call("sendMessage", {
      chat_id: CHAT, text, parse_mode: "HTML", disable_web_page_preview: true, ...markup,
    });
  } catch (e: any) {
    log("sendMessage HTML falhou, reenviando sem formatação:", e.message);
    return call("sendMessage", { chat_id: CHAT, text: text.replace(/<[^>]+>/g, ""), ...markup });
  }
}

const tick = async (m: string) => { await say(m, undefined).catch((e) => log("tick:", e.message)); };

// ---------- utilidades ----------

function currentMint() {
  try {
    return requireMint().toBase58();
  } catch {
    return null;
  }
}

function findAddress(text: string) {
  for (const candidate of text.match(ADDRESS) ?? []) {
    try {
      return new PublicKey(candidate);
    } catch {}
  }
  return null;
}

function parseNum(raw: string | undefined) {
  const n = Number((raw ?? "").replace(",", ".").replace("%", ""));
  return Number.isFinite(n) && n > 0 ? n : NaN;
}

function ask(text: string, split?: Split) {
  pending = { id: crypto.randomUUID(), at: Date.now(), split };
  return say(text, [[["Confirmar", `confirm:${pending.id}`], ["Cancelar", `cancel:${pending.id}`]]]);
}

function takePending() {
  const p = pending;
  pending = null;
  if (!p || Date.now() - p.at > PENDING_MS) return null;
  return p;
}

const failures = (n: number, last: string) => (n ? `\n${n} falhas · último erro: ${last.slice(0, 160)}` : "");
const stoppedNote = (s: boolean) => (s ? "\n<b>interrompido pelo Parar</b>" : "");

// Operações que assinam rodam em segundo plano: o bot continua ouvindo e o Parar funciona.
function runJob(name: string, fn: (signal: AbortSignal) => Promise<string>) {
  if (job) return say(`Ocupado com <b>${job.name}</b>. Toque Parar ou espere terminar.`);
  let unlock: () => unknown;
  try {
    unlock = lockWalletOperations();
  } catch (e: any) {
    return say(`Bloqueado: ${e.message}`);
  }
  const controller = new AbortController();
  pending = null;
  job = { name, controller };
  const done = (async () => {
    try {
      await say(`${name}… (${mode()})`, [["Parar"]]);
      await say(await fn(controller.signal));
    } catch (e: any) {
      log(`job ${name}:`, e?.stack ?? e);
      await say(`${name} falhou: ${String(e?.message ?? e).slice(0, 300)}`).catch(() => {});
    } finally {
      try {
        await balances();
      } catch {
        await say("O saldo do SQLite não pôde ser atualizado. Use Saldo para consultar novamente.").catch(() => {});
      } finally {
        unlock();
        job = null;
      }
    }
  })();
  return done;
}

export const jobIdle = async () => { while (job) await sleep(20); };

// ---------- token ----------

async function showToken() {
  const mint = currentMint();
  return say(
    `<b>Token</b>\n${mint ? `<code>${mint}</code>` : "nenhum definido"}\n\n` +
    "⬇️ Cole o endereço do token (CA) ou o link da pump.fun na caixa abaixo e envie.",
    PASTE,
  );
}

async function useMint(mint: PublicKey) {
  const status = await chain.curveStatus(mint);
  if (status === "missing") return say(`Esse endereço não tem curva na pump.fun:\n<code>${mint.toBase58()}</code>`);
  if (status === "migrated") return say(`Esse token já migrou da curva da pump.fun e o bot não opera fora dela:\n<code>${mint.toBase58()}</code>`);
  if (status === "unsupported") return say("Token incompatível. A curva deve ser da pump.fun e cotada em SOL. O bot aceita SPL clássico e Token-2022 sem extensões ou apenas com metadados.");
  if (job) return say(`Não dá para trocar o token durante <b>${job.name}</b>.`);
  setMint(mint);
  setSetting("mint", mint.toBase58());
  return say(`Token definido:\n<code>${mint.toBase58()}</code>`, [["Comprar", "Menu"]]);
}

// ---------- abastecer ----------

async function askSplit() {
  if (job) return say("Há uma operação em andamento.");
  pending = null;
  const s = await previewSplit();
  const sol = (value: number) => (value / 1e9).toFixed(9);
  return ask(`${mode()} · ${s.plan ? "Retomar divisão" : "Dividir"} em SOL\n` +
    `Master: ${sol(s.balance)}\n${s.deficit / s.perWallet} créditos de ${sol(s.perWallet)}\n` +
    `Total a distribuir: ${sol(s.deficit)} · taxas: ${sol(s.fee)}\n` +
    `Resta na master: ${sol(s.remaining)}\n` +
    `Custos estimados e reserva por carteira: ${sol(s.costBuffer)} (incluídos no crédito).\n` +
    "Confirmar distribui os fundos. Não compra tokens.", s);
}

function doSplit(s: Split) {
  return runJob("Dividir", async signal => {
    const r = await confirmSplit(s, signal);
    if (!LIVE) return "Simulação. Nenhum envio.";
    return `Distribuído ${r.sentSol.toFixed(9)} SOL em ${r.funded} carteiras.` +
      (r.stopped ? " Interrompido. Consulte /dividir para retomar." : "");
  });
}

async function askFund(sol: number) {
  if (!(sol > 0 && sol <= MAX_FUND)) return say(`Valor por carteira inválido (até ${MAX_FUND} SOL).`);
  return runJob("Abastecer", async (signal) => {
    // A distribuição nova credita o valor integral a cada carteira. Na retomada
    // só o plano persistido sabe quais lotes faltam.
    if (PUBLIC_RPC && !getSetting("active_master_distribution")) {
      const minimum = Math.round(sol * 1e9) * operational().length / 1e9 + CFG.reserveTotal;
      if (await fundingBalance() < minimum) {
        return `Saldo insuficiente. Valor com reserva: ${fmt(minimum)} SOL mais taxas. Nenhum envio.`;
      }
    }
    const q = await fundPlan(sol);
    if (!q.enough) return `Falta SOL na master. Mande mais <b>${fmt(q.deficit + q.fee + q.reserve - q.balance)} SOL</b> para <code>${fundingAddress().toBase58()}</code>.`;
    if (signal.aborted) return "Abastecimento interrompido. 0 carteiras financiadas.";
    const r = await fundAll(sol, signal);
    if (!LIVE) return `Simulação: distribuir ${fmt(r.deficit)} SOL.`;
    return `Abastecido ${fmt(r.sentSol)} SOL em ${r.signatures.length} ${r.signatures.length === 1 ? "transação" : "transações"}. ${r.funded} carteiras financiadas.` + stoppedNote(r.stopped);
  });
}

// ---------- comprar ----------

function timingNote(t: { sent: number; maxMs: number; late: number }) {
  return t.sent < 2 ? "" : `\nIntervalo máximo entre envios aceitos: ${t.maxMs} ms. Acima de 2 s: ${t.late}/${t.sent - 1}.`;
}

function doBuy(sol?: number) {
  if (sol !== undefined && !(sol > 0 && sol <= MAX_BUY)) return say("Valor por carteira inválido.");
  if (!currentMint()) return showToken();
  return runJob("Comprar", async (signal) => {
    const r = await buyAll(sol, tick, signal);
    if (r.bought) await showSellAll();
    return `${LIVE ? "Comprado" : "Simulação:"} ${fmt(r.sol)} SOL em ${r.bought} carteiras` +
      (r.skipped ? ` · ${r.skipped} puladas por saldo ou teto` : "") + failures(r.failed, r.lastError) + stoppedNote(r.stopped) +
      (r.paused ? `\nFila interrompida. ${r.unprocessed} carteiras não processadas. Confira /status e assinaturas antes de repetir.` : "") + timingNote(r.timing);
  });
}

const pendingList = (addresses: string[]) => addresses.length ? "\nPendentes:\n" + addresses.join("\n") : "";

// ---------- vender ----------

async function showSellAll() {
  await say(`Token comprado. Toque <b>${SELL_ALL}</b> para vender 100% de todas as carteiras na hora, sem confirmação.`, BIG)
    .catch((e) => log("botão grande:", e.message));
}

// Botão grande: vende 100% sem confirmar. Se houver compra/venda rodando, para ela e vende em seguida.
async function sellAllNow() {
  pending = null;
  if (!currentMint()) return showToken();
  if (job?.name === "Vender tudo") return say("Já está vendendo tudo. Espere terminar.", undefined);
  if (job) {
    job.controller.abort();
    await say(`Parando <b>${job.name}</b> para vender tudo…`, undefined);
    await jobIdle();
  }
  // Sem return: o loop do Telegram não espera a venda, então o Parar continua funcionando.
  void runJob("Vender tudo", async (signal) => {
    const r = await sellRest(tick, signal);
    const timing = timingNote(r.timing);
    const left = r.left;
    if (!LIVE) return `Simulação: venda em ${r.sold} carteiras. Nenhum envio.`;
    if (left === null) {
      return `Vendas concluídas em ${r.sold} carteiras. Saldo final indisponível. Consulte Status.` +
        failures(r.failed, r.lastError) + pendingList(r.pending) + stoppedNote(r.stopped) + timing;
    }
    const complete = !left && !r.pending.length && !r.stopped;
    if (complete && !r.sold) {
      await say("Nenhuma carteira tem o token. Nada para vender.", NO_BIG);
      return "Saldo de token conferido.";
    }
    if (complete) await say("Tudo vendido.", NO_BIG).catch(() => {});
    return `${LIVE ? "Vendido" : "Simulação: vendido"} 100% em ${r.sold} carteiras em ${r.seconds.toFixed(1)} s.` +
      failures(r.failed, r.lastError) + pendingList(r.pending) + stoppedNote(r.stopped) +
      (complete ? "\nAgora use Sacar." : `\n${left} carteiras ainda com token. Consulte Status antes de repetir.`) + timing;
  });
}

async function askSell(pct: number) {
  if (!(pct > 0 && pct <= 100)) return say("Percentual inválido (1 a 100).");
  if (!currentMint()) return showToken();
  return runJob("Vender", async (signal) => {
    const r = pct === 100 ? await sellRest(tick, signal) : await sellPct(pct / 100, tick, signal);
    return `${LIVE ? "Vendido" : "Simulação: vendido"} ${pct}% em ${r.sold} carteiras. ${r.skipped} puladas.` +
      failures(r.failed, r.lastError) + pendingList(r.pending) + stoppedNote(r.stopped) + timingNote(r.timing);
  });
}

// ---------- sacar ----------

function askSweep() {
  return ask(`${mode()} · Sacar SOL de até ${operational().length} carteiras para <code>${requireMasterAddress().toBase58()}</code>. Carteiras com tokens ficam pendentes.`);
}

const doSweep = () => runJob("Sacar", async (signal) => {
  const r = await sweepToMaster(tick, signal);
  const after = (await balances()).total;
  return `${LIVE ? "Recolhido" : "Simulação:"} ${fmt(r.sol)} SOL em ${r.moved} envios\nrestam ${fmt(after)} nas carteiras` +
    pendingList(r.pending) + failures(r.failed, r.lastError) + stoppedNote(r.stopped);
});

// ---------- leitura ----------

async function showBalance() {
  const b = await balances();
  const list = b.rows.filter((r) => r.sol > 0.0005).slice(0, 30)
    .map((r) => `<code>${r.pubkey.slice(0, 6)}…</code> ${fmt(r.sol)}`).join("\n");
  return say(
    `principal <b>${fmt(await fundingBalance())} SOL</b>\ncarteiras <b>${fmt(b.total)} SOL</b> em ${b.rows.length}\n\n${list || "todas vazias"}`,
  );
}

async function showStatus() {
  const mint = currentMint();
  const curve = mint ? await chain.curveStatus(new PublicKey(mint)) : null;
  const h = mint ? await associatedHoldings() : null;
  const b = await balances();
  return say(
    `modo ${mode()}${job ? ` · rodando <b>${job.name}</b>` : ""}\n` +
    `token <code>${mint ?? "—"}</code>${curve ? ` (${curve === "active" ? "na curva" : curve})` : ""}\n` +
    (h ? `token em ${h.wallets} carteiras (contas associadas)\n` : "") +
    `principal ${fmt(await fundingBalance())} SOL\ncarteiras ${fmt(b.total)} SOL em ${b.rows.length}\n` +
    `master <code>${requireMasterAddress().toBase58()}</code>` +
    (PUBLIC_RPC ? "\n⚠️ RPC pública: coloque RPC= no .env.telegram" : ""),
  ).then(async (r) => { if (h?.wallets) await showSellAll(); return r; });
}

// ---------- roteamento ----------

export async function handle(text: string) {
  const clean = text.trim();
  const lower = clean.toLowerCase();
  const [cmd, ...rest] = lower.split(/\s+/);
  const arg = clean.split(/\s+/).slice(1).join(" ");

  if (lower.startsWith("buy:")) return doBuy(parseNum(lower.slice(4)));
  if (lower.startsWith("fund:")) return askFund(parseNum(lower.slice(5)));
  if (lower.startsWith("sell:")) return askSell(parseNum(lower.slice(5)));
  if (lower.startsWith("sweep:")) return askSweep();
  if (lower === "vender resto") return askSell(100);
  if (lower === "vender tudo" || lower === "sellall") return sellAllNow();

  if (lower.startsWith("confirm:") || lower.startsWith("cancel:")) {
    const [action, id] = lower.split(":");
    if (!pending || pending.id !== id) return say("Confirmação vencida.");
    if (action === "confirm" && pending.split) {
      const split = takePending()?.split;
      return split ? doSplit(split) : say("Divisão expirada. Use /dividir novamente.");
    }
    return handle(action === "confirm" ? "confirmar" : "cancelar");
  }
  switch (cmd) {
    case "/start": case "/menu": case "menu":
      return say(`HUSH · ${mode()}\ntoken <code>${currentMint() ?? "—"}</code>`);
    case "token": case "/token": case "/mint":
      if (arg) {
        const mint = findAddress(arg);
        return mint ? useMint(mint) : say("Endereço inválido.");
      }
      return showToken();
    case "comprar": case "/comprar":
      return rest.length ? doBuy(parseNum(rest[0])) : doBuy();
    case "vender": case "/vender":
      return rest.length ? askSell(parseNum(rest[0])) : sellAllNow();
    case "dividir": case "/dividir": return askSplit();
    case "abastecer": case "/abastecer":
      return rest.length ? askFund(parseNum(rest[0])) : askFund(CFG.fundPerWallet);
    case "sacar": case "/sacar":
      return askSweep();
    case "saldo": case "/saldo":
      return showBalance();
    case "status": case "/status":
      return showStatus();
    case "carteiras":
      return say(operational().map((p) => `<code>${p}</code>`).join("\n").slice(0, 3800) || "nenhuma carteira");
    case "master":
      if (!arg) return say(`Master (destino do Sacar):\n<code>${requireMasterAddress().toBase58()}</code>`);
      configureMaster(arg);
      return say(`Master: <code>${arg}</code>`);
    case "parar": case "/parar":
      pending = null;
      if (!job) return say("Nada rodando.");
      job?.controller.abort();
      return say(`Parando <b>${job.name}</b> depois da carteira atual…`, undefined);
    case "confirmar": {
      if (pending?.split && LIVE && !DEMO) return say("Use o botão Confirmar da prévia de divisão.");
      const p = takePending();
      if (!p) return say("Nada pendente ou a confirmação expirou (2 min). Comece de novo.");
      return p.split ? doSplit(p.split) : doSweep();
    }
    case "cancelar":
      pending = null;
      return say("Cancelado.");
  }

  const mint = findAddress(clean);
  if (mint) return useMint(mint);
  return say("Não entendi. Use os botões ou cole o endereço do token.");
}

// Reserva o clique antes do primeiro efeito financeiro. Uma reentrega não vira uma ordem nova.
const recordUpdate = db.prepare("INSERT OR IGNORE INTO settings(key, value) VALUES (?, '1')");
const botId = /^(\d+):/.exec(TOKEN)?.[1] ?? "local";
function claimFinancialUpdate(u: any, text: string) {
  if (!LIVE || !/^\/?(?:dividir|abastecer|comprar|vender|sellall|confirmar|confirm|buy|sell|fund)(?:$|[\s:])/i.test(text)) return true;
  // O Telegram data a mensagem original do botão, não o instante do clique.
  const date = (u.message ?? u.callback_query?.message)?.date;
  if (date !== undefined && (!Number.isSafeInteger(date) || Math.abs(Date.now() - date * 1000) > PENDING_MS)) {
    throw new Error("Ordem ou botão vencido. Abra /menu e envie novamente.");
  }
  const event = u.callback_query?.id ? `callback:${u.callback_query.id}`
    : u.message?.message_id ? `message:${u.message.message_id}`
    : Number.isSafeInteger(u.update_id) ? `update:${u.update_id}` : null;
  if (!event) return false;
  return recordUpdate.run(`telegram_order:${botId}:${CHAT}:${event}`).changes === 1;
}

export async function processUpdate(u: any) {
  const from = u.message?.from?.id ?? u.callback_query?.from?.id;
  const chat = u.message?.chat?.id ?? u.callback_query?.message?.chat?.id;
  const origin = u.message ?? u.callback_query?.message;
  if (from !== OPERATOR || chat !== CHAT || (origin?.chat?.type && origin.chat.type !== "private")) return;
  if (u.callback_query) {
    await call("answerCallbackQuery", { callback_query_id: u.callback_query.id }).catch(() => {});
  }
  const text = (u.message?.text ?? u.callback_query?.data ?? "").trim();
  if (!text) return;
  log("recebido:", u.callback_query ? "botão" : "mensagem");
  try {
    // Jobs não são esperados aqui: o loop segue lendo mensagens durante compra/venda/saque.
    if (!claimFinancialUpdate(u, text)) return;
    const before = job;
    const result = handle(text);
    if (job && job !== before) return; // esta mensagem iniciou um job: não esperar
    await result;
  } catch (e: any) {
    log("handle:", e?.name ?? "erro");
    await say(`Falhou: ${String(e?.message ?? e).slice(0, 300)}`).catch((x) => log("say:", x.message));
  }
}

async function loop() {
  let offset = 0;
  for (;;) {
    let updates: any[] = [];
    try {
      const r = await call("getUpdates", { offset, timeout: 30, allowed_updates: ["message", "callback_query"] });
      updates = r.result ?? [];
      log("poll OK", updates.length);
    } catch (e: any) {
      log("getUpdates:", e.message);
      await sleep(e.message?.includes("409") ? 10_000 : 3_000);
      continue;
    }
    for (const u of updates) {
      offset = u.update_id + 1;
      await processUpdate(u);
    }
  }
}

export function boot() {
  const saved = getSetting("mint");
  if (saved) setMint(new PublicKey(saved));
  requireMasterAddress();
}

export async function start() {
  boot();
  log(`tg pronto · ${DEMO ? "DEMO" : LIVE ? "REAL" : "simulação"} · rpc ${PUBLIC_RPC ? "pública" : "personalizada"}`);
  await say(`HUSH online · ${mode()}${LIVE && !DEMO ? "\nComprar, Vender e Abastecer executam ordens reais ao toque. Botões de ordem valem 2 min. Use /menu para renovar." : ""}\ntoken <code>${currentMint() ?? "—"}</code>`).catch((e) => log("aviso inicial:", e.message));
  if (currentMint()) await associatedHoldings().then(async (h) => { if (h.wallets) await showSellAll(); }).catch((e) => log("holdings inicial:", e.message));
  await loop();
}

if (process.argv[1]?.endsWith("tg.ts")) await start();
