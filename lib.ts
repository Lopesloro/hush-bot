import { Keypair, Connection, ComputeBudgetProgram, type Transaction, type TransactionInstruction } from "@solana/web3.js";
import fs from "fs";
import bs58 from "bs58";
import { CFG, LIVE } from "./config.js";
import { assertMainnet, prepareTransaction, submitTransaction } from "./transfers.js";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const rand = (a: number, b: number) => a + Math.random() * (b - a);
export const randInt = (a: number, b: number) => Math.floor(rand(a, b + 1));
export const chance = (p: number) => Math.random() < p;

export function requireUrl(value: string, name: string) {
  const url = value.trim();
  if (!/^https?:\/\//i.test(url)) throw new Error(`${name} deve comecar com http:// ou https://`);
  return url;
}

export const conn = new Connection(requireUrl(CFG.rpc, "RPC"), "confirmed");
export const master = CFG.masterKey
  ? Keypair.fromSecretKey(bs58.decode(CFG.masterKey))
  : null;

export function requireMaster() {
  if (!master) throw new Error("MASTER_KEY nao configurada");
  return master;
}

export function log(line: string) {
  const s = `${new Date().toISOString()} ${line}`;
  console.log(s);
  fs.appendFileSync("run.log", s + "\n");
}

export async function send(w: Keypair, ix: (TransactionInstruction | Transaction)[]): Promise<string> {
  if (!LIVE) return "dry";
  await assertMainnet(conn);
  const prepared = await prepareTransaction(conn, w.publicKey, [
    ComputeBudgetProgram.setComputeUnitLimit({ units: randInt(CFG.cuMin, CFG.cuMax) }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: randInt(CFG.feeMin, CFG.feeMax) }),
    ...ix.flatMap((item) => "instructions" in item ? item.instructions : [item]),
  ]);
  return submitTransaction(conn, prepared, w, w, { operation: "operation" });
}
