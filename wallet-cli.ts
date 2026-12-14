import { CFG } from "./config.js";
import { lockWalletOperations } from "./db.js";
import { configureMaster, listWallets, loadFarm, loadFunding, requireMasterAddress, walletSecret } from "./wallet-store.js";

const [command = "list", address] = process.argv.slice(2);
try {
  if (command === "export" && address) {
    if (!process.stdout.isTTY) throw new Error("Abra um terminal local para exportar a chave");
    console.log(walletSecret(address));
  } else if (command === "init" && address) {
    const unlock = lockWalletOperations();
    try {
      const master = configureMaster(address);
      const farm = loadFarm(CFG.wallets);
      const funding = loadFunding();
      console.log(JSON.stringify({ master: master.toBase58(), funding: funding.publicKey.toBase58(), operational: farm.length }));
    } finally {
      unlock();
    }
  } else if (command === "list") {
    console.log(JSON.stringify({ master: requireMasterAddress().toBase58(), wallets: listWallets() }, null, 2));
  } else {
    throw new Error("Use wallets -- init ENDEREÇO, wallets -- list ou wallets -- export ENDEREÇO");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
