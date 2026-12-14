import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, type TransactionInstruction } from "@solana/web3.js";
import { createCloseAccountInstruction, getAssociatedTokenAddress, getAssociatedTokenAddressSync } from "@solana/spl-token";
import bs58 from "bs58";
import { conn, sleep } from "./lib.js";
import { buy, curveStatus, requireMint, sell } from "./pump.js";
import { CFG, LIVE } from "./config.js";
import { assertMainnet, prepareTransaction, recoverTransfers, submitTransaction } from "./transfers.js";
import { distributeFunding } from "./funding.js";
import { loadFarm, loadFunding, listWallets, requireMasterAddress, walletSecret } from "./wallet-store.js";

const RENT = 2_039_280;
const ATA_COST = RENT / LAMPORTS_PER_SOL;
const DUST = 5_000;

// Ponto único de acesso à pump.fun. O teste falso troca estas funções.
export const chain = { buy, sell, curveStatus };

export type Tick = (msg: string) => Promise<void> | void;
export type Balance = { pubkey: string; sol: number };

let stopRequested = false;
export const requestStop = () => { stopRequested = true; };
const stopped = () => stopRequested;

export const operational = () =>
  listWallets().filter((w: any) => w.label === "bot").map((w: any) => w.pubkey as string);

const keyOf = (pubkey: string) => Keypair.fromSecretKey(bs58.decode(walletSecret(pubkey)));
const errText = (e: any) => String(e?.message ?? e);

async function begin() {
  stopRequested = false;
  if (LIVE) await assertMainnet(conn);
}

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

async function tokenAmount(owner: PublicKey, mint: PublicKey) {
  const ata = await getAssociatedTokenAddress(mint, owner);
  const b = await conn.getTokenAccountBalance(ata).catch(() => null);
  return { ata, amount: b ? BigInt(b.value.amount) : 0n };
}

// Saldo de token de várias carteiras em 1 chamada por 100 (lê o u64 do offset 64 da conta SPL).
async function tokenBalances(mint: PublicKey, pubkeys: string[]) {
  const out = new Map<string, bigint>();
  for (let i = 0; i < pubkeys.length; i += 100) {
    const part = pubkeys.slice(i, i + 100);
    const infos = await conn.getMultipleAccountsInfo(
      part.map((p) => getAssociatedTokenAddressSync(mint, new PublicKey(p))), "confirmed");
    infos.forEach((info, j) =>
      out.set(part[j], info && info.data.length >= 72 ? info.data.readBigUInt64LE(64) : 0n));
  }
  return out;
}

export async function holdings() {
  const amounts = await tokenBalances(requireMint(), operational());
  let wallets = 0;
  let total = 0n;
  for (const amount of amounts.values()) if (amount > 0n) { wallets++; total += amount; }
  return { wallets, total };
}

// ---------- vender ----------

export async function sellPct(pct: number, onTick?: Tick) {
  if (!(pct > 0 && pct <= 1)) throw new Error("Percentual de venda inválido");
  const mint = requireMint();
  const t0 = Date.now();
  let todo = operational();
  let sold = 0, lastError = "";
  await begin();
  // Vende em paralelo (até CFG.sellConcurrency) e repete as que falharam, com saldo relido, até CFG.sellPasses vezes.
  // Venda parcial não repete: se a 1ª tentativa entrou mas deu erro na confirmação, repetir venderia duas vezes.
  const passes = pct >= 1 ? CFG.sellPasses : 1;
  for (let pass = 0; pass < passes && todo.length && !stopped(); pass++) {
    const failedNow: string[] = [];
    const amounts = await tokenBalances(mint, todo);
    todo = todo.filter((p) => (amounts.get(p) ?? 0n) > 0n);
    let next = 0;
    const worker = async () => {
      while (!stopped()) {
        const pubkey = todo[next++];
        if (!pubkey) return;
        const w = keyOf(pubkey);
        try {
          const held = amounts.get(pubkey) ?? 0n;
          const amount = pct >= 1 ? held : (held * BigInt(Math.round(pct * 10_000))) / 10_000n;
          if (amount <= 0n) continue;
          await chain.sell(w, amount, CFG.sellSlippagePct);
          sold++;
          if (onTick && sold % 10 === 0) await onTick(`vendidas ${sold}`);
        } catch (e) {
          failedNow.push(pubkey);
          lastError = errText(e);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CFG.sellConcurrency, todo.length) }, worker));
    todo = failedNow;
    if (todo.length && pass + 1 < passes) await sleep(800);
  }
  return { sold, failed: todo.length, lastError: todo.length ? lastError : "", stopped: stopped(), seconds: (Date.now() - t0) / 1000 };
}

export const sellRest = (onTick?: Tick) => sellPct(1, onTick);

// ---------- comprar ----------

export async function buyPlan(sol: number) {
  const mint = requireMint();
  const { rows } = await balances();
  const ready: string[] = [];
  for (const r of rows) {
    const ata = await getAssociatedTokenAddress(mint, new PublicKey(r.pubkey));
    const needsAta = !(await conn.getAccountInfo(ata));
    if (r.sol >= sol * (1 + CFG.buySlippagePct / 100) + CFG.feeReserve + (needsAta ? ATA_COST : 0)) ready.push(r.pubkey);
  }
  return { ready, skipped: rows.length - ready.length, total: ready.length * sol };
}

