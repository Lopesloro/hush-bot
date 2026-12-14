export type MarketPhase = "curva" | "migração" | "PumpSwap";
export type PaperAction = "buy" | "half" | "all";
export type PaperFill = { revision: number; net: number; units: number; fee: number };

export function createPaperWallet(initialLamports: number) {
  let revision = 0;
  let lamports = initialLamports;
  let fees = 0;
  const balances = new Map<string, number>();

  return {
    cash: () => lamports,
    fees: () => fees,
    units: (asset: string) => balances.get(asset) ?? 0,
    revision: () => revision,
    invalidate: () => { revision++; },
    apply(asset: string, fill: PaperFill) {
      const remaining = (balances.get(asset) ?? 0) + fill.units;
      const cash = lamports + fill.net;
      if (fill.revision !== revision || remaining < 0 || cash < 0 || !Number.isSafeInteger(cash)) return false;
      lamports = cash;
      fees += fill.fee;
      if (remaining > 0) balances.set(asset, remaining);
      else balances.delete(asset);
      revision++;
      return true;
    },
  };
}

const phases: MarketPhase[] = ["curva", "migração", "PumpSwap"];
const fee = 500;
const salePricePerUnit = 280;

export function createPaperMarket() {
  let phaseIndex = 0;
  const asset = "manual";
  const wallet = createPaperWallet(100_000);

  return {
    position: () => ({ phase: phases[phaseIndex], lamports: wallet.cash(), units: wallet.units(asset), fees: wallet.fees() }),
    advance() {
      if (phaseIndex < phases.length - 1) {
        phaseIndex++;
        wallet.invalidate();
      }
      return phases[phaseIndex];
    },
    quote(action: PaperAction) {
      const phase = phases[phaseIndex];
      const units = wallet.units(asset);
      const revision = wallet.revision();
      if (phase === "migração") return { error: "Aguardando o pool no cenário de migração." } as const;
      if (action === "buy") {
        if (phase !== "curva" || units || wallet.cash() < 30_000 + fee) {
          return { error: "Compra indisponível nesta posição ou fase." } as const;
        }
        return { action, revision, fee, units: 101, net: -30_000 - fee };
      }
      const sold = action === "half" ? Math.floor(units / 2) : units;
      if (phase !== "PumpSwap" || sold === 0) return { error: "Venda indisponível nesta posição ou fase." } as const;
      return { action, revision, fee, units: -sold, net: sold * salePricePerUnit - fee };
    },
    apply: (quote: PaperFill) => wallet.apply(asset, quote),
  };
}
