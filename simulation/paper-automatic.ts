import { createPaperWallet, type PaperFill } from "./paper-market.js";
import { assets, replays, type ReplayName } from "./paper-replay.js";

type Limits = { targets: string[]; budget: number; maxPosition: number; maxLoss: number; minExitPrice: number };
type Book = (typeof replays.principal)[number]["books"][string];
type Position = { cost: number; openedAt: number };
type Quote = PaperFill & { gross: number; impact: number; worstPrice: number };
type Decision = {
  tick: number; asset: string; action: "entrada" | "saída" | "abstenção" | "manter"; reason: string;
  units: number; debit: number; grossRevenue: number; netRevenue: number; fee: number; impact: number;
  netResult: number | null; cash: number;
};
const FEE = 100;
const MIN_DEPTH = 50;
const MAX_POSITION_SHARE = 5;
const ENTRY_BPS = 500;
const GAIN_BPS = 400;
const MAX_HOLD_TICKS = 3;

export function parseAutomaticLimits(input: string): Limits {
  const [names = "", ...amounts] = input.trim().split(/\s+/);
  const targets = names.toUpperCase().split(",");
  if (new Set(targets).size !== targets.length || targets.some((asset) => !assets.includes(asset))
    || amounts.length !== 4 || amounts.some((amount) => !/^\d+$/.test(amount))) {
    throw new Error("Use /automatico ALFA,BETA,GAMA ORCAMENTO POSICAO_MAX PERDA_MAX PISO, em lamports.");
  }
  const [budget, maxPosition, maxLoss, minExitPrice] = amounts.map(Number);
  if (budget > Math.floor(Number.MAX_SAFE_INTEGER / 10_000) || [budget, maxPosition, maxLoss, minExitPrice].some((amount) => !Number.isSafeInteger(amount) || amount <= 0)
    || maxPosition > budget || maxLoss > maxPosition) {
    throw new Error("Informe valores positivos, com a perda máxima até o limite por posição e o limite por posição até o orçamento.");
  }
  return { targets, budget, maxPosition, maxLoss, minExitPrice };
}

function quote(book: Book, units: number, isBuy: boolean, revision: number): Quote | undefined {
  if (units <= 0 || units > book.depth) return;
  const best = isBuy ? book.ask : book.bid;
  const direction = isBuy ? 1 : -1;
  let gross = 0;
  let worstPrice = best;
  for (let i = 0; i < units; i++) {
    worstPrice = best + direction * Math.floor(i / 10);
    if (worstPrice <= 0) return;
    gross += worstPrice;
  }
  if (!isBuy && gross <= FEE) return;
  return {
    revision, units: direction * units, gross, worstPrice,
    impact: Math.abs(best * units - gross), fee: FEE, net: -direction * gross - FEE,
  };
}

function bookProblem(book: Book, index: number) {
  if (book.validThrough < index) return "cotação vencida";
  if (book.phase === "migração") return "migração sem cotação executável";
  if (book.depth < MIN_DEPTH) return "liquidez abaixo de 50 unidades";
}

export function runAutomaticReplay(input: string, replay: ReplayName) {
  const limits = parseAutomaticLimits(input);
  const wallet = createPaperWallet(limits.budget);
  const ticks = replays[replay];
  const positions = new Map<string, Position>();
  const entered = new Set<string>();
  const decisions: Decision[] = [];
  let realizedNet = 0;

  function record(tick: number, asset: string, action: Decision["action"], reason: string, fill?: Quote, netResult: number | null = null) {
    const sold = fill && fill.units < 0;
    decisions.push({
      tick, asset, action, reason, units: Math.abs(fill?.units ?? 0), debit: fill && fill.units > 0 ? -fill.net : 0,
      grossRevenue: sold ? fill.gross : 0, netRevenue: sold ? fill.net : 0, fee: fill?.fee ?? 0,
      impact: fill?.impact ?? 0, netResult, cash: wallet.cash(),
    });
  }

  for (const { index, books } of ticks) {
    const last = index === ticks.length - 1;
    for (const asset of limits.targets) {
      const book = books[asset];
      const position = positions.get(asset);
      const block = bookProblem(book, index);
      if (block) {
        record(index, asset, position ? "manter" : "abstenção", block);
        continue;
      }

      if (position) {
        const sale = quote(book, wallet.units(asset), false, wallet.revision());
        if (!sale || sale.worstPrice < limits.minExitPrice) {
          record(index, asset, "manter", "receita indisponível ou preço abaixo do piso de saída");
          continue;
        }
        const net = sale.net - position.cost;
        const reason = net <= -limits.maxLoss ? "stop de perda"
          : net * 10_000 >= position.cost * GAIN_BPS ? "alvo líquido de 4%"
          : last ? "fim do replay"
          : index - position.openedAt >= MAX_HOLD_TICKS ? "prazo máximo de 3 ticks"
          : undefined;
        if (!reason) {
          record(index, asset, "manter", "saída ainda fora dos gatilhos");
          continue;
        }
        if (!wallet.apply(asset, sale)) throw new Error("A cotação de saída perdeu a validade.");
        positions.delete(asset);
        realizedNet += net;
        record(index, asset, "saída", reason, sale, net);
        continue;
      }

      if (entered.has(asset) || last || realizedNet <= -limits.maxLoss) {
        const reason = entered.has(asset) ? "ativo já operado neste replay"
          : last ? "fim do replay" : "limite de perda realizada atingido";
        record(index, asset, "abstenção", reason);
        continue;
      }
      const previous = ticks[index - 1]?.books[asset];
      if (!previous || bookProblem(previous, index - 1) || (book.bid - previous.bid) * 10_000 < previous.bid * ENTRY_BPS) {
        record(index, asset, "abstenção", "sem alta de 5% sobre o tick anterior com cotação válida");
        continue;
      }
      const cap = Math.min(wallet.cash(), limits.maxPosition);
      let entry: Quote | undefined;
      for (let size = Math.floor(book.depth / MAX_POSITION_SHARE); size > 0; size--) {
        const buy = quote(book, size, true, wallet.revision());
        const exit = quote(book, size, false, wallet.revision());
        if (buy && exit && -buy.net <= cap && exit.worstPrice >= limits.minExitPrice
          && -buy.net - exit.net <= limits.maxLoss) {
          entry = buy;
          break;
        }
      }
      if (!entry) {
        record(index, asset, "abstenção", "orçamento, piso ou perda estimada de ida e volta fora dos limites");
        continue;
      }
      if (!wallet.apply(asset, entry)) throw new Error("A cotação de entrada perdeu a validade.");
      positions.set(asset, { cost: -entry.net, openedAt: index });
      entered.add(asset);
      record(index, asset, "entrada", "alta de 5% com liquidez e ida e volta dentro dos limites", entry);
    }
  }

  return {
    replay, limits, decisions, cash: wallet.cash(), fees: wallet.fees(), realizedNet,
    open: [...positions].map(([asset, position]) => ({ asset, units: wallet.units(asset), cost: position.cost })),
    baseline: limits.budget, net: positions.size ? null : wallet.cash() - limits.budget,
  };
}
