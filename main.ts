import { serve, push } from "./dash.js";
import { start as monStart } from "./txmon.js";
import { start as curveStart } from "./curve.js";
import { check } from "./risk.js";
import { conn, master } from "./lib.js";
import { CFG } from "./config.js";

serve();
if (CFG.mint) {
  monStart();
  curveStart();
} else {
  console.error("MINT nao configurado");
}
if (!CFG.masterKey) console.error("MASTER_KEY nao configurada");
setInterval(push, 3000);
setInterval(async () => {
  if (!master) return;
  check((await conn.getBalance(master.publicKey)) / 1e9);
}, 15_000);
