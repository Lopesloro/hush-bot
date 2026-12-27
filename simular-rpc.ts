import { readFileSync, existsSync } from "node:fs";
import { parseEnv } from "node:util";
import { PublicKey } from "@solana/web3.js";
import { CFG, LIVE } from "./config.js";
import { db } from "./db.js";
import { operational } from "./engine.js";
import { conn, sleep } from "./lib.js";
import { curveStatus, setMint, simulateTrade } from "./pump.js";
import { assertMainnet } from "./transfers.js";
import { getSetting, requireMasterAddress } from "./wallet-store.js";

async function run() {
  if (LIVE) throw new Error("Não use --live no simulador.");
  if (existsSync(".env.telegram")) {
    const configured = parseEnv(readFileSync(".env.telegram", "utf8")).RPC;
    if (configured && configured !== CFG.rpc) throw new Error("RPC divergente do Telegram. Use a mesma configuração.");
  }
  const keys = operational();
  const n = Number(process.argv[2] ?? 1);
  if (!Number.isInteger(n) || n < 1 || n > keys.length) throw new Error("Quantidade de carteiras inválida.");
  await assertMainnet(conn);
  const mint = new PublicKey(getSetting("mint") ?? CFG.mint ?? "");
  if (await curveStatus(mint) !== "active") throw new Error("Curva indisponível.");
  setMint(mint);
  const payer = requireMasterAddress();
  console.log("Simulação mainnet sem assinatura. Cada cenário começa do estado da rede.");
  for (let i = 0; i < n; i++) {
    if (i) await sleep(1200);
    const result = await simulateTrade(payer, new PublicKey(keys[i]));
    console.log(`${i + 1}/${n} · compra ${result.compra} CU · compra + venda ${result.ciclo} CU`);
  }
}
try { await run(); }
catch (e) {
  console.error(e instanceof Error ? e.message.replaceAll(CFG.rpc, "[RPC]").slice(0, 450) : "Falha na RPC");
  process.exitCode = 1;
} finally { db.close(); }
