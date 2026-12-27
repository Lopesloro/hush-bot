import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("demo local percorre o ciclo por texto sem credenciais ou polling", () => {
  const result = spawnSync(process.execPath, ["--import", "tsx", "test/tg-demo.ts", "--offline", "--limit", "3"], {
    input: "/abastecer\n/comprar 0.01\n/vender\n/sacar\nconfirmar\nsair\n",
    encoding: "utf8", timeout: 15000,
    env: { ...process.env, MASTER_KEY: "invalid", RPC: "invalid", HUSH_TELEGRAM_TOKEN: "" },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /CA falso [a-zA-Z0-9]{32,44}/);
  assert.match(result.stdout, /DEMO falsa/);
  assert.match(result.stdout, /3 carteiras financiadas/);
  assert.match(result.stdout, /Comprado 0\.0300 SOL em 3 carteiras/);
  assert.match(result.stdout, /Vendido 100% em 3 carteiras/);
  assert.match(result.stdout, /Recolhido .* em 3 envios\nrestam 0\.0000/);
});

test("40 carteiras simuladas reconciliam os 128 envios e o saldo final", () => {
  const result = spawnSync(process.execPath, ["--import", "tsx", "test/tg-demo.ts", "--offline"], {
    input: "/abastecer\n/comprar 0.01\n/vender\n/sacar\nconfirmar\nsair\n",
    encoding: "utf8", timeout: 30000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Abastecido 1\.4000 SOL em 8 transações. 40 carteiras financiadas/);
  assert.match(result.stdout, /Comprado 0\.4000 SOL em 40 carteiras/);
  assert.match(result.stdout, /Vendido 100% em 40 carteiras\./);
  assert.match(result.stdout, /sem variação de preço, sem slippage/);
  assert.match(result.stdout, /Recolhido 1\.3994 SOL em 40 envios\nrestam 0\.0000/);
  assert.match(result.stdout, /Resultado antes dos custos 0\.000000000/);
  assert.match(result.stdout, /Custos de rede simulados 0\.000640000/);
  assert.match(result.stdout, /Principal final 2\.999360000/);
  assert.match(result.stdout, /Resultado líquido -0\.000640000/);
});

test("divisão automática com confirmação e ciclo completo em 40 carteiras", () => {
  const result = spawnSync(process.execPath, ["--import", "tsx", "test/tg-demo.ts", "--offline"], {
    input: "/dividir\nconfirmar\n/comprar\n/vender\n/sacar\nconfirmar\nsair\n",
    encoding: "utf8", timeout: 30000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /40 créditos de 0\.073749000/);
  assert.match(result.stdout, /Distribuído 2\.949960000 SOL em 40 carteiras/);
  assert.match(result.stdout, /Comprado [\d.]+ SOL em 40 carteiras/);
  assert.match(result.stdout, /Vendido 100% em 40 carteiras/);
  assert.match(result.stdout, /em 40 envios\nrestam 0\.0000/);
  assert.match(result.stdout, /Principal final 2\.999360000/);
});
