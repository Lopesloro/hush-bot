import { db } from "./db.js";
import { conn } from "./lib.js";
import { curvePda } from "./pump.js";

export function start() {
  return conn.onLogs(
    curvePda(),
    async (l: any) => {
      if (l.err) return;
      const side = l.logs.some((x: string) => x.includes("Instruction: Buy"))
        ? "buy"
        : l.logs.some((x: string) => x.includes("Instruction: Sell"))
          ? "sell"
          : null;
      if (!side) return;
      const tx = await conn
        .getParsedTransaction(l.signature, { maxSupportedTransactionVersion: 0 })
        .catch(() => null);
      if (!tx) return;
      const payer = tx.transaction.message.accountKeys[0].pubkey.toBase58();
      const own = db.prepare("SELECT label FROM wallets WHERE pubkey=?").get(payer) as any;
      db.prepare("INSERT OR IGNORE INTO txs VALUES(?,?,?,?,?,?,?,?,?)").run(
        l.signature,
        payer,
        side,
        0,
        "0",
        l.context?.slot ?? 0,
        Date.now(),
        own ? own.label : "ext",
        own ? 1 : 0
      );
    },
    "confirmed"
  );
}

export function stats(windowMs = 3_600_000) {
  const since = Date.now() - windowMs;
  const r = db.prepare("SELECT own, COUNT(*) n FROM txs WHERE ts > ? GROUP BY own").all(since) as any[];
  const fake = r.find((x) => x.own === 1)?.n ?? 0;
  const real = r.find((x) => x.own === 0)?.n ?? 0;
  return { fake, real, ratio: real ? fake / real : Infinity };
}
