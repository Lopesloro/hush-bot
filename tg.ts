import { PublicKey } from "@solana/web3.js";
import { CFG, LIVE } from "./config.js";
import { lockWalletOperations } from "./db.js";
import { requireMint, setMint } from "./pump.js";
import { configureMaster, getSetting, requireMasterAddress, setSetting } from "./wallet-store.js";
import {
  balances, buyAll, buyPlan, chain, fundAll, fundPlan, fundingAddress, fundingBalance, holdings,
  operational, requestStop, sellPct, sweepToMaster,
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
const API = `https://api.telegram.org/bot${TOKEN}`;

const BUY_SIZES = [0.01, 0.02, 0.05];
const FUND_SIZES = [0.02, 0.035, 0.05];
const SELL_PCTS = [25, 50, 100];
const MAX_BUY = CFG.buyMax * 4;
const MAX_FUND = 0.5;
const PENDING_MS = 120_000;
const ADDRESS = /[1-9A-HJ-NP-Za-km-z]{32,44}/g;
const PUBLIC_RPC = CFG.rpc.includes("api.mainnet-beta.solana.com");

type Pending =
  | { kind: "sweep"; all: boolean }
  | { kind: "buy"; sol: number }
  | { kind: "fund"; sol: number }
  | { kind: "sell"; pct: number };
let pending: (Pending & { at: number }) | null = null;
let job: { name: string; started: number } | null = null;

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
  ["Abastecer", "Saldo"],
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

function ask(p: Pending, text: string) {
  pending = { ...p, at: Date.now() };
  return say(text, [["Confirmar", "Cancelar"]]);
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
function runJob(name: string, fn: () => Promise<string>) {
  if (job) return say(`Ocupado com <b>${job.name}</b>. Toque Parar ou espere terminar.`);
  let unlock: () => unknown;
  try {
    unlock = lockWalletOperations();
  } catch (e: any) {
    return say(`Bloqueado: ${e.message}`);
  }
  job = { name, started: Date.now() };
  const done = (async () => {
    try {
      await say(`${name}… (${mode()})`, [["Parar"]]);
      await say(await fn());
    } catch (e: any) {
      log(`job ${name}:`, e?.stack ?? e);
      await say(`${name} falhou: ${String(e?.message ?? e).slice(0, 300)}`).catch(() => {});
    } finally {
      unlock();
      job = null;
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
  if (job) return say(`Não dá para trocar o token durante <b>${job.name}</b>.`);
  const status = await chain.curveStatus(mint);
  if (status === "missing") return say(`Esse endereço não tem curva na pump.fun:\n<code>${mint.toBase58()}</code>`);
  if (status === "migrated") return say(`Esse token já migrou da curva da pump.fun e o bot não opera fora dela:\n<code>${mint.toBase58()}</code>`);
  setMint(mint);
  setSetting("mint", mint.toBase58());
  return say(`Token definido:\n<code>${mint.toBase58()}</code>`, [["Comprar", "Menu"]]);
}

// ---------- abastecer ----------

async function showFund() {
  const bal = await fundingBalance();
  return say(
    `<b>Abastecer</b>\nCarteira principal do bot. Mande o SOL da Phantom para ela:\n<code>${fundingAddress().toBase58()}</code>\n` +
    `saldo <b>${fmt(bal)} SOL</b>\n\nQuanto deixar em cada uma das ${CFG.wallets} carteiras?\nOu mande <code>abastecer 0.04</code>.`,
    [FUND_SIZES.map((v): Button => [`${v} SOL`, `fund:${v}`]), ["Menu"]],
  );
}

async function askFund(sol: number) {
  if (!(sol > 0 && sol <= MAX_FUND)) return say(`Valor por carteira inválido (até ${MAX_FUND} SOL).`);
  const q = await fundPlan(sol);
  if (q.deficit === 0) return say(`Todas as ${q.wallets} carteiras já têm ${sol} SOL ou mais.`);
  const total = q.deficit + q.fee + q.reserve;
  if (!q.enough) {
    return say(
      `Falta SOL na carteira principal.\nprecisa <b>${fmt(total)}</b> · tem <b>${fmt(q.balance)}</b>\n` +
      `mande mais <b>${fmt(total - q.balance)} SOL</b> para\n<code>${fundingAddress().toBase58()}</code>`,
    );
  }
  return ask({ kind: "fund", sol },
    `${mode()} · Abastecer ${q.wallets} carteiras até ${sol} SOL\n` +
    `envia <b>${fmt(q.deficit)} SOL</b> + taxa ${fmt(q.fee, 6)}\nreserva ${q.reserve} fica na principal · saldo ${fmt(q.balance)}`);
}

const doFund = (sol: number) => runJob("Abastecer", async () => {
  const r = await fundAll(sol);
  return `${LIVE ? "Abastecido" : "Simulação:"} ${fmt(r.deficit)} SOL em ${r.signatures.length} transações.`;
});

// ---------- comprar ----------

async function askBuySize() {
  if (!currentMint()) return showToken();
  return say(
    `Quanto SOL por carteira? (${mode()})\nOu mande <code>comprar 0.03</code>.`,
    [BUY_SIZES.map((v): Button => [`${v} SOL`, `buy:${v}`]), ["Menu"]],
  );
}

async function askBuy(sol: number) {
  if (!(sol > 0 && sol <= MAX_BUY)) return say(`Valor por carteira inválido (até ${MAX_BUY} SOL).`);
  const mint = currentMint();
  if (!mint) return showToken();
  const plan = await buyPlan(sol);
  if (!plan.ready.length) return say(`Nenhuma carteira tem saldo para ${sol} SOL + taxas. Use Abastecer.`);
  return ask({ kind: "buy", sol },
    `${mode()} · Comprar <b>${sol} SOL</b> em ${plan.ready.length} carteiras = <b>${fmt(plan.total)} SOL</b>` +
    (plan.skipped ? `\n${plan.skipped} sem saldo, puladas` : "") + `\ntoken <code>${mint}</code>`);
}

const doBuy = (sol: number) => runJob("Comprar", async () => {
  const r = await buyAll(sol, tick);
  if (r.bought) await showSellAll();
  return `${LIVE ? "Comprado" : "Simulação:"} ${fmt(r.sol)} SOL em ${r.bought} carteiras` +
    (r.skipped ? ` · ${r.skipped} sem saldo` : "") + failures(r.failed, r.lastError) + stoppedNote(r.stopped);
});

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
    await say(`Parando <b>${job.name}</b> para vender tudo…`, undefined);
    requestStop();
    await jobIdle();
  }
  const h = await holdings();
  if (!h.wallets) return say("Nenhuma carteira tem o token. Nada para vender.", NO_BIG);
  // Sem return: o loop do Telegram não espera a venda, então o Parar continua funcionando.
  void runJob("Vender tudo", async () => {
    const r = await sellPct(1, tick);
    const left = (await holdings()).wallets;
    if (!left) await say("Tudo vendido.", NO_BIG).catch(() => {});
    return `${LIVE ? "Vendido" : "Simulação: vendido"} 100% em ${r.sold} carteiras em ${r.seconds.toFixed(1)} s.` +
      failures(r.failed, r.lastError) + stoppedNote(r.stopped) +
      (left ? `\n${left} carteiras ainda com token: toque ${SELL_ALL} de novo.` : "\nAgora use Sacar.");
  });
}

async function askSellSize() {
  if (!currentMint()) return showToken();
  return say(
    `Vender quanto do token de cada carteira? (${mode()})\nOu mande <code>vender 30</code>.`,
    [SELL_PCTS.map((p): Button => [`${p}%`, `sell:${p}`]), ["Menu"]],
  );
}

async function askSell(pct: number) {
  if (!(pct > 0 && pct <= 100)) return say("Percentual inválido (1 a 100).");
  const mint = currentMint();
  if (!mint) return showToken();
  const h = await holdings();
  if (!h.wallets) return say("Nenhuma carteira tem esse token.");
  return ask({ kind: "sell", pct },
    `${mode()} · Vender <b>${pct}%</b> do token em ${h.wallets} carteiras\ntoken <code>${mint}</code>`);
}

const doSell = (pct: number) => runJob("Vender", async () => {
  const r = await sellPct(pct / 100, tick);
  return `${LIVE ? "Vendido" : "Simulação: vendido"} ${pct}% em ${r.sold} carteiras.` +
    failures(r.failed, r.lastError) + stoppedNote(r.stopped) + (pct >= 100 ? "\nAgora use Sacar." : "");
});

// ---------- sacar ----------

async function showSweep() {
  return say(
    `<b>Sacar</b> para a master\n<code>${requireMasterAddress().toBase58()}</code>\n\n` +
    "Carteiras: só as 40 do bot.\nTudo: as 40 e também a principal.",
    [[["Carteiras", "sweep:bots"], ["Tudo", "sweep:all"]], ["Menu"]],
  );
}

async function askSweep(all: boolean) {
  const b = await balances();
  const main = all ? await fundingBalance() : 0;
  const total = b.total + main;
  if (total < 0.0005) return say("Nada para recolher.");
  let note = "";
  if (currentMint()) {
    const h = await holdings();
    if (h.wallets) note = `\n⚠️ ${h.wallets} carteiras ainda têm token: o SOL sai, a conta do token fica aberta. Elas guardam ${CFG.feeReserve} SOL para a taxa da venda. Para recuperar tudo, Vender 100% antes.`;
  }
  return ask({ kind: "sweep", all },
    `${mode()} · Recolher <b>${fmt(total)} SOL</b>${all ? " (com a principal)" : ""} para\n` +
    `<code>${requireMasterAddress().toBase58()}</code>${note}`);
}

const doSweep = (all: boolean) => runJob("Sacar", async () => {
  const r = await sweepToMaster(tick, all);
  const after = (await balances()).total;
  return `${LIVE ? "Recolhido" : "Simulação:"} ${fmt(r.sol)} SOL em ${r.moved} envios\nrestam ${fmt(after)} nas carteiras` +
    (r.tokensLeft ? `\n${r.tokensLeft} carteiras com token ainda aberto` : "") +
    failures(r.failed, r.lastError) + stoppedNote(r.stopped);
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
  const h = mint ? await holdings() : null;
  const b = await balances();
  return say(
    `modo ${mode()}${job ? ` · rodando <b>${job.name}</b>` : ""}\n` +
    `token <code>${mint ?? "—"}</code>${curve ? ` (${curve === "active" ? "na curva" : curve})` : ""}\n` +
    (h ? `token em ${h.wallets} carteiras\n` : "") +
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

  if (lower.startsWith("buy:")) return askBuy(parseNum(lower.slice(4)));
  if (lower.startsWith("fund:")) return askFund(parseNum(lower.slice(5)));
  if (lower.startsWith("sell:")) return askSell(parseNum(lower.slice(5)));
  if (lower.startsWith("sweep:")) return askSweep(lower === "sweep:all");
  if (lower === "vender resto") return askSell(100);
  if (lower === "vender tudo" || lower === "sellall") return sellAllNow();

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
      return rest.length ? askBuy(parseNum(rest[0])) : askBuySize();
    case "vender": case "/vender":
      return rest.length ? askSell(parseNum(rest[0])) : askSellSize();
    case "abastecer": case "/abastecer":
      return rest.length ? askFund(parseNum(rest[0])) : showFund();
    case "sacar": case "/sacar":
      return showSweep();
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
      requestStop();
      return say(`Parando <b>${job.name}</b> depois da carteira atual…`, undefined);
    case "confirmar": {
      const p = takePending();
      if (!p) return say("Nada pendente ou a confirmação expirou (2 min). Comece de novo.");
      if (p.kind === "buy") return doBuy(p.sol);
      if (p.kind === "fund") return doFund(p.sol);
      if (p.kind === "sell") return doSell(p.pct);
      return doSweep(p.all);
    }
    case "cancelar":
      pending = null;
      return say("Cancelado.");
  }

  const mint = findAddress(clean);
  if (mint) return useMint(mint);
  return say("Não entendi. Use os botões ou cole o endereço do token.");
}

export async function processUpdate(u: any) {
  const from = u.message?.from?.id ?? u.callback_query?.from?.id;
  if (from !== OPERATOR) return;
  if (u.callback_query) {
    await call("answerCallbackQuery", { callback_query_id: u.callback_query.id }).catch(() => {});
  }
  const text = (u.message?.text ?? u.callback_query?.data ?? "").trim();
  if (!text) return;
  log("recebido:", text.slice(0, 80));
  try {
    // Jobs não são esperados aqui: o loop segue lendo mensagens durante compra/venda/saque.
    const before = job;
    const result = handle(text);
    if (job && job !== before) return; // esta mensagem iniciou um job: não esperar
    await result;
  } catch (e: any) {
    log("handle:", text, e?.stack ?? e);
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
  log(`tg pronto · ${DEMO ? "DEMO" : LIVE ? "REAL" : "simulação"} · rpc ${CFG.rpc.replace(/api-key=[^&]+/, "api-key=***")}`);
  await say(`HUSH online · ${mode()}\ntoken <code>${currentMint() ?? "—"}</code>`).catch((e) => log("aviso inicial:", e.message));
  if (currentMint()) await holdings().then(async (h) => { if (h.wallets) await showSellAll(); }).catch((e) => log("holdings inicial:", e.message));
  await loop();
}

if (process.argv[1]?.endsWith("tg.ts")) await start();
