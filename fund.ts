import { LAMPORTS_PER_SOL } from "@solana/web3.js";
import { CFG, LIVE } from "./config.js";
import { lockWalletOperations } from "./db.js";
import { distributeFunding } from "./funding.js";
import { conn } from "./lib.js";
import { assertMainnet } from "./transfers.js";
import { loadFarm, loadFunding, requireMasterAddress } from "./wallet-store.js";

const unlock = lockWalletOperations();
try {
  requireMasterAddress();
  const funding = loadFunding();
  const farm = loadFarm(CFG.wallets);
  await assertMainnet(conn);
  await distributeFunding(conn, funding, farm.map((key) => key.publicKey), {
    live: LIVE,
    targetLamports: Math.round(CFG.fundPerWallet * LAMPORTS_PER_SOL),
    reserveLamports: Math.round(CFG.reserveTotal * LAMPORTS_PER_SOL),
    onQuote: (quote) => console.log(JSON.stringify({ mode: LIVE ? "live" : "preview", funding: funding.publicKey.toBase58(), ...quote })),
    onFinalized: (signature) => console.log(`Abastecimento finalizado ${signature}`),
  });
} finally {
  unlock();
}
