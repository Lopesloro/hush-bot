import { Keypair } from "@solana/web3.js";
import { getAssociatedTokenAddress } from "@solana/spl-token";
import { CFG, LIVE } from "./config.js";
import { conn, sleep, rand, randInt, chance, log } from "./lib.js";
import { buy, sell, mintTokenProgram, requireMint } from "./pump.js";
import { record } from "./risk.js";

import { lockWalletOperations } from "./db.js";
import { loadFarm, requireMasterAddress } from "./wallet-store.js";
import { assertMainnet, recoverTransfers } from "./transfers.js";
import { sweepAll } from "./wallets.js";
const active = new Set<Promise<void>>();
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
  const mint = requireMint();
  const program = await mintTokenProgram(mint);
  const ata = await getAssociatedTokenAddress(mint, w.publicKey, false, program);
  const b = await conn.getTokenAccountBalance(ata).catch(() => null);
  if (!b || !Number(b.value.amount)) return;
  const amount = BigInt(Math.floor(Number(b.value.amount) * pct));
  if (amount === 0n) return;
  const sig = await sell(w, amount, undefined, program);
  log(`SELL ${w.publicKey.toBase58().slice(0, 8)} ${(pct * 100).toFixed(0)}% ${sig}`);
}

async function round(w: Keypair) {
  const id = w.publicKey.toBase58();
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
  }
}

const unlock = lockWalletOperations();
try {
  const farm = loadFarm(CFG.wallets);
  if (LIVE) {
    requireMasterAddress();
    requireMint();
    await assertMainnet(conn);
    await recoverTransfers(conn);
  }
  log(`modo ${LIVE ? "LIVE" : "DRY"} | ${farm.length} carteiras | teto ${CFG.maxSpendSol}`);
  try {
    const queue = farm.slice();
    while (running && queue.length) {
      const index = randInt(0, queue.length - 1);
      const [wallet] = queue.splice(index, 1);
      const task = round(wallet);
      active.add(task);
      void task.then(() => active.delete(task), () => active.delete(task));
      if (queue.length) await sleep(rand(CFG.gapMinMs, CFG.gapMaxMs));
    }
  } finally {
    await Promise.allSettled(active);
    if (LIVE) await sweepAll(true);
  }
  log(`fim estimado ${spent.toFixed(4)} SOL`);
} finally {
  unlock();
}
