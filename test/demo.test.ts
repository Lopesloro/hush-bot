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
