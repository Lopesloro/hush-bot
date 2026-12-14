import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Keypair, PublicKey, SystemInstruction, SystemProgram, Transaction, type Connection } from "@solana/web3.js";
import bs58 from "bs58";
import { createPaperMarket } from "../simulation/paper-market.js";
import { createTelegramSimulation, type TelegramReply } from "../simulation/telegram.js";

process.chdir(mkdtempSync(join(tmpdir(), "hush-simulation-")));
const { db, lockWalletOperations } = await import("../db.js");
const { distributeFunding } = await import("../funding.js");

const target = 1_000_000;
const initialFunding = 36_000_000;
const reserve = 1_000_000;
const fee = 5_000;

function fixtureKey(identity: string) {
  const material = createHash("sha256").update(`hush-offline-test-only/v1/${identity}`).digest();
  try {
    return Keypair.fromSeed(material);
  } finally {
    material.fill(0);
  }
}

function simulatedChain(payer: PublicKey, balances: Map<string, number>) {
  const payerAddress = payer.toBase58();
  const receipts = new Map<string, { signature: string; amount: number }>();
  const finalized = new Set<string>();
  const attempts: string[] = [];
  let block = 0;
  let feesPaid = 0;
  const rpc = {
    getMultipleAccountsInfo: async (addresses: PublicKey[]) => addresses.map((address) => {
      const lamports = balances.get(address.toBase58());
      assert.notEqual(lamports, undefined);
      return lamports ? { lamports, executable: false, owner: SystemProgram.programId, data: Buffer.alloc(0) } : null;
    }),
    getBalance: async (address: PublicKey) => balances.get(address.toBase58()) ?? 0,
    getLatestBlockhash: async () => {
      const bytes = Buffer.alloc(32);
      bytes.writeUInt32LE(++block);
      return { blockhash: new PublicKey(bytes).toBase58(), lastValidBlockHeight: 100 };
    },
    getFeeForMessage: async () => ({ value: fee }),
    getSignatureStatuses: async (signatures: string[]) => ({
      value: signatures.map((signature) => finalized.has(signature) ? { confirmationStatus: "finalized", err: null } : null),
    }),
    getBlockHeight: async () => 5,
    sendRawTransaction: async (raw: Buffer) => {
      const tx = Transaction.from(raw);
      assert.ok(tx.verifySignatures());
      assert.ok(tx.feePayer?.equals(payer));
      assert.ok(tx.signature);
      const signature = bs58.encode(tx.signature);
      assert.equal(db.prepare("SELECT status FROM wallet_transfers WHERE signature = ?").pluck().get(signature), "pending");
      attempts.push(signature);
      assert.equal(finalized.has(signature), false, "um envio já confirmado foi repetido");
      if (attempts.length === 3) throw new Error("falha simulada antes da aceitação");

      const entries = tx.instructions.map((instruction) => {
        const transfer = SystemInstruction.decodeTransfer(instruction);
        assert.ok(transfer.fromPubkey.equals(payer));
        const address = transfer.toPubkey.toBase58();
        const before = balances.get(address);
        assert.ok(before !== undefined && address !== payerAddress);
        return { address, before, amount: Number(transfer.lamports) };
      });
      assert.equal(new Set(entries.map(({ address }) => address)).size, entries.length);
      assert.equal(entries.length, 5);
      const debit = entries.reduce((total, { amount }) => total + amount, fee);
      const available = balances.get(payerAddress) ?? 0;
      assert.ok(available >= debit);
      for (const { address, before, amount } of entries) {
        assert.equal(receipts.has(address), false, "o destino já recebeu");
        assert.ok(amount > 0);
        balances.set(address, before + amount);
        receipts.set(address, { signature, amount });
      }
      balances.set(payerAddress, available - debit);
      feesPaid += fee;
      finalized.add(signature);
      if (attempts.length === 5) throw new Error("resposta perdida após aceitação simulada");
      return signature;
    },
    confirmTransaction: async ({ signature }: { signature: string }) => {
      assert.ok(finalized.has(signature));
      return { value: { err: null } };
    },
  };
  return { rpc: rpc as unknown as Connection, receipts, finalized, attempts, feesPaid: () => feesPaid };
}

