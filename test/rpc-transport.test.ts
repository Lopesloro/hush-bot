import test from "node:test";
import assert from "node:assert/strict";
import { rpcTransport } from "../rpc-transport.js";

const body = (method: string) => ({ body: JSON.stringify({ method }) });

test("respeita Retry-After em 429 e retoma a mesma leitura", async () => {
  const waits: number[] = [];
  let calls = 0;
  const send = rpcTransport(false, async () => ++calls === 1
    ? new Response(null, { status: 429, headers: { "retry-after": "4" } })
    : Response.json({ ok: true }), async ms => { waits.push(ms); });
  assert.equal((await send("http://localhost", body("getBalance"))).status, 200);
  assert.equal(calls, 2);
  assert.equal(waits[0], 4000);
});

test("limita a três tentativas uma leitura que falha", async () => {
  let calls = 0;
  const send = rpcTransport(false, async () => { calls++; throw new Error("timeout"); }, async () => {});
  await assert.rejects(send("http://localhost", body("getMultipleAccounts")), /timeout/);
  assert.equal(calls, 3);
});

test("não repete envio assinado em erro de rede ou resposta 429", async () => {
  let calls = 0;
  const send = rpcTransport(true, async () => {
    if (++calls === 1) return new Response(null, { status: 429 });
    throw new Error("timeout");
  }, async () => {});
  assert.equal((await send("http://localhost", body("sendTransaction"))).status, 429);
  await assert.rejects(send("http://localhost", body("sendTransaction")), /timeout/);
  assert.equal(calls, 2);
});
