// Demo no Telegram de verdade com Solana e pump.fun falsas. Nada sai para a rede Solana (RPC 127.0.0.1:9),
// nenhuma chave real é usada: banco novo numa pasta temporária, 40 carteiras geradas na hora.
// Rodar (parar o serviço antes, senão dá 409):
//   launchctl bootout gui/$(id -u)/com.hush.telegram
//   npm run tg:demo
//   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.hush.telegram.plist
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Keypair } from "@solana/web3.js";

export const DEMO_CA = "ANoTYQFFni2eoUPxJntG7PWXKcpVVjsPNEEGuPNSLHK7";       // token falso ativo na curva
export const DEMO_MIGRATED = "6dM6gymsxrTHUqFYtxYU8sHrxNaFB9Qh1jMc1p6556y1"; // token falso já migrado

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hush-tg-demo-"));
process.chdir(tmp);
process.env.RPC = "http://127.0.0.1:9";
process.env.HUSH_DEMO = "1";
process.env.HUSH_FAKE_ACTIVE = DEMO_CA;
process.env.HUSH_FAKE_MIGRATED = DEMO_MIGRATED;
if (!process.argv.includes("--live")) process.argv.push("--live");

const fake = await import(path.join(repo, "test/fake-chain.ts"));
fake.delays.buy = 1500;  // compra falsa leva 1,5 s
fake.delays.sell = 1000; // venda falsa leva 1 s (o "confirmed" real fica em ~1-2 s)

const store = await import(path.join(repo, "wallet-store.ts"));
store.loadFarm(40);
store.configureMaster(Keypair.generate().publicKey.toBase58());
fake.lam.set(fake.fundingAddress().toBase58(), 3e9); // principal falsa com 3 SOL

const stopAt = Date.now() + Number(process.env.DEMO_MINUTES ?? 30) * 60_000;
setInterval(() => {
  if (Date.now() > stopAt) { console.error(new Date().toISOString(), "demo: tempo esgotado, saindo"); process.exit(0); }
}, 5_000).unref();

console.error(new Date().toISOString(), `demo: pasta ${tmp} · CA falso ${DEMO_CA}`);
const tg = await import(path.join(repo, "tg.ts"));
await tg.start();
