import { readFileSync } from "node:fs";
import type { DistributionSummary } from "./telegram.js";

export function reportSummary(path: string): DistributionSummary {
  const match = /^# HUSH_FUNDING (.+)$/m.exec(readFileSync(path, "utf8"));
  if (!match) throw new Error("Use a saída TAP do teste executado com HUSH_SIM_REPORT=1.");
  const { perWallet } = JSON.parse(match[1]);
  if (!Array.isArray(perWallet) || perWallet.length !== 40) throw new Error("O relatório precisa registrar os 40 destinos.");
  let receivedLamports = 0;
  let expectedLamports = 0;
  const confirmed = new Set();
  for (const wallet of perWallet) {
    if (!wallet || typeof wallet.address !== "string" || !wallet.address
      || typeof wallet.signature !== "string" || !wallet.signature
      || !Number.isSafeInteger(wallet.expectedCredit) || wallet.expectedCredit <= 0
      || wallet.received !== wallet.expectedCredit || confirmed.has(wallet.address)) {
      throw new Error("O relatório contém uma entrega ausente, divergente ou duplicada.");
    }
    confirmed.add(wallet.address);
    expectedLamports += wallet.expectedCredit;
    receivedLamports += wallet.received;
  }
  return { total: perWallet.length, confirmed: confirmed.size, expectedLamports, receivedLamports };
}