test("confirma 40 destinos, recupera dois tipos de falha e reconcilia saldo e taxas", async () => {
  const funding = fixtureKey("abastecimento");
  const payer = funding.publicKey.toBase58();
  const wallets = Array.from({ length: 40 }, (_, index) => {
    const id = `sim-${String(index + 1).padStart(2, "0")}`;
    const key = fixtureKey(id);
    const privateBytes = key.secretKey;
    const keyMatches = Keypair.fromSecretKey(privateBytes).publicKey.equals(key.publicKey);
    privateBytes.fill(0);
    assert.ok(keyMatches);
    return { id, publicKey: key.publicKey, address: key.publicKey.toBase58(), keyMatches, initial: (index % 4) * 100_000 };
  });
  assert.equal(new Set(wallets.map(({ address }) => address)).size, 40);
  assert.ok(wallets.every(({ address }) => address !== payer));
  const balances = new Map(wallets.map(({ address, initial }) => [address, initial]));
  balances.set(payer, initialFunding);
  const chain = simulatedChain(funding.publicKey, balances);
  const destinations = wallets.map(({ publicKey }) => publicKey);
  const quotes: unknown[] = [];
  const distribute = (live: boolean, reserveLamports = reserve) => distributeFunding(chain.rpc, funding, destinations, {
    live, targetLamports: target, reserveLamports,
    onQuote: (quote) => quotes.push(quote), onFinalized: () => {},
  });
  const pending = () => db.prepare("SELECT signature FROM wallet_transfers WHERE status = 'pending'").pluck().all();
  const unlock = lockWalletOperations();
  try {
    await distribute(false);
    assert.deepEqual(quotes.pop(), { balance: initialFunding, deficit: 34_000_000, fee: 40_000, reserve });
    assert.equal(chain.attempts.length, 0);
    await assert.rejects(distribute(true, 2_000_000), /Saldo insuficiente/);
    assert.equal(chain.attempts.length, 0);

    await assert.rejects(distribute(true), /Envio não comprovado/);
    assert.equal(chain.receipts.size, 10);
    assert.deepEqual(pending(), [chain.attempts[2]]);
    assert.equal(chain.finalized.has(chain.attempts[2]), false);

    await assert.rejects(distribute(true), /Envio não comprovado/);
    assert.equal(chain.attempts[3], chain.attempts[2]);
    assert.equal(chain.receipts.size, 20);
    assert.deepEqual(pending(), [chain.attempts[4]]);
    assert.equal(chain.finalized.has(chain.attempts[4]), true);

    await distribute(true);
    assert.deepEqual(pending(), []);
    await distribute(true);
    assert.deepEqual(quotes.at(-1), { balance: 1_960_000, deficit: 0, fee: 0, reserve: 0 });
  } finally {
    unlock();
  }

  const perWallet = wallets.map(({ id, address, keyMatches, initial }) => {
    const receipt = chain.receipts.get(address);
    assert.ok(receipt && chain.finalized.has(receipt.signature));
    const expectedCredit = target - initial;
    const finalBalance = balances.get(address);
    assert.equal(receipt.amount, expectedCredit);
    assert.equal(finalBalance, target);
    return { id, address, keyMatches, initial, expectedCredit, received: receipt.amount, finalBalance, signature: receipt.signature };
  });
  const totalCredit = perWallet.reduce((sum, wallet) => sum + wallet.received, 0);
  const finalFunding = balances.get(payer);
  assert.equal(totalCredit, 34_000_000);
  assert.equal(finalFunding, 1_960_000);
  assert.equal(initialFunding - finalFunding, totalCredit + chain.feesPaid());
  assert.equal(chain.attempts.length, 9);
  assert.equal(chain.attempts.filter((signature) => signature === chain.attempts[4]).length, 1);
  assert.deepEqual(db.prepare("SELECT status, COUNT(*) AS count, SUM(fee) AS fees FROM wallet_transfers GROUP BY status").all(),
    [{ status: "finalized", count: 8, fees: 40_000 }]);

  const distribution = {
    total: wallets.length, confirmed: chain.receipts.size,
    expectedLamports: perWallet.reduce((sum, wallet) => sum + wallet.expectedCredit, 0), receivedLamports: totalCredit,
  };
  const handle = createTelegramSimulation(42, createPaperMarket(), { distribution });
  const report = handle({ update_id: 1, message: { from: { id: 42 }, chat: { id: 42, type: "private" }, text: "/distribuicao" } });
  assert.deepEqual(report, [{ method: "sendMessage", params: {
    chat_id: 42, text: "Simulação confirmada: 40/40 destinos. Crédito esperado: 34000000 lamports. Recebido: 34000000 lamports.",
    reply_markup: { inline_keyboard: [[{ text: "Voltar ao menu", callback_data: "menu:home" }]] },
  } }]);

  if (process.env.HUSH_SIM_REPORT === "1") {
    console.log("HUSH_FUNDING " + JSON.stringify({
      target, initialFunding, finalFunding, totalCredit, fees: chain.feesPaid(),
      finalized: chain.finalized.size, attempts: chain.attempts.length, perWallet,
    }));
  }
});

