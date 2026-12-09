import { serve, push } from "./dash.js";
import { start as monStart } from "./txmon.js";
import { start as curveStart } from "./curve.js";
import { check } from "./risk.js";
import { conn, master } from "./lib.js";

serve();
monStart();
curveStart();
setInterval(push, 3000);
setInterval(async () => check((await conn.getBalance(master.publicKey)) / 1e9), 15_000);
