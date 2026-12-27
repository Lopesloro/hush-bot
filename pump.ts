import type { TradeBatch } from "./transfers.js";
import { PublicKey, Keypair, Transaction, ComputeBudgetProgram, type AccountInfo } from "@solana/web3.js";
import { ExtensionType, getExtensionTypes, NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, unpackMint } from "@solana/spl-token";
import BN from "bn.js";
import {
  OnlinePumpSdk,
  PUMP_SDK,
  getBuyTokenAmountFromSolAmount,
  getSellSolAmountFromTokenAmount,
} from "@pump-fun/pump-sdk";
import { CFG } from "./config.js";
import { conn, recentHash, send, sendFast } from "./lib.js";

const PUMP_ID = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
const online = new OnlinePumpSdk(conn);

export let MINT: PublicKey | null = null;
try {
  MINT = CFG.mint ? new PublicKey(CFG.mint) : null;
} catch {
  MINT = null;
}

export function setMint(value: PublicKey | null) {
  MINT = value;
  cache = null;
}

export function requireMint() {
  if (!MINT) throw new Error("MINT nao configurado");
  return MINT;
}

export const curvePda = () =>
  PublicKey.findProgramAddressSync([Buffer.from("bonding-curve"), requireMint().toBuffer()], PUMP_ID)[0];

let cache: { global: any; feeConfig: any; at: number } | null = null;

async function meta() {
  if (cache && Date.now() - cache.at < 60_000) return cache;
  const [global, feeConfig] = await Promise.all([online.fetchGlobal(), online.fetchFeeConfig()]);
  cache = { global, feeConfig, at: Date.now() };
  return cache;
}

function supportedProgram(mint: PublicKey, account: AccountInfo<Buffer> | null) {
  if (!account) return null;
  const program = account.owner;
  if (!program.equals(TOKEN_PROGRAM_ID) && !program.equals(TOKEN_2022_PROGRAM_ID)) return null;
  const info = unpackMint(mint, account, program);
  if (!info.isInitialized) return null;
  const supported = getExtensionTypes(info.tlvData).every(type =>
    type === ExtensionType.MetadataPointer || type === ExtensionType.TokenMetadata);
  return supported ? program : null;
}

export async function mintTokenProgram(mint: PublicKey) {
  const program = supportedProgram(mint, await conn.getAccountInfo(mint, "confirmed"));
  if (!program) throw new Error("Programa ou extensões do mint incompatíveis");
  return program;
}

const legacyBuySlippage = CFG.slippagePct;
const legacySellSlippage = CFG.slippagePct * 1.6;

export async function buy(w: Keypair, sol: number, slippagePct = legacyBuySlippage, program?: PublicKey, signal?: AbortSignal, batch?: TradeBatch) {
  const tokenProgram = program ?? await mintTokenProgram(requireMint());
  const { ix } = await buildBuy(w.publicKey, sol, slippagePct, tokenProgram);
  signal?.throwIfAborted();
  return send(w, ix, CFG.cuMax, signal, batch);
}

async function buildBuy(user: PublicKey, sol: number, slippagePct: number, tokenProgram: PublicKey) {
  const mint = requireMint();
  const [{ global, feeConfig }, st] = await Promise.all([
    meta(),
    online.fetchBuyState(mint, user, tokenProgram),
  ]);
  const solAmount = new BN(Math.round(sol * 1e9));
  const amount = getBuyTokenAmountFromSolAmount({
    global, feeConfig, mintSupply: st.bondingCurve.tokenTotalSupply,
    bondingCurve: st.bondingCurve, amount: solAmount, quoteMint: NATIVE_MINT,
  });
  if (amount.lten(0)) throw new Error("Cotação de compra zerada");
  const ix = await PUMP_SDK.buyInstructions({
    global,
    bondingCurveAccountInfo: st.bondingCurveAccountInfo,
    bondingCurve: st.bondingCurve,
    associatedUserAccountInfo: st.associatedUserAccountInfo,
    mint,
    user,
    solAmount,
    amount,
    slippage: slippagePct,
    tokenProgram,
  });
  return { ix, st, amount };
}

export async function sell(w: Keypair, amount: bigint, slippagePct = legacySellSlippage, program?: PublicKey, signal?: AbortSignal, batch?: TradeBatch) {
  const mint = requireMint();
  const tokenProgram = program ?? await mintTokenProgram(mint);
  const st = await online.fetchSellState(mint, w.publicKey, tokenProgram);
  return sendFast(w, await buildSell(w.publicKey, new BN(amount.toString()), slippagePct, tokenProgram, st), signal, batch);
}