function telegramScenario() {
  const market = createPaperMarket();
  let clock = 0;
  const handle = createTelegramSimulation(42, market, { now: () => clock });
  let updateId = 0;
  const chat = { id: 42, type: "private" };
  function command(text: string, id = 42) {
    return handle({ update_id: ++updateId, message: { from: { id }, chat, text } });
  }
  function click(data: string, id = 42, callbackId = String(updateId + 1)) {
    return handle({ update_id: ++updateId, callback_query: { id: callbackId, from: { id }, message: { chat }, data } });
  }
  function confirmation(replies: TelegramReply[], quoteText: RegExp) {
    const reply = replies.find((item) => item.method === "sendMessage");
    assert.ok(reply);
    assert.match(reply.params.text, quoteText);
    const button = reply.params.reply_markup?.inline_keyboard[0][0];
    assert.equal(button?.text, "Confirmar simulação");
    return button.callback_data;
  }
  return { market, handle, command, click, confirmation, elapse: (ms: number) => { clock += ms; } };
}

test("Telegram local confirma compra, venda de metade e venda total com cotação líquida", () => {
  const { market, command, click, confirmation } = telegramScenario();
  const buy = confirmation(command("/comprar"), /Débito total: 30500.*Taxa: 500/);
  assert.deepEqual(market.position(), { phase: "curva", lamports: 100_000, units: 0, fees: 0 });
  assert.deepEqual(click(buy)[0], { method: "answerCallbackQuery", params: {
    callback_query_id: "2", text: "Simulação confirmada.",
  } });
  assert.deepEqual(market.position(), { phase: "curva", lamports: 69_500, units: 101, fees: 500 });

  market.advance();
  assert.match(JSON.stringify(click("sell:half")), /Aguardando o pool/);
  assert.deepEqual(market.position(), { phase: "migração", lamports: 69_500, units: 101, fees: 500 });
  market.advance();
  const [balance] = command("/saldo");
  assert.equal(balance.method, "sendMessage");
  assert.deepEqual(balance.params.reply_markup?.inline_keyboard[0], [
    { text: "Vender 50%", callback_data: "sell:half" }, { text: "Vender tudo", callback_data: "sell:all" },
  ]);
  const half = confirmation(click("sell:half"), /Venda de 50 unidades.*Crédito líquido: 13500/);
  assert.equal(market.position().units, 101);
  click(half);
  assert.deepEqual(market.position(), { phase: "PumpSwap", lamports: 83_000, units: 51, fees: 1_000 });
  const all = confirmation(click("sell:all"), /Venda de 51 unidades.*Crédito líquido: 13780/);
  click(all);
  assert.deepEqual(market.position(), { phase: "PumpSwap", lamports: 96_780, units: 0, fees: 1_500 });
  assert.match(JSON.stringify(click("sell:all")), /Venda indisponível/);
  if (process.env.HUSH_SIM_REPORT === "1") {
    console.log("HUSH_PAPER " + JSON.stringify({
      phases: ["curva", "migração", "PumpSwap"], initial: 100_000, final: market.position().lamports,
      fees: market.position().fees, net: market.position().lamports - 100_000,
    }));
  }
});

test("Telegram local rejeita remetente, grupo, callback repetido e cotação vencida ou alterada", () => {
  const { market, handle, command, click, confirmation, elapse } = telegramScenario();
  assert.deepEqual(command("/saldo", 99), []);
  assert.deepEqual(handle(null), []);
  assert.deepEqual(handle({ message: { from: { id: 42 }, chat: { id: 42, type: "supergroup" }, text: "/saldo" } }), []);
  const expired = confirmation(command("/comprar"), /Débito total/);
  elapse(30_000);
  assert.match(JSON.stringify(click(expired)), /Cotação vencida/);
  const buy = confirmation(command("/comprar"), /Débito total/);
  assert.match(JSON.stringify(click(buy, 99)), /Acesso negado/);
  assert.equal(market.position().units, 0);
  assert.match(JSON.stringify(click(buy, 42, "same-query")), /Simulação confirmada/);
  assert.match(JSON.stringify(click(buy, 42, "same-query")), /Clique já processado/);
  assert.match(JSON.stringify(click(buy)), /inválida ou já processada/);
  assert.deepEqual(market.position(), { phase: "curva", lamports: 69_500, units: 101, fees: 500 });

  const stale = telegramScenario();
  const quote = stale.confirmation(stale.command("/comprar"), /Débito total/);
  stale.market.advance();
  assert.match(JSON.stringify(stale.click(quote)), /cenário alterado/);
  assert.equal(stale.market.position().units, 0);
});
