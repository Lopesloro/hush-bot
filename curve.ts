import { db } from "./db.js";
import { conn, log, sleep } from "./lib.js";
import { curvePda } from "./pump.js";

const SUPPLY = 1_000_000_000;
let timer: NodeJS.Timeout | null = null;

export function decode(data: Buffer) {
  const vTok = Number(data.readBigUInt64LE(8)) / 1e6;
  const vSol = Number(data.readBigUInt64LE(16)) / 1e9;
  const realTok = Number(data.readBigUInt64LE(24)) / 1e6;
  return { vTok, vSol, realTok, complete: data[48] === 1, price: vSol / vTok };
}

export function start(ms = 3000) {
  timer = setInterval(async () => {
    try {
      const acc = await conn.getAccountInfo(curvePda());
      if (!acc) return;
      const c = decode(acc.data);
      if (c.complete) {
        log("MIGRADO");
        stop();
        return;
      }
      db.prepare("INSERT INTO snaps VALUES(?,?,?,?,?,?)").run(
        Date.now(),
        c.price,
        c.price * SUPPLY,
        (SUPPLY - c.realTok) / SUPPLY,
        c.vSol.toFixed(9),
        c.vTok.toFixed(6)
      );
    } catch (e: any) {
      log(`curve err ${e.message}`);
    }
  }, ms);
}

export const stop = () => {
  if (timer) clearInterval(timer);
};

export const latest = () => db.prepare("SELECT * FROM snaps ORDER BY ts DESC LIMIT 1").get() as any;
export const history = (since: number) => db.prepare("SELECT * FROM snaps WHERE ts > ? ORDER BY ts").all(since);
