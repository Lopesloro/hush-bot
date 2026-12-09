import { Keypair } from "@solana/web3.js";
import { getAssociatedTokenAddress } from "@solana/spl-token";
import { CFG, LIVE } from "./config.js";
import { conn, loadFarm, sleep, rand, randInt, chance, log } from "./lib.js";
import { buy, sell, MINT } from "./pump.js";
import { record } from "./risk.js";

const farm = loadFarm(CFG.wallets);
const busy = new Set<string>();
let spent = 0;
let running = true;

const stop = () => {
  running = false;
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

async function doBuy(w: Keypair) {
  const bal = (await conn.getBalance(w.publicKey)) / 1e9;
  if (bal < CFG.buyMin + CFG.feeReserve) {
    log(`skip saldo ${w.publicKey.toBase58().slice(0, 8)}`);
    return null;
  }
  const sol = Math.min(rand(CFG.buyMin, CFG.buyMax), bal - CFG.feeReserve);
  spent += sol;
  record(sol);
  const sig = await buy(w, sol);
  log(`BUY ${w.publicKey.toBase58().slice(0, 8)} ${sol.toFixed(4)} ${sig}`);
  return sol;
}

async function doSell(w: Keypair, pct: number) {
  const ata = await getAssociatedTokenAddress(MINT, w.publicKey);
  const b = await conn.getTokenAccountBalance(ata).catch(() => null);
  if (!b || !Number(b.value.amount)) return;
  const amount = BigInt(Math.floor(Number(b.value.amount) * pct));
  if (amount === 0n) return;
  const sig = await sell(w, amount);
  log(`SELL ${w.publicKey.toBase58().slice(0, 8)} ${(pct * 100).toFixed(0)}% ${sig}`);
}

async function round(w: Keypair) {
  const id = w.publicKey.toBase58();
  busy.add(id);
  try {
    for (let r = 0; r < CFG.roundsPerWallet && running; r++) {
      if (spent >= CFG.maxSpendSol) {
        log("teto atingido");
        running = false;
        break;
      }
      const solIn = await doBuy(w);
      if (!solIn) break;
      if (chance(CFG.skipSellChance)) {
        await sleep(rand(2000, 6000));
        continue;
      }
      await sleep(rand(CFG.holdMinMs, CFG.holdMaxMs));
      await doSell(w, rand(CFG.sellPctMin, CFG.sellPctMax));
      await sleep(rand(CFG.gapMinMs, CFG.gapMaxMs));
    }
  } catch (e: any) {
    log(`erro ${id.slice(0, 8)} ${e.message}`);
  } finally {
    busy.delete(id);
  }
}

log(`modo ${LIVE ? "LIVE" : "DRY"} | ${farm.length} carteiras | teto ${CFG.maxSpendSol}`);
while (running) {
  const w = farm[randInt(0, farm.length - 1)];
  if (busy.has(w.publicKey.toBase58())) {
    await sleep(300);
    continue;
  }
  round(w);
  await sleep(rand(CFG.gapMinMs, CFG.gapMaxMs));
}
while (busy.size) await sleep(1000);
log(`fim estimado ${spent.toFixed(4)} SOL`);
