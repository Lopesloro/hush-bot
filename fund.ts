import { CFG, LIVE } from "./config.js";
import { lockWalletOperations } from "./db.js";
import { balances, fundAll, fundPlan, fundingAddress } from "./engine.js";

const unlock = lockWalletOperations();
try {
  const result = LIVE ? await fundAll(CFG.fundPerWallet) : await fundPlan(CFG.fundPerWallet);
  console.log(JSON.stringify({ mode: LIVE ? "live" : "preview", master: fundingAddress().toBase58(), ...result }));
} finally {
  try { await balances(); } finally { unlock(); }
}
