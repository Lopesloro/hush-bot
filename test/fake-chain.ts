// Solana e pump.fun falsas, em memória. Usado pelo teste (tg-fake.ts) e pela demo no Telegram (tg-demo.ts).
// Importar só depois de RPC apontar para 127.0.0.1:9: nenhuma chamada sai para a rede.
import path from "node:path";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemInstruction, SystemProgram, Transaction } from "@solana/web3.js";
import { MINT_SIZE, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, getAssociatedTokenAddress } from "@solana/spl-token";
import bs58 from "bs58";

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

export const testProgram = process.env.HUSH_TEST_TOKEN_2022 === "1" ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
export const RENT = testProgram.equals(TOKEN_2022_PROGRAM_ID) ? 2_074_080 : 2_039_280;
export const RENT_MIN = 890_880;
export const FEE = 5_000;
export let networkCosts = 0;
export const PRICE = 30n; // tokens brutos por lamport
export const lam = new Map<string, number>();
export const tokens = new Map<string, bigint>();
export const statuses = new Map<string, any>();
export const failBuy = new Set<string>();
export const failSell = new Set<string>();
export const failSellOnce = new Set<string>();
export const delays = { buy: 2000, sell: 0 }; // tempo de rede simulado por operação, em ms

export const get = (k: string) => lam.get(k) ?? 0;
export function setLam(k: string, v: number) {
  if (v < 0) throw new Error(`saldo insuficiente em ${k.slice(0, 6)}`);
  if (v > 0 && v < RENT_MIN) throw new Error(`conta ${k.slice(0, 6)} ficaria abaixo do mínimo de rent (${v})`);
  lam.set(k, v);
}
function tokenData(amount: bigint) {
  const data = Buffer.alloc(165);
  data.writeBigUInt64LE(amount, 64);
  return data;
}
function account(s: string) {
  if (tokens.has(s)) return { lamports: RENT, data: tokenData(tokens.get(s)!) };
  return get(s) ? { lamports: get(s), data: Buffer.alloc(0) } : null;
}
const wait = (ms: number) => (ms ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

const { PriceRejectedError, TradeBlockedError } = await import("../transfers.js");
const { conn } = await import(path.join(repo, "lib.ts"));
const c = conn as any;
c.getGenesisHash = async () => "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
c.getMultipleAccountsInfo = async (ks: PublicKey[]) => ks.map((k) => account(k.toBase58()));
c.getBalance = async (k: PublicKey) => get(k.toBase58());
c.getMinimumBalanceForRentExemption = async (size: number) => (128 + size) * 6960;
c.getAccountInfo = async (k: PublicKey) => {
  if (!k.equals(ACTIVE)) return account(k.toBase58());
  const data = Buffer.alloc(MINT_SIZE);
  data[45] = 1; // Mint inicializado, sem extensões.
  return { data, owner: testProgram, lamports: RENT, executable: false };
};
c.getTokenAccountBalance = async (k: PublicKey) => {
  const t = tokens.get(k.toBase58());
  if (t === undefined) throw new Error("could not find account");
  return { value: { amount: t.toString() } };
};
c.getLatestBlockhash = async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1e9 });
c.getFeeForMessage = async () => ({ value: FEE });
c.getSignatureStatuses = async (keys: string[]) => ({ value: keys.map(s => statuses.get(s) ?? null) });
c.getBlockHeight = async () => 1;
c.confirmTransaction = async () => ({ value: { err: null } });
c.sendRawTransaction = async (raw: Buffer) => {
  const tx = Transaction.from(raw);
  if (!tx.verifySignatures()) throw new Error("assinatura inválida ou faltando");
  const already = bs58.encode(tx.signature!);
  if (statuses.has(already)) return already; // reenvio da mesma transação: a rede ignora
  const snapshot = new Map(lam), tsnap = new Map(tokens);
  try {
    setLam(tx.feePayer!.toBase58(), get(tx.feePayer!.toBase58()) - FEE);
    for (const ix of tx.instructions) {
      if (ix.programId.equals(ComputeBudgetProgram.programId)) continue;
      if (ix.programId.equals(SystemProgram.programId)) {
        const t = SystemInstruction.decodeTransfer(ix);
        const from = t.fromPubkey.toBase58(), to = t.toPubkey.toBase58();
        setLam(from, get(from) - Number(t.lamports));
        setLam(to, get(to) + Number(t.lamports));
      } else if (ix.programId.equals(testProgram)) {
        const acc = ix.keys[0].pubkey.toBase58(), dest = ix.keys[1].pubkey.toBase58();
        if ((tokens.get(acc) ?? -1n) !== 0n) throw new Error("close de conta com token (non-native account can only be closed if its balance is zero)");
        tokens.delete(acc);
        setLam(dest, get(dest) + RENT);
      } else throw new Error(`programa inesperado ${ix.programId.toBase58()}`);
    }
  } catch (e) {
    lam.clear(); snapshot.forEach((v, k) => lam.set(k, v));
    tokens.clear(); tsnap.forEach((v, k) => tokens.set(k, v));
    throw e;
  }
  const sig = bs58.encode(tx.signature!);
  networkCosts += FEE;
  statuses.set(sig, { confirmationStatus: "finalized", err: null, slot: 1, confirmations: null });
  return sig;
};

export const ACTIVE = process.env.HUSH_FAKE_ACTIVE ? new PublicKey(process.env.HUSH_FAKE_ACTIVE) : Keypair.generate().publicKey;
export const MIGRATED = process.env.HUSH_FAKE_MIGRATED ? new PublicKey(process.env.HUSH_FAKE_MIGRATED) : Keypair.generate().publicKey;
export const { chain, operational, fundingAddress } = await import(path.join(repo, "engine.ts"));

chain.curveStatus = async (m: PublicKey) =>
  m.equals(ACTIVE) ? "active" : m.equals(MIGRATED) ? "migrated" : "missing";
chain.buy = async (w: Keypair, sol: number, _slippage: number, program: PublicKey) => {
  if (!program.equals(testProgram)) throw new Error("Programa incorreto na compra");
  const me = w.publicKey.toBase58();
  await wait(delays.buy);
  if (failBuy.has(me)) throw new PriceRejectedError("slippage excedido (falso)");
  const ata = (await getAssociatedTokenAddress(ACTIVE, w.publicKey, false, testProgram)).toBase58();
  const cost = Math.floor(sol * 1e9) + FEE + (tokens.has(ata) ? 0 : RENT);
  setLam(me, get(me) - cost);
  tokens.set(ata, (tokens.get(ata) ?? 0n) + BigInt(Math.floor(sol * 1e9)) * PRICE);
  networkCosts += FEE;
  return "fake-buy";
};
chain.sell = async (w: Keypair, amount: bigint, _slippage: number, program: PublicKey) => {
  if (!program.equals(testProgram)) throw new Error("Programa incorreto na venda");
  const me = w.publicKey.toBase58();
  await wait(delays.sell);
  if (failSell.has(me)) throw new TradeBlockedError("curva ocupada (falso)");
  if (failSellOnce.delete(me)) throw new PriceRejectedError("slippage na venda (falso)");
  const ata = (await getAssociatedTokenAddress(ACTIVE, w.publicKey, false, testProgram)).toBase58();
  const held = tokens.get(ata) ?? 0n;
  if (amount > held) throw new Error("venda maior que o saldo");
  tokens.set(ata, held - amount);
  setLam(me, get(me) + Number(amount / PRICE) - FEE);
  networkCosts += FEE;
  return "fake-sell";
};
