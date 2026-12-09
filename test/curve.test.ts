import { test } from "node:test";
import assert from "node:assert";

const FEE = 0.01;

const buy = (vSol: number, vTok: number, sol: number) => {
  const eff = sol * (1 - FEE);
  const out = (vTok * eff) / (vSol + eff);
  return { vSol: vSol + eff, vTok: vTok - out, out };
};

const sell = (vSol: number, vTok: number, tokens: number) => {
  const gross = (vSol * tokens) / (vTok + tokens);
  return { vSol: vSol - gross, vTok: vTok + tokens, received: gross * (1 - FEE) };
};

test("round-trip simetrico devolve o preco ao ponto de partida", () => {
  const p0 = 30 / 1_000_000_000;
  const a = buy(30, 1_000_000_000, 0.05);
  const b = sell(a.vSol, a.vTok, a.out);
  assert.ok(Math.abs(b.vSol / b.vTok - p0) / p0 < 1e-9);
});

test("round-trip simetrico queima a taxa dupla", () => {
  const a = buy(30, 1_000_000_000, 0.05);
  const b = sell(a.vSol, a.vTok, a.out);
  assert.ok(b.received < 0.05);
});

test("venda parcial de 88% preserva preco", () => {
  const p0 = 30 / 1_000_000_000;
  const a = buy(30, 1_000_000_000, 0.05);
  const b = sell(a.vSol, a.vTok, a.out * 0.88);
  assert.ok(b.vSol / b.vTok > p0);
});

test("custo do round-trip fica perto de 2%", () => {
  const a = buy(30, 1_000_000_000, 0.05);
  const b = sell(a.vSol, a.vTok, a.out);
  const perda = (0.05 - b.received) / 0.05;
  assert.ok(perda > 0.015 && perda < 0.03, `perda ${perda}`);
});
