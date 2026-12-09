import { Keypair, Connection, Transaction, ComputeBudgetProgram } from "@solana/web3.js";
import fs from "fs";
import bs58 from "bs58";
import { CFG, LIVE } from "./config.js";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const rand = (a: number, b: number) => a + Math.random() * (b - a);
export const randInt = (a: number, b: number) => Math.floor(rand(a, b + 1));
export const chance = (p: number) => Math.random() < p;

export const conn = new Connection(CFG.rpc, "confirmed");
export const master = Keypair.fromSecretKey(bs58.decode(CFG.masterKey));

const FARM = "./wallets.json";

export function loadFarm(n: number): Keypair[] {
  if (fs.existsSync(FARM)) {
    return JSON.parse(fs.readFileSync(FARM, "utf8")).map((s: string) =>
      Keypair.fromSecretKey(bs58.decode(s))
    );
  }
  const ks = Array.from({ length: n }, () => Keypair.generate());
  fs.writeFileSync(FARM, JSON.stringify(ks.map((k) => bs58.encode(k.secretKey))));
  fs.chmodSync(FARM, 0o600);
  return ks;
}

export function log(line: string) {
  const s = `${new Date().toISOString()} ${line}`;
  console.log(s);
  fs.appendFileSync("run.log", s + "\n");
}

export async function send(w: Keypair, ix: any[]): Promise<string> {
  if (!LIVE) return "dry";
  for (let i = 0; i < CFG.retries; i++) {
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    const tx = new Transaction().add(
      ComputeBudgetProgram.setComputeUnitLimit({ units: randInt(CFG.cuMin, CFG.cuMax) }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: randInt(CFG.feeMin, CFG.feeMax) }),
      ...ix
    );
    tx.recentBlockhash = blockhash;
    tx.feePayer = w.publicKey;
    tx.sign(w);
    try {
      const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 0 });
      await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
      return sig;
    } catch (e: any) {
      if (i === CFG.retries - 1) throw e;
      await sleep(rand(800, 2200));
    }
  }
  return "fail";
}
