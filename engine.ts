import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, type TransactionInstruction } from "@solana/web3.js";
import { ACCOUNT_SIZE, ExtensionType, getAccountLen, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, createCloseAccountInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import bs58 from "bs58";
import { conn, sleep, requireMaster, publicRpc } from "./lib.js";
import { buy, curveStatus, mintTokenProgram, requireMint, sell } from "./pump.js";
import { CFG, LIVE } from "./config.js";
import { PriceRejectedError, TradeBlockedError, assertMainnet, hasPendingTransfer, prepareTransaction, refreshPendingTransfers, submitTransaction } from "./transfers.js";
import { db } from "./db.js";
import { distributeFunding } from "./funding.js";
import { loadFarm, getSetting, setSetting, listWallets, requireMasterAddress, walletSecret } from "./wallet-store.js";

const DUST = 5_000;

// Ponto único de acesso à pump.fun. O teste falso troca estas funções.
export const chain = { buy, sell, curveStatus };

export type Tick = (msg: string) => Promise<void> | void;
export type Balance = { pubkey: string; sol: number };

let walletLimit: number | undefined;
export function setWalletLimit(limit: number | undefined) {
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error("--limit exige um inteiro positivo");
  walletLimit = limit;
}
export const operational = () =>
  listWallets().filter((w: any) => w.label === "bot").slice(0, walletLimit).map((w: any) => w.pubkey as string);

const keyOf = (pubkey: string) => Keypair.fromSecretKey(bs58.decode(walletSecret(pubkey)));
const errText = (e: any) => String(e?.message ?? e);

async function begin() {
  if (LIVE) await assertMainnet(conn);
}

export async function balances() {
  await assertMainnet(conn);
  const master = requireMasterAddress().toBase58();
  const all = [...new Set([...listWallets().map((w: any) => String(w.pubkey)), master])];
  const observed = new Map<string, number>();
  const started = Date.now();
  for (let i = 0; i < all.length; i += 100) {
    const keys = all.slice(i, i + 100);
    const infos = await conn.getMultipleAccountsInfo(keys.map(k => new PublicKey(k)), "finalized");
    if (infos.length !== keys.length) throw new Error("Leitura de saldos incompleta");
    infos.forEach((info, j) => observed.set(keys[j], info?.lamports ?? 0));
  }
  db.transaction(() => {
    if (Number(getSetting("sol_snapshot_started") ?? 0) > started) return;
    const update = db.prepare("UPDATE wallets SET sol=? WHERE pubkey=?");
    for (const [key, lamports] of observed) update.run(lamports / LAMPORTS_PER_SOL, key);
    setSetting("master_balance_lamports", String(observed.get(master)));
    setSetting("sol_snapshot_started", String(started));
    setSetting("sol_snapshot_at", new Date().toISOString());
  }).immediate();
  const rows: Balance[] = operational().map(pubkey => ({ pubkey, sol: observed.get(pubkey)! / LAMPORTS_PER_SOL }));
  return { rows, total: rows.reduce((s, r) => s + r.sol, 0) };
}

async function tokenPosition(mint: PublicKey, owner: PublicKey, program: PublicKey) {
  const ata = getAssociatedTokenAddressSync(mint, owner, false, program);
  const accounts = await conn.getTokenAccountsByOwner(owner, { mint }, "finalized");
  let total = 0n, blocked = false;
  for (const { pubkey, account } of accounts.value) {
    const amount = account.data.readBigUInt64LE(64);
    total += amount;
    if (amount > 0n && (!pubkey.equals(ata) || !account.owner.equals(program) || account.data[108] !== 1)) blocked = true;
  }
  return { total, blocked };
}

// Visão rápida para o painel. A conciliação de vendas usa holdings(),
// que também procura saldos fora das contas associadas.
export async function associatedHoldings() {
  const mint = requireMint();
  const program = await mintTokenProgram(mint);
  const keys = operational().map(key =>
    getAssociatedTokenAddressSync(mint, new PublicKey(key), false, program));
  let wallets = 0;
  for (let i = 0; i < keys.length; i += 100) {
    const batch = keys.slice(i, i + 100);
    const accounts = await conn.getMultipleAccountsInfo(batch, "finalized");
    if (accounts.length !== batch.length) throw new Error("Leitura de posições incompleta");
    for (const account of accounts) {
      if (account && account.data.readBigUInt64LE(64) > 0n) wallets++;
    }
  }
  return { wallets };
}

export async function holdings() {
  const mint = requireMint(), addresses = operational();
  const program = await mintTokenProgram(mint);
  let wallets = 0, total = 0n;
  for (let i = 0; i < addresses.length; i += 5) {
    const positions = await Promise.all(addresses.slice(i, i + 5).map(key => tokenPosition(mint, new PublicKey(key), program)));
    for (const position of positions) {
      if (position.total > 0n) wallets++;
      total += position.total;
    }
  }
  return { wallets, total };
}

async function checkCurve(mint: PublicKey) {
  const status = await chain.curveStatus(mint);
  if (status !== "active") throw new TradeBlockedError(`Curva indisponível para operar (${status}).`);
}

// ---------- vender ----------

function slippage(attempt: number, ceiling: number) {
  return Math.min(ceiling, CFG.slippageStartPct + CFG.slippageStepPct * attempt);
}

function networkFee(units: number, microLamports: number) {
  return 5_000 + Math.ceil(units * microLamports / 1_000_000);
}

function buyReserve(ceiling: number) {
  const buyAttempts = 1 + Math.max(0, Math.ceil((ceiling - CFG.slippageStartPct) / CFG.slippageStepPct));
  const fees = buyAttempts * networkFee(CFG.cuMax, CFG.feeMax)
    + CFG.sellPasses * networkFee(CFG.fastCu, CFG.fastPriorityMicroLamports);
  return Math.ceil(CFG.feeReserve * LAMPORTS_PER_SOL)
    + Math.ceil(fees * (100 + CFG.networkFeeMarginPct) / 100);
}

export async function sellPct(pct: number, onTick?: Tick, signal?: AbortSignal) {
  if (!(pct > 0 && pct <= 1)) throw new Error("Percentual de venda inválido");
  const mint = requireMint();
  const start = Date.now();
  let todo = operational();
  const pending: string[] = [];
  let sold = 0, skipped = 0, lastError = "";
  await begin();
  await checkCurve(mint);
  const program = await mintTokenProgram(mint);
  const attempts = pct === 1 ? CFG.sellPasses : 1;
  for (let attempt = 0; attempt < attempts && todo.length && !signal?.aborted; attempt++) {
    const retry: string[] = [];
    let next = 0;
    const worker = async () => {
      while (!signal?.aborted && next < todo.length) {
        const address = todo[next++];
        try {
          if (LIVE && await refreshPendingTransfers(conn, address)) throw new Error("Assinatura pendente de reconciliação");
          const wallet = keyOf(address);
          const { total: held, blocked } = await tokenPosition(mint, wallet.publicKey, program);
          if (blocked) throw new TradeBlockedError("Token em conta não associada, congelada ou incompatível");
          const amount = held * BigInt(Math.round(pct * 10_000)) / 10_000n;
          if (!amount) { skipped++; continue; }
          if (signal?.aborted) { pending.push(address); continue; }
          if (await conn.getBalance(wallet.publicKey, "confirmed") < networkFee(CFG.fastCu, CFG.fastPriorityMicroLamports)) {
            pending.push(address);
            lastError = "SOL insuficiente para a taxa da venda";
            continue;
          }
          if (signal?.aborted) { pending.push(address); continue; }
          await chain.sell(wallet, amount, slippage(attempt, CFG.slippageSellPct ?? CFG.slippagePct), program);
          if (LIVE && pct === 1) {
            // Uma ordem já finalizada jamais deve ser repetida por falha de leitura.
            try {
              if ((await tokenPosition(mint, wallet.publicKey, program)).total > 0n) {
                throw new Error("Ainda existe saldo do token após a venda finalizada");
              }
            } catch (error) {
              throw new TradeBlockedError(`Conferência da venda: ${errText(error)}`);
            }
          }
          sold++;
        } catch (e) {
          lastError = errText(e);
          if (e instanceof TradeBlockedError || (LIVE && hasPendingTransfer(address))) pending.push(address);
          else retry.push(address);
          continue;
        }
        if (onTick && sold % 10 === 0) await onTick(`vendidas ${sold}`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(publicRpc ? 2 : CFG.sellConcurrency, todo.length) }, worker));
    pending.push(...todo.slice(next));
    todo = retry;
    if (todo.length && attempt + 1 < attempts && !signal?.aborted) await sleep(Math.min(6000, 800 * 2 ** attempt));
  }
  pending.push(...todo);
  return { sold, skipped, pending, failed: pending.length, lastError, stopped: !!signal?.aborted, seconds: (Date.now() - start) / 1000 };
}

export const sellRest = (onTick?: Tick, signal?: AbortSignal) => sellPct(1, onTick, signal);

// ---------- comprar ----------

export async function buyAll(fixedSol?: number, onTick?: Tick, signal?: AbortSignal) {
  const mint = requireMint();
  await begin();
  await checkCurve(mint);
  const program = await mintTokenProgram(mint);
  const accountSize = program.equals(TOKEN_2022_PROGRAM_ID) ? getAccountLen([ExtensionType.ImmutableOwner]) : ACCOUNT_SIZE;
  const [rent, { rows }] = await Promise.all([conn.getMinimumBalanceForRentExemption(accountSize), balances()]);
  // Bloquear o lote inteiro antes de repetir as primeiras carteiras quando
  // uma compra anterior ainda tem resultado desconhecido.
  if (LIVE) {
    for (const { pubkey } of rows) {
      if (signal?.aborted) break;
      if (hasPendingTransfer(pubkey) && await refreshPendingTransfers(conn, pubkey)) {
        throw new Error("Assinatura pendente de reconciliação. Nenhuma nova compra enviada.");
      }
    }
  }
  const ceiling = CFG.slippageBuyPct ?? CFG.slippagePct;
  const budget = Math.floor(CFG.maxSpendSol * LAMPORTS_PER_SOL);
  const reserve = buyReserve(ceiling);
  const spendable = rows.map(row => Math.max(0, Math.round(row.sol * LAMPORTS_PER_SOL) - reserve));
  const total = spendable.reduce((sum, amount) => sum + amount, 0);
  let reserved = 0, next = 0, bought = 0, skipped = 0, failed = 0, spent = 0, lastError = "";
  let paused = false;
  // A próxima carteira só começa depois da conclusão da anterior.
  while (!signal?.aborted && next < rows.length) {
    const index = next++;
    const row = rows[index];
    let retain = false;
    let completed = false;
    let maximum = 0;
    try {
      if (LIVE && await refreshPendingTransfers(conn, row.pubkey)) throw new Error("Assinatura pendente de reconciliação");
      const wallet = keyOf(row.pubkey);
      const ata = getAssociatedTokenAddressSync(mint, wallet.publicKey, false, program);
      for (let attempt = 0; !signal?.aborted; attempt++) {
        const [account, tokenAccount] = await conn.getMultipleAccountsInfo([wallet.publicKey, ata], "confirmed");
        if (signal?.aborted) break;
        if (tokenAccount?.data[108] === 2) throw new TradeBlockedError("Conta de token congelada");
        const available = (account?.lamports ?? 0) - reserve - (tokenAccount ? 0 : rent);
        // Uma compra automática reparte o teto global se os saldos somados o excederem.
        let cap = budget - reserved + maximum;
        if (fixedSol === undefined && total > budget) cap = Math.min(cap, Math.floor(budget * (spendable[index] / total)));
        const amount = fixedSol === undefined
          ? Math.floor(Math.min(available, cap) * 100 / (100 + ceiling))
          : Math.round(fixedSol * LAMPORTS_PER_SOL);
        const required = Math.ceil(amount * (100 + ceiling) / 100);
        if (amount <= 0 || required > cap || required > available) { skipped++; break; }
        reserved += required - maximum;
        maximum = required;
        const tolerance = slippage(attempt, ceiling);
        try {
          await chain.buy(wallet, amount / LAMPORTS_PER_SOL, tolerance, program, signal);
          retain = true;
          spent += amount;
          bought++;
          completed = true;
          break;
        } catch (e) {
          if (!(e instanceof PriceRejectedError) || tolerance >= ceiling || hasPendingTransfer(row.pubkey)) throw e;
        }
      }
    } catch (e) {
      retain = hasPendingTransfer(row.pubkey);
      if (signal?.aborted && !retain && e === signal.reason) break;
      failed++;
      lastError = errText(e);
      if (retain || !(e instanceof PriceRejectedError || e instanceof TradeBlockedError)) {
        paused = true;
        break;
      }
    } finally {
      if (!retain) reserved -= maximum;
    }
    if (completed && bought % 10 === 0 && onTick) await onTick(`compradas ${bought}/${rows.length}`);
  }
  return { bought, skipped, failed, paused, unprocessed: rows.length - next, sol: spent / LAMPORTS_PER_SOL, lastError, stopped: !!signal?.aborted };
}

// ---------- sacar ----------

async function sweepOne(w: Keypair, master: PublicKey, signal?: AbortSignal) {
  if (w.publicKey.equals(master)) throw new Error("Master cadastrada como operacional");
  const ixs: TransactionInstruction[] = [];
  const balance = await conn.getBalance(w.publicKey, "finalized");
  let total = balance;
  for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    const { value } = await conn.getTokenAccountsByOwner(w.publicKey, { programId }, "finalized");
    for (const { pubkey, account } of value) {
      if (account.data.readBigUInt64LE(64) > 0n) return { amount: 0, tokensLeft: true };
      ixs.push(createCloseAccountInstruction(pubkey, w.publicKey, w.publicKey, [], programId));
      total += account.lamports;
    }
  }
  if (total < DUST) return { amount: 0, tokensLeft: false };
  const transfer = (lamports: number) => SystemProgram.transfer({ fromPubkey: w.publicKey, toPubkey: master, lamports });
  const prepared = await prepareTransaction(conn, w.publicKey, [...ixs, transfer(1)]);
  if (balance < prepared.fee) throw new Error("Saldo livre insuficiente para pagar a taxa");
  const amount = total - prepared.fee;
  if (amount < DUST || signal?.aborted) return { amount: 0, tokensLeft: false };
  prepared.tx.instructions[ixs.length] = transfer(amount);
  if (LIVE) await submitTransaction(conn, prepared, w, w, { operation: "sweep", destination: master, amount });
  return { amount, tokensLeft: false };
}

