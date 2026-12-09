import { db } from "./db.js";
import { CFG } from "./config.js";

const FEE = 0.01;

export function run(s: {
  wallets: number;
  sizeSol: number;
  gapMs: number;
  sellPct: number;
  durationMs: number;
}) {
  const snaps = db.prepare("SELECT * FROM snaps ORDER BY ts").all() as any[];
  if (snaps.length < 10) throw new Error("histórico insuficiente");
  let vSol = Number(snaps[0].vSol);
  let vTok = Number(snaps[0].vTok);
  const startPrice = vSol / vTok;
  let volume = 0;
  let burned = 0;
  let peak = 0;
  let t = 0;
  const nTrades = Math.floor(s.durationMs / s.gapMs) * s.wallets;

  for (let i = 0; i < nTrades; i++) {
    const eff = s.sizeSol * (1 - FEE);
    const out = (vTok * eff) / (vSol + eff);
    vSol += eff;
    vTok -= out;
    volume += s.sizeSol;
    burned += s.sizeSol * FEE;
    peak = Math.max(peak, vSol / vTok);

    const tokensBack = out * s.sellPct;
    const solGross = (vSol * tokensBack) / (vTok + tokensBack);
    vSol -= solGross;
    vTok += tokensBack;
    volume += solGross;
    burned += solGross * FEE;
    t += s.gapMs / s.wallets;
  }
  const endPrice = vSol / vTok;
  return {
    trades: nTrades,
    volumeSol: +volume.toFixed(4),
    burnedSol: +burned.toFixed(4),
    costRatio: +(burned / volume).toFixed(4),
    peakPct: +((peak / startPrice - 1) * 100).toFixed(2),
    endPct: +((endPrice / startPrice - 1) * 100).toFixed(2),
    minutes: +(t / 60000).toFixed(1),
  };
}

export function grid() {
  const out: any[] = [];
  for (const sizeSol of [0.01, 0.02, 0.05]) {
    for (const sellPct of [0.8, 0.88, 1]) {
      out.push({
        sizeSol,
        sellPct,
        ...run({ wallets: CFG.wallets, sizeSol, gapMs: 2000, sellPct, durationMs: 3_600_000 }),
      });
    }
  }
  return out.sort((a, b) => a.costRatio - b.costRatio);
}