export async function buyAll(sol: number, onTick?: Tick) {
  const { ready, skipped } = await buyPlan(sol);
  let bought = 0, failed = 0, lastError = "";
  await begin();
  // Compras em paralelo: até CFG.buyConcurrency ao mesmo tempo, para as 40 caberem em ~1 minuto.
  // Cada compra usa o estado da curva de quando começou; buySlippagePct cobre o preço que as outras empurram.
  let next = 0;
  const worker = async () => {
    while (!stopped()) {
      const pubkey = ready[next++];
      if (!pubkey) return;
      try {
        await chain.buy(keyOf(pubkey), sol, CFG.buySlippagePct);
        bought++;
        if (onTick && bought % 10 === 0) await onTick(`compradas ${bought}/${ready.length}`);
      } catch (e) {
        failed++;
        lastError = errText(e);
      }
      await sleep(150);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CFG.buyConcurrency, ready.length) }, worker));
  return { bought, failed, skipped, sol: bought * sol, lastError, stopped: stopped() };
}

// ---------- sacar ----------

async function sweepOne(w: Keypair, mint: PublicKey | null, master: PublicKey, funding: Keypair) {
  const ixs: TransactionInstruction[] = [];
  let lamports = 0;
  let tokensLeft = false;
  if (mint) {
    const { ata, amount } = await tokenAmount(w.publicKey, mint);
    const info = await conn.getAccountInfo(ata);
    if (info && amount === 0n) {
      ixs.push(createCloseAccountInstruction(ata, w.publicKey, w.publicKey));
      lamports += info.lamports;
    } else if (amount > 0n) {
      tokensLeft = true;
    }
  }
  lamports += await conn.getBalance(w.publicKey);
  // Carteira que ainda tem token guarda o SOL da taxa para conseguir vender depois.
  if (tokensLeft) lamports -= Math.round(CFG.feeReserve * LAMPORTS_PER_SOL);
  if (lamports <= DUST) return { lamports: 0, tokensLeft, sent: false };
  ixs.push(SystemProgram.transfer({ fromPubkey: w.publicKey, toPubkey: master, lamports }));
  if (LIVE) {
    const prepared = await prepareTransaction(conn, funding.publicKey, ixs);
    await submitTransaction(conn, prepared, w, funding, { operation: "sweep", destination: master, amount: lamports });
  }
  return { lamports, tokensLeft, sent: true };
}

export async function sweepToMaster(onTick?: Tick, includeFunding = false) {
  let mint: PublicKey | null = null;
  try { mint = requireMint(); } catch {}
  const master = requireMasterAddress();
  const funding = loadFunding();
  let moved = 0, failed = 0, lamports = 0, tokensLeft = 0, lastError = "";
  await begin();
  if (LIVE) await recoverTransfers(conn);

  for (const pubkey of operational()) {
    if (stopped()) break;
    try {
      const r = await sweepOne(keyOf(pubkey), mint, master, funding);
      if (r.tokensLeft) tokensLeft++;
      if (!r.sent) continue;
      moved++;
      lamports += r.lamports;
      if (onTick && moved % 5 === 0) await onTick(`recolhidas ${moved}`);
    } catch (e) {
      failed++;
      lastError = errText(e);
    }
    await sleep(250);
  }

  if (includeFunding && !stopped()) {
    try {
      const bal = await conn.getBalance(funding.publicKey);
      const probe = await prepareTransaction(conn, funding.publicKey,
        [SystemProgram.transfer({ fromPubkey: funding.publicKey, toPubkey: master, lamports: Math.max(bal, 1) })]);
      const amount = bal - probe.fee;
      if (amount > DUST) {
        if (LIVE) {
          const tx = await prepareTransaction(conn, funding.publicKey,
            [SystemProgram.transfer({ fromPubkey: funding.publicKey, toPubkey: master, lamports: amount })]);
          await submitTransaction(conn, tx, funding, funding, { operation: "sweep", destination: master, amount });
        }
        moved++;
        lamports += amount;
      }
    } catch (e) {
      failed++;
      lastError = errText(e);
    }
  }
  return { moved, failed, sol: lamports / LAMPORTS_PER_SOL, tokensLeft, lastError, stopped: stopped() };
}

// ---------- abastecer ----------

export const fundingAddress = () => loadFunding().publicKey;

export async function fundingBalance() {
  return (await conn.getBalance(fundingAddress(), "finalized")) / LAMPORTS_PER_SOL;
}

type FundQuote = { balance: number; deficit: number; fee: number; reserve: number };

async function runFunding(perWallet: number, live: boolean) {
  const funding = loadFunding();
  const farm = loadFarm(CFG.wallets).map((k) => k.publicKey);
  let quote: FundQuote = { balance: 0, deficit: 0, fee: 0, reserve: 0 };
  const signatures: string[] = [];
  if (live) await begin();
  await distributeFunding(conn, funding, farm, {
    live,
    targetLamports: Math.round(perWallet * LAMPORTS_PER_SOL),
    reserveLamports: Math.round(CFG.reserveTotal * LAMPORTS_PER_SOL),
    onQuote: (q) => { quote = q; },
    onFinalized: (sig) => { signatures.push(sig); },
  });
  const sol = (n: number) => n / LAMPORTS_PER_SOL;
  return {
    wallets: farm.length,
    balance: sol(quote.balance),
    deficit: sol(quote.deficit),
    fee: sol(quote.fee),
    reserve: sol(quote.reserve),
    enough: quote.balance >= quote.deficit + quote.fee + quote.reserve,
    signatures,
  };
}

export const fundPlan = (perWallet: number) => runFunding(perWallet, false);
export const fundAll = (perWallet: number) => runFunding(perWallet, LIVE);