export async function sweepToMaster(onTick?: Tick, signal?: AbortSignal) {
  const master = requireMasterAddress();
  const wallets = operational();
  const pending: string[] = [];
  let moved = 0, lamports = 0, tokensLeft = 0, failed = 0, lastError = "";
  await begin();
  for (const address of wallets) {
    if (signal?.aborted) break;
    try {
      if (LIVE && await refreshPendingTransfers(conn, address)) throw new Error("Assinatura pendente de reconciliação");
      const r = await sweepOne(keyOf(address), master, signal);
      if (r.tokensLeft) { tokensLeft++; pending.push(address); }
      if (!r.amount) continue;
      moved++;
      lamports += r.amount;
      if (onTick && moved % 5 === 0) await onTick(`recolhidas ${moved}`);
    } catch (e) {
      pending.push(address);
      failed++;
      lastError = errText(e);
    }
  }
  return { moved, failed, sol: lamports / LAMPORTS_PER_SOL, tokensLeft, pending, lastError, stopped: !!signal?.aborted };
}

// ---------- abastecer ----------

export const fundingAddress = requireMasterAddress;

export async function fundingBalance() {
  return (await conn.getBalance(fundingAddress(), "finalized")) / LAMPORTS_PER_SOL;
}

type FundQuote = { balance: number; deficit: number; fee: number; reserve: number };

