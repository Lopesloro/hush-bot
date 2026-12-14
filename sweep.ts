import { LIVE } from "./config.js";
import { lockWalletOperations } from "./db.js";
import { sweepAll } from "./wallets.js";

const unlock = lockWalletOperations();
try {
  await sweepAll(LIVE);
} finally {
  unlock();
}
