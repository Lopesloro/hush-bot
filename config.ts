import "dotenv/config";

export const CFG = {
  rpc: process.env.RPC || "https://api.mainnet-beta.solana.com",
  mint: process.env.MINT,
  masterKey: process.env.MASTER_KEY,

  wallets: 40,
  nHolder: 12,
  fundPerWallet: 0.035,
  buyMin: 0.01,
  buyMax: 0.05,
  sellPctMin: 0.85,
  sellPctMax: 0.92,

  holdMinMs: 6_000,
  holdMaxMs: 50_000,
  gapMinMs: 1_200,
  gapMaxMs: 9_000,
  roundsPerWallet: 6,

  cuMin: 60_000,
  cuMax: 150_000,
  feeMin: 80_000,
  feeMax: 450_000,

  slippagePct: 1.5,
  buyConcurrency: 20,
  slippageStartPct: 12,
  slippageStepPct: 8,
  slippageBuyPct: 22,
  sellConcurrency: 40,
  fastCu: 150_000,
  fastPriorityMicroLamports: 1_000_000,
  slippageSellPct: 40,
  sellPasses: 5,
  skipSellChance: 0.18,
  feeReserve: 0.006,
  networkFeeMarginPct: 25,
  reserveTotal: 0.05,
  maxSpendSol: 2.0,
  maxBurnPerMin: 0.05,
  retries: 3,
};

export const LIVE = process.argv.includes("--live");
