import { SystemProgram, LAMPORTS_PER_SOL, Transaction } from "@solana/web3.js";
import { CFG } from "./config.js";
import { conn, master, loadFarm, send, sleep, rand, log } from "./lib.js";

const farm = loadFarm(CFG.wallets);
const total = farm.length * CFG.fundPerWallet;
const bal = (await conn.getBalance(master.publicKey)) / LAMPORTS_PER_SOL;
log(`master ${bal.toFixed(3)} SOL | necessario ${total.toFixed(3)}`);
if (bal < total + 0.05) {
  console.error("saldo insuficiente");
  process.exit(1);
}

for (let i = 0; i < farm.length; i += 5) {
  const tx = new Transaction();
  for (const k of farm.slice(i, i + 5)) {
    tx.add(
      SystemProgram.transfer({
        fromPubkey: master.publicKey,
        toPubkey: k.publicKey,
        lamports: Math.round(rand(CFG.fundPerWallet * 0.75, CFG.fundPerWallet * 1.3) * LAMPORTS_PER_SOL),
      })
    );
  }
  await send(master, [tx]);
  log(`funding ${Math.min(i + 5, farm.length)}/${farm.length}`);
  await sleep(rand(500, 1800));
}
