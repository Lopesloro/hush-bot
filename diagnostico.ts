import { PublicKey } from "@solana/web3.js";
import { CFG, LIVE } from "./config.js";
import { db } from "./db.js";
import { operational, previewSplit } from "./engine.js";
import { conn, requireMaster } from "./lib.js";
import { checkInstructions, setMint } from "./pump.js";
import { assertMainnet } from "./transfers.js";
import { getSetting, requireMasterAddress } from "./wallet-store.js";

async function check() {
  if (LIVE) throw new Error("O diagnóstico não aceita --live.");
  console.log("Diagnóstico sem assinatura, envio ou polling.");
  if (db.pragma("quick_check", { simple: true }) !== "ok") throw new Error("Falha de integridade no SQLite.");
  const master = requireMasterAddress();
  if (!requireMaster().publicKey.equals(master)) throw new Error("Chave da master divergente.");
  const keys = operational().map(k => new PublicKey(k));
  if (keys.length !== CFG.wallets || keys.some(k => k.equals(master))) throw new Error("Confira o cadastro das operacionais.");
  await assertMainnet(conn);
  const [main, ...accounts] = await conn.getMultipleAccountsInfo([master, ...keys], "finalized");
  if (accounts.length !== keys.length) throw new Error("Leitura incompleta.");
  const balance = (main?.lamports ?? 0) / 1e9;
  const funded = accounts.filter(a => a && a.lamports > 0).length;
  console.log(`Mainnet · master ${balance} SOL · ${funded}/${keys.length} operacionais com SOL`);
  if (CFG.rpc.includes("api.mainnet-beta.solana.com")) console.warn("RPC pública com limite de requisições. Lotes podem atrasar ou falhar.");
  const pending = db.prepare("SELECT count(*) FROM wallet_transfers WHERE status='pending'").pluck().get();
  if (pending) throw new Error("Há transferências pendentes de reconciliação.");
  const mint = getSetting("mint") || CFG.mint;
  if (mint) {
    setMint(new PublicKey(mint));
    const result = await checkInstructions(keys[0]);
    console.log(`SDK · compra ${result.compraBytes} bytes · venda hipotética ${result.vendaBytes} bytes. Sem execução.`);
  } else {
    console.warn("Token ausente. Monte as ordens depois de definir o token.");
    process.exitCode = 2;
  }
  if (!funded) console.warn("Compra bloqueada por falta de SOL nas operacionais.");
  const split = await previewSplit();
  console.log(`Divisão · ${split.deficit / split.perWallet} créditos de ${split.perWallet / 1e9} SOL · taxas ${split.fee / 1e9} SOL · master final ${split.remaining / 1e9} SOL`);
  console.log(`Reserva estimada por carteira, incluída no crédito: ${split.costBuffer / 1e9} SOL`);
}

try { await check(); }
catch (error) {
  const message = error instanceof Error ? error.message : "Falha de diagnóstico";
  console.error(message.replaceAll(CFG.rpc, "[RPC]").slice(0, 250));
  process.exitCode = 1;
} finally { db.close(); }
