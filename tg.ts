import { CFG, LIVE } from "./config.js";
import { lockWalletOperations } from "./db.js";
import { setMint, requireMint } from "./pump.js";
import { PublicKey } from "@solana/web3.js";
import { configureMaster, getSetting, listWallets, requireMasterAddress, setSetting } from "./wallet-store.js";
import { balances, buyAll, buyPlan, operational, sellRest, sweepToMaster } from "./engine.js";
import { sleep } from "./lib.js";

const TOKEN = process.env.HUSH_TELEGRAM_TOKEN ?? "";
const OPERATOR = Number(process.env.HUSH_TELEGRAM_USER_ID);
const CHAT = Number(process.env.HUSH_TELEGRAM_CHAT_ID);
const API = `https://api.telegram.org/bot${TOKEN}`;

let busy = false;
let pending: null | { kind: "sweep" } | { kind: "buy"; sol: number } = null;
let awaitingMint = false;

const BUY_SIZES = [0.01, 0.02, 0.05];
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function currentMint() {
  try {
    return requireMint().toBase58();
  } catch {
    return null;
  }
}

const mode = () => (LIVE ? "<b>LIVE</b>" : "simulação");

async function call(method: string, body: unknown) {
  const r = await fetch(`${API}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return (await r.json()) as any;
}

type Button = string | [text: string, data: string];

const keys = (rows: Button[][]) => ({
  inline_keyboard: rows.map((row) => row.map((b) =>
    typeof b === "string" ? { text: b, callback_data: b } : { text: b[0], callback_data: b[1] })),
});

const say = (text: string, rows?: Button[][]) =>
  call("sendMessage", {
    chat_id: CHAT,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...(rows ? { reply_markup: keys(rows) } : {}),
  });

const MENU = [["Token", "Comprar"], ["Saldo", "Carteiras"], ["Sacar", "Master"], ["Vender resto", "Status"]];

async function showBalance() {
  const b = await balances();
  const nonEmpty = b.rows.filter((r) => r.sol > 0.0005);
  const list = nonEmpty.slice(0, 30)
    .map((r) => `<code>${r.pubkey.slice(0, 6)}…</code> ${r.sol.toFixed(4)}`).join("\n");
  return say(`<b>${b.total.toFixed(4)} SOL</b> em ${b.rows.length} carteiras\n\n${list || "todas vazias"}`, MENU);
}

async function askSweep() {
  const b = await balances();
  if (b.total < 0.0005) return say("Nada para recolher.", MENU);
  pending = { kind: "sweep" };
  return say(
    `${LIVE ? "" : "[simulação] "}Recolher <b>${b.total.toFixed(4)} SOL</b> para\n<code>${requireMasterAddress().toBase58()}</code>?`,
    [["Confirmar", "Cancelar"]],
  );
}

async function doSweep() {
  const unlock = lockWalletOperations();
  const before = (await balances()).total;
  try {
    await say(`recolhendo ${before.toFixed(4)} SOL…`);
    const r = await sweepToMaster(async (m) => { await say(m); });
    const after = (await balances()).total;
    return say(
      `${LIVE ? "Recolhido" : "Simulação:"} ${r.sol.toFixed(4)} SOL de ${r.moved} carteiras` +
      (r.failed ? ` · ${r.failed} falhas` : "") + `\nrestam ${after.toFixed(4)}`,
      MENU,
    );
  } finally {
    unlock();
  }
}

async function showToken() {
  awaitingMint = true;
  const mint = currentMint();
  return say(
    `<b>Token</b>\n${mint ? `<code>${mint}</code>` : "nenhum definido"}\n\nCole o endereço do token (CA) para trocar.`,
    [["Comprar", "Menu"]],
  );
}

async function useMint(address: string) {
  const mint = new PublicKey(address);
  setMint(mint);
  setSetting("mint", mint.toBase58());
  awaitingMint = false;
  return say(`Token definido:\n<code>${mint.toBase58()}</code>`, [["Comprar", "Menu"]]);
}

async function askBuySize() {
  if (!currentMint()) return showToken();
  return say(
    `Quanto SOL por carteira? (${mode()})\nOu mande <code>comprar 0.03</code>.`,
    [BUY_SIZES.map((v): Button => [`${v} SOL`, `buy:${v}`]), ["Cancelar"]],
  );
}

async function askBuy(sol: number) {
  if (!(sol > 0 && sol <= CFG.buyMax * 4)) return say(`Valor fora do limite (0 a ${CFG.buyMax * 4} SOL).`, MENU);
  const mint = currentMint();
  if (!mint) return showToken();
  const plan = await buyPlan(sol);
  if (!plan.ready.length) return say(`Nenhuma carteira com saldo para ${sol} SOL. Use Saldo.`, MENU);
  pending = { kind: "buy", sol };
  return say(
    `${LIVE ? "" : "[simulação] "}Comprar <b>${sol} SOL</b> em ${plan.ready.length} carteiras` +
    ` = <b>${plan.total.toFixed(4)} SOL</b>` + (plan.skipped ? `\n${plan.skipped} sem saldo, puladas` : "") +
    `\ntoken <code>${mint}</code>`,
    [["Confirmar", "Cancelar"]],
  );
}

async function doBuy(sol: number) {
  const unlock = lockWalletOperations();
  try {
    await say("comprando…");
    const r = await buyAll(sol, async (m) => { await say(m); });
    return say(
      `${LIVE ? "Comprado" : "Simulação:"} ${r.sol.toFixed(4)} SOL em ${r.bought} carteiras` +
      (r.failed ? ` · ${r.failed} falhas (${r.lastError.slice(0, 120)})` : "") +
      (r.skipped ? ` · ${r.skipped} sem saldo` : ""),
      MENU,
    );
  } finally {
    unlock();
  }
}

async function doSell() {
  if (!currentMint()) return showToken();
  const unlock = lockWalletOperations();
  try {
    await say(`vendendo… (${mode()})`);
    const r = await sellRest(async (m) => { await say(m); });
    return say(`${LIVE ? "Vendido" : "Simulação: vendido"} em ${r.sold} carteiras${r.failed ? ` · ${r.failed} falhas` : ""}. Use Sacar.`, MENU);
  } finally {
    unlock();
  }
}

async function handle(text: string) {
  if (ADDRESS.test(text.trim())) {
    if (awaitingMint || !currentMint()) return useMint(text.trim());
    awaitingMint = true;
    return say(`Trocar token para\n<code>${text.trim()}</code>?\nCole de novo para confirmar ou toque Token.`);
  }

  const [cmd, ...rest] = text.trim().split(/\s+/);
  const arg = rest.join(" ").trim();

  const key = text.trim().toLowerCase() === "vender resto" ? "vender resto" : cmd.toLowerCase();
  if (key.startsWith("buy:")) return askBuy(Number(key.slice(4)));

  switch (key) {
    case "/start":
    case "/menu":
    case "menu":
      return say(`HUSH · ${mode()}\ntoken <code>${currentMint() ?? "—"}</code>`, MENU);

    case "token":
    case "/token":
      return showToken();

    case "comprar":
    case "/comprar":
      return arg ? askBuy(Number(arg.replace(",", "."))) : askBuySize();

    case "saldo":
      return showBalance();

    case "carteiras":
      return say(operational().map((p) => `<code>${p}</code>`).join("\n").slice(0, 3800));

    case "master":
      if (!arg) return say(`Master: <code>${requireMasterAddress().toBase58()}</code>`);
      configureMaster(arg);
      return say(`Master: <code>${arg}</code>`);

    case "/mint":
      if (!arg) return showToken();
      return useMint(arg);

    case "sacar":
      return askSweep();

    case "confirmar": {
      const p = pending;
      pending = null;
      if (!p) return say("Nada pendente.");
      return p.kind === "buy" ? doBuy(p.sol) : doSweep();
    }

    case "cancelar":
      pending = null;
      awaitingMint = false;
      return say("Cancelado.", MENU);

    case "vender resto":
      return doSell();

    case "status": {
      const b = await balances();
      return say(`token <code>${currentMint() ?? "—"}</code>\nSOL <b>${b.total.toFixed(4)}</b> em ${b.rows.length} carteiras\nmodo ${mode()}`, MENU);
    }

    default:
      return say("Desconhecido", MENU);
  }
}

async function loop() {
  let offset = 0;
  for (;;) {
    try {
      const r = await call("getUpdates", { offset, timeout: 30, allowed_updates: ["message", "callback_query"] });
      for (const u of r.result ?? []) {
        offset = u.update_id + 1;
        const from = u.message?.from?.id ?? u.callback_query?.from?.id;
        if (from !== OPERATOR) continue;
        if (u.callback_query) await call("answerCallbackQuery", { callback_query_id: u.callback_query.id });
        const text = (u.message?.text ?? u.callback_query?.data ?? "").trim();
        if (!text) continue;
        if (busy) { await say("Ocupado."); continue; }
        busy = true;
        try { await handle(text); } catch (e: any) { await say(`Falhou: ${e.message}`); }
        finally { busy = false; }
      }
    } catch (e: any) {
      console.error(e.message);
      await sleep(3000);
    }
  }
}

const saved = getSetting("mint");
if (saved) setMint(new PublicKey(saved));
requireMasterAddress();
console.log(`tg pronto · ${LIVE ? "LIVE" : "simulação"}`);
void loop();
