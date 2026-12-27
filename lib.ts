import { Keypair, Connection, ComputeBudgetProgram, type Transaction, type TransactionInstruction } from "@solana/web3.js";
import fs from "fs";
import bs58 from "bs58";
import { CFG, LIVE } from "./config.js";
import { Transaction as Tx } from "@solana/web3.js";
import { assertMainnet, prepareTransaction, submitFast, submitTransaction } from "./transfers.js";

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
const nextRead = new Map<string, number>();
export const conn = new Connection(rpcUrl, {
  commitment: "confirmed",
  // Na RPC pública, espaçar leituras por método. Não enfileirar envios assinados.
  fetch: publicRpc ? async (url, init) => {
    const method = typeof init?.body === "string" ? JSON.parse(init.body).method : undefined;
    const gap = method === "getTokenAccountsByOwner" ? 1100
      : ["getMultipleAccounts", "getLatestBlockhash", "getFeeForMessage", "getGenesisHash", "getBalance"].includes(method) ? 350 : 0;
    if (gap) {
      const now = Date.now();
      const start = Math.max(now, nextRead.get(method) ?? 0);
      nextRead.set(method, start + gap);
      if (start > now) await sleep(start - now);
    }
    return fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  } : undefined,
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

// Blockhash compartilhado por 5 s: 40 vendas ao mesmo tempo fazem 1 chamada, não 40.
let hashCache: { at: number; value: Promise<{ blockhash: string; lastValidBlockHeight: number }> } | null = null;
function recentHash() {
  if (!hashCache || Date.now() - hashCache.at > 5_000) {
    const value = conn.getLatestBlockhash("confirmed");
    hashCache = { at: Date.now(), value };
    value.catch(() => { hashCache = null; });
  }
  return hashCache.value;
}

// A venda usa orçamento fixo, preflight e confirmação finalizada em submitFast.
export async function sendFast(w: Keypair, ix: (TransactionInstruction | Transaction)[]): Promise<string> {
  if (!LIVE) return "dry";
  const { blockhash, lastValidBlockHeight } = await recentHash();
  const tx = new Tx({ feePayer: w.publicKey, blockhash, lastValidBlockHeight }).add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: CFG.fastCu }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: CFG.fastPriorityMicroLamports }),
    ...ix.flatMap((item) => "instructions" in item ? item.instructions : [item]),
  );
  const fee = 5_000 + Math.ceil((CFG.fastCu * CFG.fastPriorityMicroLamports) / 1_000_000);
  return submitFast(conn, tx, w, { operation: "sell", fee });
}

export async function send(w: Keypair, ix: (TransactionInstruction | Transaction)[], units = randInt(CFG.cuMin, CFG.cuMax)): Promise<string> {
  if (!LIVE) return "dry";
  await assertMainnet(conn);
  const prepared = await prepareTransaction(conn, w.publicKey, [
    ComputeBudgetProgram.setComputeUnitLimit({ units }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: randInt(CFG.feeMin, CFG.feeMax) }),
    ...ix.flatMap((item) => "instructions" in item ? item.instructions : [item]),
  ]);
  return submitTransaction(conn, prepared, w, w, { operation: "operation" });
}
