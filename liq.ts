import { conn } from "./lib.js";
import { curvePda } from "./pump.js";

export async function state() {
  const acc = await conn.getAccountInfo(curvePda());
  if (!acc) throw new Error("curva inexistente");
  const vSol = Number(acc.data.readBigUInt64LE(16)) / 1e9;
  const vTok = Number(acc.data.readBigUInt64LE(8)) / 1e6;
  return { vSol, vTok, price: vSol / vTok };
}

export async function impact(sol: number) {
  const s = await state();
  const eff = sol * 0.99;
  const out = (s.vTok * eff) / (s.vSol + eff);
  return ((s.vSol + eff) / (s.vTok - out) / s.price - 1) * 100;
}

export async function costToMove(targetPct: number) {
  let lo = 0;
  let hi = 100;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if ((await impact(mid)) > targetPct) hi = mid;
    else lo = mid;
  }
  return (lo + hi) / 2;
}

export async function depth() {
  const s = await state();
  return {
    solDepth: s.vSol,
    slip1pct: await costToMove(1),
    slip10pct: await costToMove(10),
    slip25pct: await costToMove(25),
  };
}
