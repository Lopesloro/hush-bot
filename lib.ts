import { rpcTransport } from "./rpc-transport.js";
import { Keypair, Connection, ComputeBudgetProgram, type Transaction, type TransactionInstruction } from "@solana/web3.js";
import fs from "fs";
import bs58 from "bs58";
import { CFG, LIVE } from "./config.js";
import { Transaction as Tx } from "@solana/web3.js";
import { type TradeBatch, assertMainnet, prepareTransaction, submitFast, submitTransaction } from "./transfers.js";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const rand = (a: number, b: number) => a + Math.random() * (b - a);
export const randInt = (a: number, b: number) => Math.floor(rand(a, b + 1));
export const chance = (p: number) => Math.random() < p;

export function requireUrl(value: string, name: string) {
  const url = value.trim();
  if (!/^https?:\/\//i.test(url)) throw new Error(`${name} deve comecar com http:// ou https://`);
  return url;
}

const rpcUrl = requireUrl(CFG.rpc, "RPC");
export const publicRpc = new URL(rpcUrl).hostname === "api.mainnet-beta.solana.com";
export const conn = new Connection(rpcUrl, {
  commitment: "confirmed",
  disableRetryOnRateLimit: true,
  fetch: rpcTransport(publicRpc),
});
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

// Reutilizar o blockhash por até cinco segundos entre ordens.
let hashCache: { at: number; value: Promise<{ blockhash: string; lastValidBlockHeight: number }> } | null = null;
export function recentHash() {
  if (!hashCache || Date.now() - hashCache.at > 5_000) {
    const value = conn.getLatestBlockhash("confirmed");
    hashCache = { at: Date.now(), value };
    value.catch(() => { hashCache = null; });
  }
  return hashCache.value;
}

// A venda usa orçamento fixo, preflight e confirmação finalizada em submitFast.
export async function sendFast(w: Keypair, ix: (TransactionInstruction | Transaction)[], signal?: AbortSignal, batch?: TradeBatch): Promise<string> {
  if (!LIVE) return "dry";
  const { blockhash, lastValidBlockHeight } = await recentHash();
  const tx = new Tx({ feePayer: w.publicKey, blockhash, lastValidBlockHeight }).add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: CFG.fastCu }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: CFG.fastPriorityMicroLamports }),
    ...ix.flatMap((item) => "instructions" in item ? item.instructions : [item]),
  );
  const fee = 5_000 + Math.ceil((CFG.fastCu * CFG.fastPriorityMicroLamports) / 1_000_000);
  signal?.throwIfAborted();
  return submitFast(conn, tx, w, { operation: "sell", fee, batch });
}

export async function send(w: Keypair, ix: (TransactionInstruction | Transaction)[], units = randInt(CFG.cuMin, CFG.cuMax), signal?: AbortSignal, batch?: TradeBatch): Promise<string> {
  if (!LIVE) return "dry";
  // O engine valida a rede na abertura de cada lote.
  if (!batch) await assertMainnet(conn);
  const instructions = [
    ComputeBudgetProgram.setComputeUnitLimit({ units }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: randInt(CFG.feeMin, CFG.feeMax) }),
    ...ix.flatMap((item) => "instructions" in item ? item.instructions : [item]),
  ];
  const prepared = await prepareTransaction(conn, w.publicKey, instructions, batch ? await recentHash() : undefined);
  signal?.throwIfAborted();
  return submitTransaction(conn, prepared, w, w, { operation: batch ? "buy" : "operation", batch });
}
