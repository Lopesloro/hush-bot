import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";
import { createCloseAccountInstruction, getAssociatedTokenAddress } from "@solana/spl-token";
import bs58 from "bs58";
import { conn, sleep } from "./lib.js";
import { requireMint, sell } from "./pump.js";
import { prepareTransaction, submitTransaction } from "./transfers.js";
import { loadFunding, listWallets, requireMasterAddress, walletSecret } from "./wallet-store.js";

const RENT = 2_039_280;

export type Balance = { pubkey: string; sol: number };

export const operational = () =>
  listWallets().filter((w: any) => w.label === "bot").map((w: any) => w.pubkey as string);

const keyOf = (pubkey: string) => Keypair.fromSecretKey(bs58.decode(walletSecret(pubkey)));

export async function balances() {
  const all = operational();
  const rows: Balance[] = [];
  for (let i = 0; i < all.length; i += 100) {
    const infos = await conn.getMultipleAccountsInfo(
      all.slice(i, i + 100).map((k) => new PublicKey(k)), "finalized");
    infos.forEach((info, j) =>
      rows.push({ pubkey: all[i + j], sol: (info?.lamports ?? 0) / LAMPORTS_PER_SOL }));
  }
  return { rows, total: rows.reduce((s, r) => s + r.sol, 0) };
}

export async function sellRest(onTick?: (msg: string) => Promise<void> | void) {
  const mint = requireMint();
  const all = operational();
  let sold = 0;
  let failed = 0;
  for (const pubkey of all) {
    const w = keyOf(pubkey);
    const ata = await getAssociatedTokenAddress(mint, w.publicKey);
    const b = await conn.getTokenAccountBalance(ata).catch(() => null);
    if (!b || !Number(b.value.amount)) continue;
    try {
      await sell(w, BigInt(b.value.amount));
      sold++;
      if (onTick && sold % 5 === 0) await onTick(`${sold}/${all.length}`);
    } catch {
      failed++;
    }
    await sleep(400);
  }
  return { sold, failed };
}

export async function sweepToMaster(onTick?: (msg: string) => Promise<void> | void) {
  const mint = requireMint();
  const master = requireMasterAddress();
  const funding = loadFunding();
  const all = operational();
  let moved = 0;
  let failed = 0;
  let lamports = 0;

  for (const [i, pubkey] of all.entries()) {
    const w = keyOf(pubkey);
    const ixs = [];
    const ata = await getAssociatedTokenAddress(mint, w.publicKey);
    const closing = Boolean(await conn.getAccountInfo(ata));
    if (closing) ixs.push(createCloseAccountInstruction(ata, w.publicKey, w.publicKey));

    const bal = await conn.getBalance(w.publicKey);
    const amount = bal + (closing ? RENT : 0);
    if (amount > 5_000) {
      ixs.push(SystemProgram.transfer({ fromPubkey: w.publicKey, toPubkey: master, lamports: amount }));
    }
    if (!ixs.length) continue;

    try {
      const prepared = await prepareTransaction(conn, funding.publicKey, ixs);
      await submitTransaction(conn, prepared, w, funding,
        { operation: "sweep", destination: master, amount });
      moved++;
      lamports += amount;
      if (onTick && moved % 5 === 0) await onTick(`${moved}/${all.length}`);
    } catch {
      failed++;
    }
    await sleep(250);
  }
  return { moved, failed, sol: lamports / LAMPORTS_PER_SOL };
}
