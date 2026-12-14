import type { MarketPhase } from "./paper-market.js";

type Book = { bid: number; ask: number; depth: number; phase: MarketPhase; validThrough: number };
type Tick = { index: number; books: Record<string, Book> };
export const assets = ["ALFA", "BETA", "GAMA"];
type Observation = [bid: number, depth: number, phase?: MarketPhase, stale?: boolean];

function fixture(observations: Observation[][]): Tick[] {
  return observations.map((row, index) => ({
    index,
    books: Object.fromEntries(assets.map((asset, i) => {
      const [bid, depth, phase = "curva", stale = false] = row[i];
      return [asset, { bid, ask: bid + 2, depth, phase, validThrough: index - Number(stale) }];
    })),
  }));
}

export const replays = {
  principal: fixture([
    [[90, 240], [90, 240], [90, 18]],
    [[101, 240], [101, 240], [103, 18]],
    [[108, 240, "migração"], [88, 240], [115, 18]],
    [[119, 240, "PumpSwap"], [89, 240], [116, 18]],
    [[118, 240, "PumpSwap"], [88, 240], [116, 18]],
  ]),
  adverso: fixture([
    [[90, 150], [90, 150], [90, 120]],
    [[102, 150], [104, 150, "curva", true], [99, 10]],
    [[87, 150], [100, 150], [103, 10]],
    [[85, 150], [103, 150], [105, 10]],
    [[86, 150], [104, 150], [106, 10]],
    [[88, 150], [105, 150], [107, 10]],
  ]),
};
export type ReplayName = keyof typeof replays;
