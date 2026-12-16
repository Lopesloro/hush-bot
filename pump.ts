import { PublicKey, Keypair } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, NATIVE_MINT } from "@solana/spl-token";
import BN from "bn.js";
import {
  OnlinePumpSdk,
  PUMP_SDK,
  getBuyTokenAmountFromSolAmount,
  getSellSolAmountFromTokenAmount,
} from "@pump-fun/pump-sdk";
import { CFG } from "./config.js";
import { conn, send, sendFast } from "./lib.js";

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

const legacyBuySlippage = CFG.slippagePct;
const legacySellSlippage = CFG.slippagePct * 1.6;

export async function buy(w: Keypair, sol: number, slippagePct = legacyBuySlippage) {
  const mint = requireMint();
  const [{ global, feeConfig }, st] = await Promise.all([
    meta(),
    online.fetchBuyState(mint, w.publicKey),
  ]);
  const solAmount = new BN(Math.floor(sol * 1e9));
  const ix = await PUMP_SDK.buyInstructions({
    global,
    bondingCurveAccountInfo: st.bondingCurveAccountInfo,
    bondingCurve: st.bondingCurve,
    associatedUserAccountInfo: st.associatedUserAccountInfo,
    mint,
    user: w.publicKey,
    solAmount,
    amount: getBuyTokenAmountFromSolAmount({
      global,
      feeConfig,
      mintSupply: st.bondingCurve.tokenTotalSupply,
      bondingCurve: st.bondingCurve,
      amount: solAmount,
      quoteMint: NATIVE_MINT,
    }),
    slippage: slippagePct,
    tokenProgram: TOKEN_PROGRAM_ID,
  });
  return send(w, ix);
}

export async function sell(w: Keypair, amount: bigint, slippagePct = legacySellSlippage) {
  const mint = requireMint();
  const [{ global, feeConfig }, st] = await Promise.all([
    meta(),
    online.fetchSellState(mint, w.publicKey),
  ]);
  const amt = new BN(amount.toString());
  const ix = await PUMP_SDK.sellInstructions({
    global,
    bondingCurveAccountInfo: st.bondingCurveAccountInfo,
    bondingCurve: st.bondingCurve,
    mint,
    user: w.publicKey,
    amount: amt,
    solAmount: getSellSolAmountFromTokenAmount({
      global,
      feeConfig,
      mintSupply: st.bondingCurve.tokenTotalSupply,
      bondingCurve: st.bondingCurve,
      amount: amt,
    }),
    slippage: slippagePct,
    tokenProgram: TOKEN_PROGRAM_ID,
    mayhemMode: st.bondingCurve.isMayhemMode,
    cashback: st.bondingCurve.isCashbackCoin,
  });
  return sendFast(w, ix);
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
  if (!token?.owner.equals(TOKEN_PROGRAM_ID) || !acc.owner.equals(PUMP_ID)) return "unsupported" as const;
  const curve = PUMP_SDK.decodeBondingCurve(acc);
  if (curve.complete) return "migrated" as const;
  if (!curve.quoteMint.equals(PublicKey.default) && !curve.quoteMint.equals(NATIVE_MINT)) return "unsupported" as const;
  return "active" as const;
}
