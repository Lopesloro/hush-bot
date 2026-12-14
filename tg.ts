import { PublicKey } from "@solana/web3.js";
import { CFG, LIVE } from "./config.js";
import { lockWalletOperations } from "./db.js";
import { curveStatus, requireMint, setMint } from "./pump.js";
import { configureMaster, getSetting, requireMasterAddress, setSetting } from "./wallet-store.js";
import {
  balances, buyAll, buyPlan, fundAll, fundPlan, fundingAddress, fundingBalance,
  operational, sellRest, sweepToMaster,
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
const PENDING_MS = 120_000;
const ADDRESS = /[1-9A-HJ-NP-Za-km-z]{32,44}/g;

type Pending = { kind: "sweep" } | { kind: "buy"; sol: number } | { kind: "fund"; sol: number };
let pending: (Pending & { at: number }) | null = null;

const log = (...a: unknown[]) => console.error(new Date().toISOString(), ...a);
const mode = () => (LIVE ? "<b>REAL</b>" : "simulação");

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

const MENU: Button[][] = [
  ["Token", "Comprar"],
  ["Abastecer", "Saldo"],
  ["Vender resto", "Sacar"],
  ["Status", "Master"],
];

const PASTE = Symbol("paste");

async function say(text: string, rows: Button[][] | typeof PASTE | undefined = MENU) {
  const markup = rows === PASTE
    ? { reply_markup: { force_reply: true, input_field_placeholder: "Cole o CA do token aqui" } }
    : rows ? { reply_markup: keys(rows) } : {};
  try {
    return await call("sendMessage", {
      chat_id: CHAT, text, parse_mode: "HTML", disable_web_page_preview: true, ...markup,
    });
  } catch (e: any) {
    log("sendMessage HTML falhou, reenviando sem formatação:", e.message);
    return call("sendMessage", { chat_id: CHAT, text: text.replace(/<[^>]+>/g, ""), ...markup });
  }
}

const tick = async (m: string) => { await say(m, undefined); };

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

function parseSol(raw: string) {
  const n = Number(raw.replace(",", "."));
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

async function withLock<T>(fn: () => Promise<T>) {
  const unlock = lockWalletOperations();
  try {
    return await fn();
  } finally {
    unlock();
  }
}

const failures = (n: number, last: string) => (n ? `\n${n} falhas · último erro: ${last.slice(0, 160)}` : "");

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
  const status = await curveStatus(mint);
  if (status === "missing") return say(`Esse endereço não tem curva na pump.fun:\n<code>${mint.toBase58()}</code>`);
  if (status === "migrated") return say(`Esse token já migrou da curva da pump.fun e o bot não opera fora dela:\n<code>${mint.toBase58()}</code>`);
  setMint(mint);
  setSetting("mint", mint.toBase58());
  return say(`Token definido:\n<code>${mint.toBase58()}</code>`, [["Comprar", "Menu"]]);
}

// ---------- abastecer ----------

async function showFund() {
  const addr = fundingAddress().toBase58();
  const bal = await fundingBalance();
  return say(
    `<b>Abastecer</b>\nCarteira principal do bot (mande o SOL da Phantom para ela):\n<code>${addr}</code>\n` +
    `saldo <b>${bal.toFixed(4)} SOL</b>\n\nQuanto deixar em cada uma das ${CFG.wallets} carteiras?`,
    [FUND_SIZES.map((v): Button => [`${v} SOL`, `fund:${v}`]), ["Menu"]],
  );
}

async function askFund(sol: number) {
  if (!(sol > 0 && sol <= 0.5)) return say("Valor por carteira fora do limite (até 0.5 SOL).");
  const q = await fundPlan(sol);
  if (q.deficit === 0) return say(`Todas as ${q.wallets} carteiras já têm ${sol} SOL ou mais.`);
  const need = q.deficit + q.fee + q.reserve;
  if (!q.enough) {
    return say(
      `Falta SOL na carteira principal.\nprecisa <b>${need.toFixed(4)}</b> · tem <b>${q.balance.toFixed(4)}</b>\n` +
      `mande mais <b>${(need - q.balance).toFixed(4)} SOL</b> para\n<code>${fundingAddress().toBase58()}</code>`,
    );
  }
  return ask({ kind: "fund", sol },
    `${mode()} · Abastecer ${q.wallets} carteiras até ${sol} SOL\n` +
    `envia <b>${q.deficit.toFixed(4)} SOL</b> + taxa ${q.fee.toFixed(6)} · reserva ${q.reserve} fica na principal\n` +
    `saldo da principal ${q.balance.toFixed(4)}`);
}

async function doFund(sol: number) {
  return withLock(async () => {
    await say("abastecendo…", undefined);
    const r = await fundAll(sol);
    return say(`${LIVE ? "Abastecido" : "Simulação:"} ${r.deficit.toFixed(4)} SOL em ${r.signatures.length} transações.`);
  });
}

// ---------- comprar ----------

async function askBuySize() {
  if (!currentMint()) return showToken();
  return say(
    `Quanto SOL por carteira? (${mode()})\nOu mande <code>comprar 0.03</code>.`,
    [BUY_SIZES.map((v): Button => [`${v} SOL`, `buy:${v}`]), ["Menu"]],
  );
}

async function askBuy(sol: number) {
  if (!(sol > 0 && sol <= CFG.buyMax * 4)) return say(`Valor fora do limite (até ${CFG.buyMax * 4} SOL por carteira).`);
  const mint = currentMint();
  if (!mint) return showToken();
  const plan = await buyPlan(sol);
  if (!plan.ready.length) return say(`Nenhuma carteira com saldo para ${sol} SOL. Use Abastecer.`);
  return ask({ kind: "buy", sol },
    `${mode()} · Comprar <b>${sol} SOL</b> em ${plan.ready.length} carteiras = <b>${plan.total.toFixed(4)} SOL</b>` +
    (plan.skipped ? `\n${plan.skipped} sem saldo, puladas` : "") + `\ntoken <code>${mint}</code>`);
}

async function doBuy(sol: number) {
  return withLock(async () => {
    await say("comprando…", undefined);
    const r = await buyAll(sol, tick);
    return say(
      `${LIVE ? "Comprado" : "Simulação:"} ${r.sol.toFixed(4)} SOL em ${r.bought} carteiras` +
      (r.skipped ? ` · ${r.skipped} sem saldo` : "") + failures(r.failed, r.lastError),
    );
  });
}

// ---------- vender / sacar ----------

async function doSell() {
  if (!currentMint()) return showToken();
  return withLock(async () => {
    await say(`vendendo… (${mode()})`, undefined);
    const r = await sellRest(tick);
    return say(`${LIVE ? "Vendido" : "Simulação: vendido"} em ${r.sold} carteiras. Use Sacar.` + failures(r.failed, r.lastError));
  });
}

async function askSweep() {
  const b = await balances();
  if (b.total < 0.0005) return say("Nada para recolher.");
  return ask({ kind: "sweep" },
    `${mode()} · Recolher <b>${b.total.toFixed(4)} SOL</b> das carteiras para a master\n` +
    `<code>${requireMasterAddress().toBase58()}</code>`);
}

async function doSweep() {
  return withLock(async () => {
    await say("recolhendo…", undefined);
    const r = await sweepToMaster(tick);
    const after = (await balances()).total;
    return say(
      `${LIVE ? "Recolhido" : "Simulação:"} ${r.sol.toFixed(4)} SOL de ${r.moved} carteiras\nrestam ${after.toFixed(4)}` +
      failures(r.failed, r.lastError),
    );
  });
}

// ---------- leitura ----------

async function showBalance() {
  const b = await balances();
  const list = b.rows.filter((r) => r.sol > 0.0005).slice(0, 30)
    .map((r) => `<code>${r.pubkey.slice(0, 6)}…</code> ${r.sol.toFixed(4)}`).join("\n");
  const main = await fundingBalance();
  return say(
    `principal <b>${main.toFixed(4)} SOL</b>\ncarteiras <b>${b.total.toFixed(4)} SOL</b> em ${b.rows.length}\n\n${list || "todas vazias"}`,
  );
}

async function showStatus() {
  const mint = currentMint();
  const curve = mint ? await curveStatus(new PublicKey(mint)) : null;
  const b = await balances();
  return say(
    `modo ${mode()}\ntoken <code>${mint ?? "—"}</code>${curve ? ` (${curve === "active" ? "na curva" : curve})` : ""}\n` +
    `principal ${(await fundingBalance()).toFixed(4)} SOL\ncarteiras ${b.total.toFixed(4)} SOL em ${b.rows.length}\n` +
    `master <code>${requireMasterAddress().toBase58()}</code>`,
  );
}

// ---------- roteamento ----------

async function handle(text: string) {
  const clean = text.trim();
  const lower = clean.toLowerCase();
  const [cmd, ...rest] = lower.split(/\s+/);
  const arg = clean.split(/\s+/).slice(1).join(" ");

  if (lower.startsWith("buy:")) return askBuy(parseSol(lower.slice(4)));
  if (lower.startsWith("fund:")) return askFund(parseSol(lower.slice(5)));
  if (lower === "vender resto") return doSell();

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
      return rest.length ? askBuy(parseSol(rest[0])) : askBuySize();
    case "abastecer": case "/abastecer":
      return rest.length ? askFund(parseSol(rest[0])) : showFund();
    case "saldo": case "/saldo":
      return showBalance();
    case "status": case "/status":
      return showStatus();
    case "carteiras":
      return say(operational().map((p) => `<code>${p}</code>`).join("\n").slice(0, 3800));
    case "master":
      if (!arg) return say(`Master (destino do Sacar):\n<code>${requireMasterAddress().toBase58()}</code>`);
      configureMaster(arg);
      return say(`Master: <code>${arg}</code>`);
    case "sacar": case "/sacar":
      return askSweep();
    case "/vender":
      return doSell();
    case "confirmar": {
      const p = takePending();
      if (!p) return say("Nada pendente ou a confirmação expirou (2 min). Comece de novo.");
      if (p.kind === "buy") return doBuy(p.sol);
      if (p.kind === "fund") return doFund(p.sol);
      return doSweep();
    }
    case "cancelar":
      pending = null;
      return say("Cancelado.");
  }

  const mint = findAddress(clean);
  if (mint) return useMint(mint);
  return say("Não entendi. Use os botões ou cole o endereço do token.");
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
      const from = u.message?.from?.id ?? u.callback_query?.from?.id;
      if (from !== OPERATOR) continue;
      if (u.callback_query) {
        await call("answerCallbackQuery", { callback_query_id: u.callback_query.id }).catch(() => {});
      }
      const text = (u.message?.text ?? u.callback_query?.data ?? "").trim();
      if (!text) continue;
      try {
        await handle(text);
      } catch (e: any) {
        log("handle:", text, e?.stack ?? e);
        await say(`Falhou: ${String(e?.message ?? e).slice(0, 300)}`).catch((x) => log("say:", x.message));
      }
    }
  }
}

const saved = getSetting("mint");
if (saved) setMint(new PublicKey(saved));
requireMasterAddress();
log(`tg pronto · ${LIVE ? "REAL" : "simulação"} · rpc ${CFG.rpc.replace(/api-key=[^&]+/, "api-key=***")}`);
await say(`HUSH online · ${mode()}\ntoken <code>${currentMint() ?? "—"}</code>`).catch((e) => log("aviso inicial:", e.message));
await loop();
