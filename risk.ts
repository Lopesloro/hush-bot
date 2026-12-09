import { db } from "./db.js";
import { latest } from "./curve.js";
import { depth } from "./liq.js";
import { stats } from "./txmon.js";
import { CFG } from "./config.js";
import { log } from "./lib.js";

const cost = { sol: 0, since: Date.now() };

export function record(sol: number) {
  cost.sol += sol;
  if (cost.sol >= CFG.maxSpendSol) log("KILL: teto");
}

export function pnl() {
  const s = latest();
  const rows = db
    .prepare(
      `SELECT w.label, COUNT(*) n, SUM(CASE WHEN t.side='buy' THEN t.sol ELSE -t.sol END) net
       FROM txs t JOIN wallets w ON w.pubkey=t.wallet WHERE t.own=1 GROUP BY w.label`
    )
    .all() as any[];
  return { price: s?.price ?? 0, mcap: s?.mcap ?? 0, progress: s?.progress ?? 0, rows };
}

export function burn() {
  const min = (Date.now() - cost.since) / 60000;
  return { sol: cost.sol, perMin: cost.sol / Math.max(min, 0.01) };
}

export async function snapshot() {
  return { ...pnl(), burn: burn(), ratio: stats(600_000), depth: await depth().catch(() => null) };
}

export function check(masterBal: number) {
  if (masterBal < CFG.reserveTotal) throw new Error("reserva rompida");
  if (burn().perMin > CFG.maxBurnPerMin) log("KILL: burn");
}