export type Split = FundQuote & {
  keys: string[]; perWallet: number; remaining: number; costBuffer: number; plan?: string;
};

export async function previewSplit(): Promise<Split> {
  await assertMainnet(conn);
  const keys = operational();
  if (!keys.length) throw new Error("Sem carteiras operacionais.");
  const plan = getSetting("active_master_distribution");
  const saved = plan ? Number(JSON.parse(JSON.parse(plan).spec)[1]) : undefined;
  const address = fundingAddress();
  if (hasPendingTransfer(address.toBase58()) && await refreshPendingTransfers(conn, address.toBase58())) {
    throw new Error("Transferência anterior pendente. Aguarde a reconciliação.");
  }
  let quote: FundQuote | undefined;
  await distributeFunding(conn, { publicKey: address }, keys.map(k => new PublicKey(k)), {
    live: false, equalCredits: true, targetLamports: saved ?? 1,
    reserveLamports: Math.round(CFG.reserveTotal * LAMPORTS_PER_SOL),
    onQuote(q) { quote = q; }, onFinalized() {},
  });
  if (!quote || !Number.isSafeInteger(quote.balance)) throw new Error("Saldo indisponível.");
  const { balance, fee, reserve } = quote;
  const perWallet = saved ?? Math.floor((balance - reserve - fee) / keys.length);
  const deficit = plan ? quote.deficit : perWallet * keys.length;
  const remaining = balance - deficit - fee;
  const rent = await conn.getMinimumBalanceForRentExemption(getAccountLen([ExtensionType.ImmutableOwner]));
  const costBuffer = buyReserve(CFG.slippageBuyPct) + rent + 5_000;
  if (plan && !deficit) throw new Error("Lotes já finalizados. Confira o saldo e conclua a retomada com o valor original em /abastecer.");
  if (!Number.isSafeInteger(perWallet) || perWallet <= costBuffer || remaining < reserve) {
    const minimum = reserve + fee + (saved ? deficit : (costBuffer + 1) * keys.length);
    throw new Error(`Saldo insuficiente para dividir. Parcela estimada: ${(Math.max(0, perWallet) / 1e9).toFixed(9)} SOL. Custos e reserva por carteira: ${(costBuffer / 1e9).toFixed(9)} SOL. Piso técnico na master: ${(minimum / 1e9).toFixed(9)} SOL. Nenhum envio.`);
  }
  if (perWallet > 500_000_000) throw new Error("Divisão acima do limite de 0,5 SOL por carteira.");
  return { keys, plan, balance, fee, reserve, deficit, perWallet, remaining, costBuffer };
}

