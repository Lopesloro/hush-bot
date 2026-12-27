// Demo no Telegram de verdade com Solana e pump.fun falsas. Nada sai para a rede Solana (RPC 127.0.0.1:9),
// nenhuma chave real é usada: banco novo numa pasta temporária, 40 carteiras geradas na hora.
// Rodar (parar o serviço antes, senão dá 409):
//   launchctl bootout gui/$(id -u)/com.hush.telegram
//   npm run tg:demo
//   launchctl bootstrap gui/$(id -u) ~/hush-bot/com.hush.telegram.plist
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import bs58 from "bs58";
import { Keypair } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddress } from "@solana/spl-token";

export const DEMO_CA = "ANoTYQFFni2eoUPxJntG7PWXKcpVVjsPNEEGuPNSLHK7";       // token falso ativo na curva
export const DEMO_MIGRATED = "6dM6gymsxrTHUqFYtxYU8sHrxNaFB9Qh1jMc1p6556y1"; // token falso já migrado

import { createInterface } from "node:readline";

const offline = process.argv.includes("--offline");
if (offline) {
  process.argv = process.argv.filter(arg => arg !== "--offline");
  process.env.HUSH_TELEGRAM_TOKEN = "offline";
  process.env.HUSH_TELEGRAM_USER_ID = process.env.HUSH_TELEGRAM_CHAT_ID = "42";
  delete process.env.MINT;
  globalThis.fetch = async (url, init) => {
    if (String(url) !== "https://api.telegram.org/botoffline/sendMessage") {
      throw new Error("Acesso externo bloqueado na demo");
    }
    const { text } = JSON.parse(String(init?.body));
    const message = text.replace(/<\/?(b|code|i)>/g, "");
    if (message.startsWith("Vendido ")) {
      console.log(message.replace(/ em [0-9.]+ s\./, "."));
      console.log("Simulação sem variação de preço, sem slippage. Tempo de rede não medido.");
    } else console.log(message);
    return Response.json({ ok: true, result: {} });
  };
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hush-tg-demo-"));
process.chdir(tmp);
const fakeMaster = Keypair.generate();
process.env.MASTER_KEY = bs58.encode(fakeMaster.secretKey);
process.env.RPC = "http://127.0.0.1:9";
process.env.HUSH_DEMO = "1";
process.env.HUSH_FAKE_ACTIVE = DEMO_CA;
process.env.HUSH_FAKE_MIGRATED = DEMO_MIGRATED;
if (!process.argv.includes("--live")) process.argv.push("--live");

const fake = await import("./fake-chain.js");
fake.delays.buy = 1500;  // compra falsa leva 1,5 s
fake.delays.sell = 1000; // venda falsa leva 1 s (o "confirmed" real fica em ~1-2 s)

const { conn } = await import("../lib.js");
const { ACTIVE } = fake;
conn.getTokenAccountsByOwner = async (owner, filter) => {
  const ata = await getAssociatedTokenAddress(ACTIVE, owner);
  const info = await conn.getAccountInfo(ata);
  const matches = "mint" in filter ? filter.mint.equals(ACTIVE) : filter.programId.equals(TOKEN_PROGRAM_ID);
  if (!info || !matches) return { context: { slot: 1 }, value: [] };
  info.data[108] = 1;
  return { context: { slot: 1 }, value: [{ pubkey: ata, account: { ...info, owner: TOKEN_PROGRAM_ID } }] };
};

const store = await import("../wallet-store.js");
store.loadFarm(40);
store.configureMaster(fakeMaster.publicKey.toBase58());
fake.lam.set(fake.fundingAddress().toBase58(), 3e9); // principal falsa com 3 SOL

const stopAt = Date.now() + Number(process.env.DEMO_MINUTES ?? 30) * 60_000;
setInterval(() => {
  if (Date.now() > stopAt) { console.error(new Date().toISOString(), "demo: tempo esgotado, saindo"); process.exit(0); }
}, 5_000).unref();

console.error(new Date().toISOString(), `demo: pasta ${tmp} · CA falso ${DEMO_CA}`);
const tg = await import("../tg.js");
if (!offline) {
  await tg.start();
} else {
  tg.boot();
  fake.delays.buy = fake.delays.sell = 0;
  console.log("Demo local. Digite /saldo, /abastecer, token, /comprar, /vender, /sacar ou sair.");
  const principal = fake.fundingAddress().toBase58();
  const initial = fake.get(principal);
  const sol = (value: number) => (value / 1e9).toFixed(9);
  let id = 0;
  async function command(text: string) {
    await tg.processUpdate({ update_id: ++id, message: {
      message_id: id, chat: { id: 42, type: "private" }, from: { id: 42 }, text,
    } });
    await tg.jobIdle();
  }
  await command("/start");
  await command(DEMO_CA);
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    const text = line.trim();
    if (text.toLowerCase() === "sair") break;
    if (text) await command(text);
  }
  const final = fake.get(principal);
  if (fake.tokens.size || [...fake.lam].some(([key, value]) => key !== principal && value > 0)) {
    console.log("Sessão em aberto. Há contas ou saldos fora da principal.");
  } else if (fake.networkCosts) {
    console.log("Sessão simulada em SOL");
    console.log("Principal inicial", sol(initial));
    console.log("Resultado antes dos custos", sol(final - initial + fake.networkCosts));
    console.log("Custos de rede simulados", sol(fake.networkCosts));
    console.log("Principal final", sol(final));
    console.log("Resultado líquido", sol(final - initial));
  }
  const { db } = await import("../db.js");
  db.close();
}