async function buildSell(user: PublicKey, amt: BN, slippagePct: number, tokenProgram: PublicKey,
  st: Awaited<ReturnType<typeof online.fetchSellState>>) {
  const mint = requireMint();
  const { global, feeConfig } = await meta();
  const solAmount = getSellSolAmountFromTokenAmount({
    global, feeConfig, mintSupply: st.bondingCurve.tokenTotalSupply,
    bondingCurve: st.bondingCurve, amount: amt,
  });
  if (solAmount.lten(0)) throw new Error("Cotação de venda zerada");
  return PUMP_SDK.sellInstructions({
    global,
    bondingCurveAccountInfo: st.bondingCurveAccountInfo,
    bondingCurve: st.bondingCurve,
    mint,
    user,
    amount: amt,
    solAmount,
    slippage: slippagePct,
    tokenProgram,
    mayhemMode: st.bondingCurve.isMayhemMode,
    cashback: st.bondingCurve.isCashbackCoin,
  });
}

// Valida a montagem com a curva atual, sem assinatura e sem supor que o usuário já tem tokens.
export async function checkInstructions(user: PublicKey) {
  const mint = requireMint();
  const status = await curveStatus(mint);
  if (status !== "active") throw new Error(`Curva indisponível: ${status}`);
  const program = await mintTokenProgram(mint);
  const { ix, st, amount } = await buildBuy(user, CFG.buyMin, CFG.slippageStartPct, program);
  const sale = await buildSell(user, amount, CFG.slippageStartPct, program, st);
  const { blockhash } = await conn.getLatestBlockhash();
  function size(instructions: typeof ix) {
    const tx = new Transaction({ feePayer: user, recentBlockhash: blockhash }).add(
      ComputeBudgetProgram.setComputeUnitLimit({ units: CFG.cuMax }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: CFG.feeMax }), ...instructions);
    return tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length;
  }
  return { compraBytes: size(ix), vendaBytes: size(sale) };
}

export async function quote(sol: number) {
  const acc = await conn.getAccountInfo(curvePda());
  if (!acc) throw new Error("curva inexistente");
  const vSol = Number(acc.data.readBigUInt64LE(16)) / 1e9;
  const vTok = Number(acc.data.readBigUInt64LE(8)) / 1e6;
  const eff = sol * 0.99;
  return (vTok * eff) / (vSol + eff);
}

export async function curveStatus(mint: PublicKey) {
  const pda = PublicKey.findProgramAddressSync([Buffer.from("bonding-curve"), mint.toBuffer()], PUMP_ID)[0];
  const [acc, token] = await conn.getMultipleAccountsInfo([pda, mint], "confirmed");
  if (!acc) return "missing" as const;
  if (!acc.owner.equals(PUMP_ID) || !supportedProgram(mint, token)) return "unsupported" as const;
  const curve = PUMP_SDK.decodeBondingCurve(acc);
  if (curve.complete) return "migrated" as const;
  if (!curve.quoteMint.equals(PublicKey.default) && !curve.quoteMint.equals(NATIVE_MINT)) return "unsupported" as const;
  return "active" as const;
}

// Transações descartáveis, sem assinaturas. A transferência existe somente na
// simulação para testar uma operacional vazia sem precisar abastecê-la.
export async function simulateTrade(payer: PublicKey, user: PublicKey, tokenProgram?: PublicKey) {
  const { SystemProgram, VersionedTransaction } = await import("@solana/web3.js");
  const mint = requireMint();
  const program = tokenProgram ?? await mintTokenProgram(mint);
  const { ix, st, amount } = await buildBuy(user, CFG.buyMin, CFG.slippageStartPct, program);
  const sale = await buildSell(user, amount, CFG.slippageStartPct, program, st);
  const { blockhash } = await recentHash();
  async function simulate(withSale: boolean) {
    const tx = new Transaction({ feePayer: payer, recentBlockhash: blockhash }).add(
      ComputeBudgetProgram.setComputeUnitLimit({ units: CFG.cuMax + (withSale ? CFG.fastCu : 0) }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: CFG.feeMax }),
      SystemProgram.transfer({ fromPubkey: payer, toPubkey: user, lamports: Math.round(CFG.fundPerWallet * 1e9) }),
      ...ix, ...(withSale ? sale : []));
    const unsigned = new VersionedTransaction(tx.compileMessage());
    const { value } = await conn.simulateTransaction(unsigned, {
      sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed",
    });
    if (value.err) {
      const reason = value.logs?.filter(line => /Error|failed|exceeded/i.test(line)).slice(-3).join(" ");
      throw new Error(`${withSale ? "Ciclo" : "Compra"}: ${JSON.stringify(value.err)} ${reason ?? ""}`);
    }
    return value.unitsConsumed;
  }
  return { compra: await simulate(false), ciclo: await simulate(true) };
}