export function confirmSplit(split: Split, signal: AbortSignal) {
  return runFunding(split.perWallet / LAMPORTS_PER_SOL, LIVE, signal, split);
}

async function runFunding(perWallet: number, live: boolean, signal?: AbortSignal, split?: Split) {
  const address = requireMasterAddress();
  const funding = live ? requireMaster() : { publicKey: address };
  if (!funding.publicKey.equals(address)) throw new Error("A chave configurada não corresponde à master cadastrada");
  const farm = split ? operational().map(k => new PublicKey(k))
    : loadFarm(CFG.wallets).slice(0, walletLimit).map((k) => k.publicKey);
  if (split && (JSON.stringify(farm.map(k => k.toBase58())) !== JSON.stringify(split.keys)
    || split.plan !== getSetting("active_master_distribution"))) throw new Error("Plano alterado. Use /dividir novamente.");
  let quote: FundQuote = { balance: 0, deficit: 0, fee: 0, reserve: 0 };
  const signatures: string[] = [];
  if (live) await begin();
  const result = await distributeFunding(conn, funding, farm, {
    live, signal, equalCredits: true,
    targetLamports: Math.round(perWallet * LAMPORTS_PER_SOL),
    reserveLamports: Math.round(CFG.reserveTotal * LAMPORTS_PER_SOL),
    onQuote: (q) => {
      if (split && (q.balance !== split.balance || q.fee !== split.fee || q.deficit !== split.deficit || q.reserve !== split.reserve)) {
        throw new Error("Saldo ou taxa mudou. Use /dividir novamente.");
      }
      quote = q;
    },
    onFinalized: (sig) => { signatures.push(sig); },
  });
  const sol = (n: number) => n / LAMPORTS_PER_SOL;
  return {
    wallets: farm.length, funded: result.funded, sentSol: sol(result.sentLamports), stopped: !!signal?.aborted,
    balance: sol(quote.balance),
    deficit: sol(quote.deficit),
    fee: sol(quote.fee),
    reserve: sol(quote.reserve),
    enough: quote.balance >= quote.deficit + quote.fee + quote.reserve,
    signatures,
  };
}

export const fundPlan = (perWallet: number) => runFunding(perWallet, false);
export const fundAll = (perWallet: number, signal?: AbortSignal) => runFunding(perWallet, LIVE, signal);
