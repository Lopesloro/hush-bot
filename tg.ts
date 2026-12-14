import { CFG, LIVE } from "./config.js";
import { lockWalletOperations } from "./db.js";
import { setMint, requireMint } from "./pump.js";
import { PublicKey } from "@solana/web3.js";
import { configureMaster, getSetting, listWallets, requireMasterAddress, setSetting } from "./wallet-store.js";
import { balances, operational, sellRest, sweepToMaster } from "./engine.js";
import { sleep } from "./lib.js";

const TOKEN = process.env.HUSH_TELEGRAM_TOKEN ?? "";
const OPERATOR = Number(process.env.HUSH_TELEGRAM_USER_ID);
const CHAT = Number(process.env.HUSH_TELEGRAM_CHAT_ID);
const API = `https://api.telegram.org/bot${TOKEN}`;

let busy = false;
let pending = false;

async function call(method: string, body: unknown) {
  const r = await fetch(`${API}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return (await r.json()) as any;
}

const keys = (rows: string[][]) => ({
  inline_keyboard: rows.map((row) => row.map((text) => ({ text, callback_data: text }))),
});

const say = (text: string, rows?: string[][]) =>
  call("sendMessage", {
    chat_id: CHAT,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...(rows ? { reply_markup: keys(rows) } : {}),
  });

const MENU = [["Saldo", "Carteiras"], ["Sacar", "Master"], ["Vender resto", "Status"]];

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
  pending = true;
  return say(
    `Recolher <b>${b.total.toFixed(4)} SOL</b> para\n<code>${requireMasterAddress().toBase58()}</code>?`,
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

async function handle(text: string) {
  const [cmd, ...rest] = text.trim().split(/\s+/);
  const arg = rest.join(" ").trim();

  const key = text.trim().toLowerCase() === "vender resto" ? "vender resto" : cmd.toLowerCase();

  switch (key) {
    case "/start":
    case "/menu":
      return say(`HUSH · ${LIVE ? "<b>LIVE</b>" : "simulação"}\nmint <code>${CFG.mint ?? "—"}</code>`, MENU);

    case "saldo":
      return showBalance();

    case "carteiras":
      return say(operational().map((p) => `<code>${p}</code>`).join("\n").slice(0, 3800));

    case "master":
      if (!arg) return say(`Master: <code>${requireMasterAddress().toBase58()}</code>`);
      configureMaster(arg);
      return say(`Master: <code>${arg}</code>`);

    case "/mint": {
      const mint = new PublicKey(arg);
      setMint(mint);
      setSetting("mint", mint.toBase58());
      return say(`Token: <code>${mint.toBase58()}</code>`, MENU);
    }

    case "sacar":
      return askSweep();

    case "confirmar":
      if (!pending) return say("Nada pendente.");
      pending = false;
      return doSweep();

    case "cancelar":
      pending = false;
      return say("Cancelado.", MENU);

    case "vender resto":
      try {
        requireMint();
      } catch {
        return say("Mande /mint ENDEREÇO primeiro.");
      }
      await say("vendendo…");
      return sellRest(async (m) => { await say(m); }).then((r) =>
        say(`Vendido em ${r.sold} carteiras${r.failed ? ` · ${r.failed} falhas` : ""}. Use Sacar.`, MENU));

    case "status": {
      const b = await balances();
      return say(`mint <code>${CFG.mint ?? "—"}</code>\nSOL <b>${b.total.toFixed(4)}</b>\nmodo ${LIVE ? "LIVE" : "simulação"}`, MENU);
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
