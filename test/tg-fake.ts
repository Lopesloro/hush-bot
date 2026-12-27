// Teste prático falso do controle por Telegram.
// Telegram e Solana são simulados em memória; a RPC aponta para 127.0.0.1:9, então nada sai da máquina.
// Rodar: npm run test:tg
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import bs58 from "bs58";
import { Keypair, PublicKey, SendTransactionError, SystemProgram, Transaction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddress } from "@solana/spl-token";

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hush-tg-fake-"));
process.chdir(tmp);
const fakeMaster = Keypair.generate();
process.env.MASTER_KEY = bs58.encode(fakeMaster.secretKey);
process.env.RPC = "http://127.0.0.1:9";
process.env.HUSH_TELEGRAM_TOKEN = "fake";
process.env.HUSH_TELEGRAM_USER_ID = "42";
process.env.HUSH_TELEGRAM_CHAT_ID = "42";
if (!process.argv.includes("--live")) process.argv.push("--live");

// ---------- Telegram falso ----------
const sent: { text: string; markup: any }[] = [];
let failHtmlOnce = false;
globalThis.fetch = (async (url: string, init: any) => {
  const method = String(url).split("/").pop();
  const body = JSON.parse(init.body);
  if (method === "sendMessage") {
    if (failHtmlOnce && body.parse_mode) {
      failHtmlOnce = false;
      return { json: async () => ({ ok: false, error_code: 400, description: "can't parse entities" }) };
    }
    sent.push({ text: body.text, markup: body.reply_markup });
  }
  return { json: async () => ({ ok: true, result: [] }) };
}) as any;

// ---------- Solana falsa (test/fake-chain.ts) ----------
const { testProgram, RENT, FEE, PRICE, lam, tokens, statuses, failBuy, failSell, failSellOnce, get, setLam, ACTIVE, MIGRATED, chain, operational, fundingAddress, delays } =
  await import(path.join(repo, "test/fake-chain.ts"));
delays.buy = 10;
delays.sell = 12;

const store = await import(path.join(repo, "wallet-store.ts"));
const { db } = await import(path.join(repo, "db.ts"));
const MASTER = fakeMaster.publicKey;
store.loadFarm(40);
store.configureMaster(MASTER.toBase58());
const tg = await import(path.join(repo, "tg.ts"));
tg.boot();

// ---------- roteiro ----------
let id = 0;
const results: [string, boolean, string][] = [];
async function msg(text: string, from = 42, chat = 42) {
  sent.length = 0;
  await tg.processUpdate({ update_id: ++id, message: { chat: { id: chat }, from: { id: from }, text } });
  await tg.jobIdle();
  return sent.map((s) => s.text).join("\n---\n");
}
async function step(name: string, fn: () => Promise<void>) {
  try { await fn(); results.push([name, true, ""]); }
  catch (e: any) { results.push([name, false, e.message.split("\n")[0]]); }
}
const has = (out: string, re: RegExp) => assert.match(out, re, `saída: ${out.slice(0, 300)}`);
const wallets = () => operational() as string[];
const atas = async () => Promise.all(wallets().map(async (w) => (await getAssociatedTokenAddress(ACTIVE, new PublicKey(w), false, testProgram)).toBase58()));
const funding = fundingAddress().toBase58();
assert.equal(funding, MASTER.toBase58());
const legacyFunding = store.loadFunding().publicKey.toBase58();

const { conn } = await import("../lib.js");
conn.getTokenAccountsByOwner = async (owner, filter) => {
  const ata = await getAssociatedTokenAddress(ACTIVE, owner, false, testProgram);
  const info = await conn.getAccountInfo(ata);
  const matches = "mint" in filter ? filter.mint.equals(ACTIVE) : filter.programId.equals(testProgram);
  if (!info || !matches) return { context: { slot: 1 }, value: [] };
  info.data[108] = 1;
  return { context: { slot: 1 }, value: [{ pubkey: ata, account: { ...info, owner: testProgram } }] };
};

await step("ignora mensagem e callback do operador em outro chat", async () => {
  assert.equal(await msg("/start", 42, 77), "");
  await tg.processUpdate({ callback_query: { from: { id: 42 }, message: { chat: { id: 77 } }, data: "comprar" } });
  assert.equal(sent.length, 0);
});
await step("/start mostra modo REAL e sem token", async () => has(await msg("/start"), /REAL[\s\S]*token <code>—/));
await step("mensagem de outro usuário é ignorada", async () => { assert.equal(await msg("/start", 999), ""); });
await step("Status sem token avisa RPC pública não (rpc local)", async () => has(await msg("Status"), /token <code>—<\/code>[\s\S]*principal 0\.0000/));
await step("Comprar sem token abre o campo de colar", async () => {
  await msg("Comprar");
  assert.equal(sent[0].markup?.force_reply, true);
});
await step("Vender sem token abre o campo de colar", async () => { await msg("Vender"); assert.equal(sent[0].markup?.force_reply, true); });
await step("Token abre caixa com placeholder", async () => {
  await msg("Token");
  assert.equal(sent[0].markup?.input_field_placeholder, "Cole o CA do token aqui");
});
await step("texto qualquer responde Não entendi", async () => has(await msg("oi bot"), /Não entendi/));
await step("CA sem curva é recusado", async () => has(await msg(Keypair.generate().publicKey.toBase58()), /não tem curva/));
await step("CA migrado é recusado", async () => has(await msg(MIGRATED.toBase58()), /já migrou/));
await step("link da pump.fun define o token", async () => {
  has(await msg(`https://pump.fun/coin/${ACTIVE.toBase58()}`), /Token definido/);
  assert.equal(store.getSetting("mint"), ACTIVE.toBase58());
});
await step("colar o mesmo CA de novo não quebra (upsert)", async () => has(await msg(ACTIVE.toBase58()), /Token definido/));
await step("Abastecer mostra endereço da principal", async () => has(await msg("Abastecer"), new RegExp(funding)));
await step("Abastecer sem SOL diz quanto falta", async () => has(await msg("fund:0.035"), /Falta SOL[\s\S]*Mande mais <b>1\.45/));
await step("Abastecer valor inválido", async () => has(await msg("abastecer 9"), /inválido/));
lam.set(funding, 2e9);
await step("botão Abastecer envia a parcela configurada às 40 sem segundo clique", async () => {
  has(await msg("Abastecer"), /Abastecido 1\.4000 SOL em 8 transações/);
  for (const w of wallets()) assert.equal(get(w), 35_000_000);
});
await step("master distribui parcelas iguais mesmo com saldos iniciais diferentes", async () => {
  lam.set(funding, 2e9);
  const keys = wallets();
  keys.forEach((w, i) => lam.set(w, 35_000_000 + i * 1000));
  const before = keys.map(w => get(w));
  has(await msg("abastecer 0.01"), /Abastecido 0\.4000 SOL/);
  keys.forEach((w, i) => {
    assert.equal(get(w) - before[i], 10_000_000);
    assert.equal(db.prepare("SELECT sol FROM wallets WHERE pubkey=?").pluck().get(w), get(w) / 1e9);
  });
  assert.equal(Number(store.getSetting("master_balance_lamports")), get(funding));
  assert.equal(get(legacyFunding), 0);
});
await step("Confirmar sem pendência", async () => has(await msg("Confirmar"), /Nada pendente/));
await step("confirmação expira em 2 min", async () => {
  await msg("Sacar");
  const real = Date.now;
  Date.now = () => real() + 121_000;
  try { has(await msg("Confirmar"), /expirou/); } finally { Date.now = real; }
});
await step("Cancelar limpa a pendência", async () => {
  await msg("Sacar");
  has(await msg("Cancelar"), /Cancelado/);
  has(await msg("Confirmar"), /Nada pendente/);
});
await step("Comprar valor acima do limite", async () => has(await msg("comprar 5"), /inválido/));
await step("Comprar com valor maior que o saldo: nenhuma carteira", async () => has(await msg("comprar 0.2"), /0 carteiras/));
failBuy.add(wallets()[3]);
await step("Compra direta: 39 ok, 1 falha com motivo", async () => {
  has(await msg("comprar 0,01"), /Comprado 0\.3900 SOL em 39 carteiras[\s\S]*1 falhas · último erro: slippage/);
});
failBuy.clear();
await step("trava ocupada por outro processo bloqueia", async () => {
  db.prepare("INSERT OR REPLACE INTO wallet_lock VALUES (1, ?)").run(process.ppid);
  has(await msg("buy:0.01"), /Bloqueado: Já existe uma operação/);
  db.prepare("DELETE FROM wallet_lock").run();
});
await step("Parar interrompe a compra no meio", async () => {
  sent.length = 0;
  const run = tg.processUpdate({ update_id: ++id, message: { chat: { id: 42 }, from: { id: 42 }, text: "buy:0.01" } });
  await new Promise((r) => setTimeout(r, 100));
  await tg.processUpdate({ update_id: ++id, message: { chat: { id: 42 }, from: { id: 42 }, text: "Saldo" } });
  await tg.processUpdate({ update_id: ++id, message: { chat: { id: 42 }, from: { id: 42 }, text: "buy:0.01" } });
  await tg.processUpdate({ update_id: ++id, message: { chat: { id: 42 }, from: { id: 42 }, text: "Confirmar" } });
  await tg.processUpdate({ update_id: ++id, message: { chat: { id: 42 }, from: { id: 42 }, text: "Parar" } });
  await run; await tg.jobIdle();
  const out = sent.map((s) => s.text).join("\n");
  has(out, /principal/);                      // Saldo respondeu durante o job
  has(out, /Ocupado com <b>Comprar<\/b>/);    // segundo job recusado
  has(out, /interrompido pelo Parar/);
  const n = Number(/Comprado [\d.]+ SOL em (\d+)/.exec(out)?.[1]);
  assert.ok(n > 0 && n < 40, `compradas ${n}`);
});
await step("Parar sem nada rodando", async () => has(await msg("Parar"), /Nada rodando/));
await step("trocar token durante job é recusado", async () => {
  sent.length = 0;
  const run = tg.processUpdate({ update_id: ++id, message: { chat: { id: 42 }, from: { id: 42 }, text: "vender 10" } });
  await new Promise((r) => setTimeout(r, 300));
  await tg.processUpdate({ update_id: ++id, message: { chat: { id: 42 }, from: { id: 42 }, text: ACTIVE.toBase58() } });
  await run; await tg.jobIdle();
  has(sent.map((s) => s.text).join("\n"), /Não dá para trocar o token durante/);
});
await step("Vender 50% deixa metade", async () => {
  const before = await Promise.all((await atas()).map((a) => tokens.get(a) ?? 0n));
  const n = before.filter((t) => t > 0n).length;
  has(await msg("sell:50"), new RegExp(`Vendido 50% em ${n} carteiras`));
  const after = await Promise.all((await atas()).map((a) => tokens.get(a) ?? 0n));
  after.forEach((t, i) => assert.equal(t, before[i] - (before[i] * 5000n) / 10_000n));
});
await step("Vender percentual inválido", async () => has(await msg("vender 0"), /inválido/));
await step("Sacar preserva todo o saldo das carteiras com token", async () => {
  const withTok = new Set<string>();
  const as = await atas();
  wallets().forEach((w, i) => { if ((tokens.get(as[i]) ?? 0n) > 0n) withTok.add(w); });
  const before = new Map(wallets().map(w => [w, get(w)]));
  has(await msg("Sacar"), /Sacar SOL/);
  const report = await msg("Confirmar");
  for (const w of wallets()) {
    if (withTok.has(w)) assert.ok(report.includes(w));
    assert.equal(get(w), withTok.has(w) ? before.get(w) : 0);
  }
});
await step("Vender resto depois do Sacar: 1 falha com motivo, resto vende", async () => {
  const address = wallets()[5];
  const balanceBeforeFailures = get(address);
  const { TradeBlockedError } = await import("../transfers.js");
  const tolerances: number[] = [];
  const original = chain.sell;
  chain.sell = async (wallet: Keypair, amount: bigint, tolerance: number, program: PublicKey) => {
    if (wallet.publicKey.toBase58() === address) {
      tolerances.push(tolerance);
      setLam(address, get(address) - 155_000); // falha executada na rede simulada
      throw new TradeBlockedError("curva ocupada (falso)");
    }
    return original(wallet, amount, tolerance, program);
  };
  failSell.add(address);
  try {
    const report = await msg("Vender resto");
    has(report, /Vendido 100% em \d+ carteiras[\s\S]*1 falhas · último erro: curva ocupada/);
    assert.ok(report.includes(address));
    assert.deepEqual(tolerances, [12]);
    assert.equal(balanceBeforeFailures - get(address), 155_000);
  } finally { chain.sell = original; failSell.clear(); }
  has(await msg("sell:100"), /Vendido 100% em 1 carteiras/);
  for (const a of await atas()) assert.ok((tokens.get(a) ?? 0n) === 0n);
  has(await msg("sell:100"), /em 0 carteiras/);
});
const bigShown = () => sent.some((s) => s.markup?.keyboard?.[0]?.[0]?.text === "VENDER TUDO" && s.markup.keyboard.length === 1);
const bigRemoved = () => sent.some((s) => s.markup?.remove_keyboard === true);
const held = async () => (await atas()).reduce((n, a) => n + ((tokens.get(a) ?? 0n) > 0n ? 1 : 0), 0);
await step("depois de comprar aparece o botão grande VENDER TUDO", async () => {
  for (const w of wallets()) lam.set(w, 30_000_000);
  has(await msg("comprar 0.01"), /Comprado 0\.4000 SOL em 40 carteiras/);
  assert.ok(bigShown(), "botão grande não apareceu");
});
await step("Status com token nas carteiras mostra o botão grande", async () => {
  await msg("Status");
  assert.ok(bigShown());
});
await step("VENDER TUDO vende 100% sem confirmação e repete a que falhou", async () => {
  failSellOnce.add(wallets()[7]);
  const out = await msg("Vender");
  has(out, /Vendido 100% em 40 carteiras em [\d.]+ s\.\nAgora use Sacar/);
  assert.ok(!/Confirmar/.test(out) && !/falhas/.test(out), out);
  assert.equal(await held(), 0);
  assert.ok(bigRemoved(), "botão grande não saiu depois de vender");
});
await step("VENDER TUDO durante a compra para a compra e vende o que entrou", async () => {
  delays.buy = 800;
  for (const w of wallets()) lam.set(w, 30_000_000);
  sent.length = 0;
  const run = tg.processUpdate({ update_id: ++id, message: { chat: { id: 42 }, from: { id: 42 }, text: "comprar 0.01" } });
  await new Promise((r) => setTimeout(r, 500));
  await tg.processUpdate({ update_id: ++id, message: { chat: { id: 42 }, from: { id: 42 }, text: "VENDER TUDO" } });
  await run; await tg.jobIdle();
  const out = sent.map((s) => s.text).join("\n");
  delays.buy = 10;
  has(out, /Parando <b>Comprar<\/b>/);
  has(out, /Comprado 0\.0100 SOL em 1 carteiras[\s\S]*interrompido pelo Parar/);
  has(out, /Vendido 100% em 1 carteiras/);
  assert.equal(await held(), 0);
});
await step("VENDER TUDO sem token nas carteiras", async () => {
  has(await msg("vender tudo"), /Nada para vender/);
  assert.ok(bigRemoved());
});
await step("VENDER TUDO com 1 carteira sempre falhando avisa e mantém o botão", async () => {
  for (const w of wallets()) lam.set(w, 30_000_000);
  await msg("comprar 0.01");
  failSell.add(wallets()[2]);
  const out = await msg("VENDER TUDO");
  failSell.clear();
  has(out, /Vendido 100% em 39 carteiras[\s\S]*1 falhas · último erro: curva ocupada[\s\S]*1 carteiras ainda com token\. Consulte Status/);
  assert.ok(!bigRemoved());
  has(await msg("VENDER TUDO"), /Vendido 100% em 1 carteiras/);
  assert.equal(await held(), 0);
});
await step("Saldo e Carteiras", async () => {
  has(await msg("Saldo"), /principal <b>[\d.]+ SOL[\s\S]*em 40/);
  assert.equal((await msg("Carteiras")).split("\n").length, 40);
});
await step("Status com token mostra na curva e carteiras com token", async () => has(await msg("Status"), /na curva[\s\S]*token em 0 carteiras/));
await step("Master mostra e recusa trocar", async () => {
  has(await msg("Master"), new RegExp(MASTER.toBase58()));
  has(await msg(`master ${Keypair.generate().publicKey.toBase58()}`), /Falhou: O endereço informado difere/);
});
await step("Sacar fecha as contas de token e preserva a principal", async () => {
  const masterBefore = get(MASTER.toBase58());
  const fundingBefore = get(legacyFunding);
  has(await msg("Sacar"), /Sacar SOL/);
  const out = await msg("Confirmar");
  has(out, /Recolhido [\d.]+ SOL em \d+ envios\nrestam 0\.0000/);
  for (const a of await atas()) assert.equal(tokens.has(a), false, "conta de token ficou aberta");
  for (const w of wallets()) assert.equal(get(w), 0);
  assert.equal(get(legacyFunding), fundingBefore);
  assert.ok(get(MASTER.toBase58()) > masterBefore);
});
await step("Sacar sem nada", async () => { await msg("Sacar"); has(await msg("Confirmar"), /em 0 envios/); });
await step("HTML recusado pelo Telegram é reenviado sem formatação", async () => {
  failHtmlOnce = true;
  const out = await msg("/start");
  has(out, /HUSH · REAL/);
  assert.ok(!out.includes("<b>"));
});
await step("venda com confirmação demorada debita uma vez e grava finalized", async () => {
  const { sendFast } = await import(path.join(repo, "lib.ts"));
  const { SystemProgram: SP } = await import("@solana/web3.js");
  const payer = Keypair.generate(), to = Keypair.generate().publicKey;
  lam.set(payer.publicKey.toBase58(), 10_000_000);
  const c = (await import(path.join(repo, "lib.ts"))).conn as any;
  const realConfirm = c.confirmTransaction;
  c.confirmTransaction = async () => { await new Promise((r) => setTimeout(r, 3400)); return { value: { err: null } }; };
  try {
    const t0 = Date.now();
    const sig = await sendFast(payer, [SP.transfer({ fromPubkey: payer.publicKey, toPubkey: to, lamports: 1_000_000 })]);
    assert.ok(Date.now() - t0 < 5000);
    assert.equal(get(to.toBase58()), 1_000_000, "transferência aplicada mais de uma vez");
    const row = db.prepare("SELECT status, operation FROM wallet_transfers WHERE signature = ?").get(sig) as any;
    assert.deepEqual([row.status, row.operation], ["finalized", "sell"]);
  } finally { c.confirmTransaction = realConfirm; }
});
await step("transações gravadas e concluídas", async () => {
  const rows = db.prepare("SELECT status, count(*) n FROM wallet_transfers GROUP BY status").all() as any[];
  for (const r of rows) assert.ok(r.status === "finalized", `status ${r.status}`);
});

await step("--limit 3: compra, venda e saque isolam os três primeiros endereços", async () => {
  const { setWalletLimit } = await import("../engine.js");
  const all = wallets();
  const fundingBefore = get(legacyFunding);
  for (const w of all) lam.set(w, 100_000_000);
  setWalletLimit(3);
  try {
    assert.deepEqual(wallets(), all.slice(0, 3));
    has(await msg("comprar 0.01"), /Comprado 0\.0300 SOL em 3 carteiras/);
    const boughtAt = await atas();
    boughtAt.forEach(a => assert.ok((tokens.get(a) ?? 0n) > 0n));
    has(await msg("Vender resto"), /Vendido 100% em 3 carteiras/);
    boughtAt.forEach(a => assert.equal(tokens.get(a), 0n));
    const before = get(MASTER.toBase58());
    await msg("Sacar");
    await msg("Cancelar");
    has(await msg("Confirmar"), /Nada pendente/);
    assert.equal(get(MASTER.toBase58()), before);
    await msg("Sacar");
    has(await msg("Confirmar"), /em 3 envios/);
    const received = get(MASTER.toBase58()) - before;
    assert.equal(received, 300_000_000 - 9 * FEE);
    console.log(`Protocolo falso: compradas 3 × 0,01 SOL; vendidas 3 posições; cancelamento sem débito; saque creditou ${received} lamports; 37 carteiras fora do limite.`);
    for (const w of all.slice(0, 3)) assert.equal(get(w), 0);
    for (const w of all.slice(3)) assert.equal(get(w), 100_000_000);
    assert.equal(get(legacyFunding), fundingBefore);
  } finally { setWalletLimit(undefined); }
});
await step("compra serial respeita o teto e escala 12/20/22", async () => {
  const { CFG } = await import("../config.js");
  const { PriceRejectedError } = await import("../transfers.js");
  const budget = CFG.maxSpendSol;
  const original = chain.buy;
  const attempts = new Map<string, number[]>();
  for (const w of wallets()) lam.set(w, 100_000_000);
  try {
    CFG.maxSpendSol = 0.025;
    chain.buy = async (wallet: Keypair, sol: number, tolerance: number) => {
      assert.equal(sol, 0.01);
      const address = wallet.publicKey.toBase58();
      const values = attempts.get(address) ?? [];
      values.push(tolerance);
      attempts.set(address, values);
      if (values.length < 3) throw new PriceRejectedError("slippage simulado");
      return "fake";
    };
    has(await msg("comprar 0.01"), /Comprado 0\.0200 SOL em 2 carteiras/);
    assert.equal(attempts.size, 2);
    for (const values of attempts.values()) assert.deepEqual(values, [12, 20, 22]);
  } finally { CFG.maxSpendSol = budget; chain.buy = original; }
});
await step("Comprar calcula o disponível por carteira e protege cinco taxas de venda", async () => {
  const { setWalletLimit } = await import("../engine.js");
  const original = chain.buy;
  setWalletLimit(3);
  const keys = wallets();
  const sizes = new Map<string, number>();
  try {
    [35_000_000, 21_000_000, 7_000_000].forEach((balance, i) => lam.set(keys[i], balance));
    chain.buy = async (wallet: Keypair, sol: number) => {
      const key = wallet.publicKey.toBase58();
      const amount = Math.round(sol * 1e9);
      sizes.set(key, amount);
      // Simula o débito máximo da ordem e o depósito da nova conta SPL.
      setLam(key, get(key) - Math.ceil(amount * 122 / 100) - RENT - 72_500);
      assert.ok(get(key) - 5 * 155_000 >= 6_000_000);
      return "fake";
    };
    has(await msg("Comprar"), /em 2 carteiras.*1 puladas/);
    assert.equal(sizes.get(keys[0]), testProgram.equals(TOKEN_PROGRAM_ID) ? 21_082_045 : 21_053_520);
    assert.equal(sizes.get(keys[1]), testProgram.equals(TOKEN_PROGRAM_ID) ? 9_606_635 : 9_578_110);
    assert.ok(!sizes.has(keys[2]));
    has(await msg("Confirmar"), /Nada pendente/);
  } finally { setWalletLimit(undefined); chain.buy = original; }
});
await step("Parar durante a preparação impede todas as compras", async () => {
  const read = conn.getMultipleAccountsInfo;
  let started!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  conn.getMultipleAccountsInfo = async (...args) => { started(); await gate; return read.apply(conn, args); };
  try {
    const run = msg("Comprar");
    await entered;
    await tg.processUpdate({ message: { from: { id: 42 }, chat: { id: 42 }, text: "Parar" } });
    release();
    const output = await run;
    has(output, /Comprado 0\.0000 SOL em 0 carteiras[\s\S]*interrompido/);
  } finally { release(); conn.getMultipleAccountsInfo = read; }
});
await step("Parar no primeiro lote informa exatamente cinco carteiras financiadas", async () => {
  for (const w of wallets()) lam.set(w, 0);
  lam.set(funding, 2e9);
  const send = conn.sendRawTransaction;
  conn.sendRawTransaction = async (...args) => {
    const sig = await send.apply(conn, args);
    await tg.processUpdate({ message: { from: { id: 42 }, chat: { id: 42 }, text: "Parar" } });
    return sig;
  };
  try {
    has(await msg("abastecer 0.02"), /0\.1000 SOL em 1 transação. 5 carteiras financiadas[\s\S]*interrompido/);
    assert.equal(wallets().filter(w => get(w) > 0).length, 5);
    conn.sendRawTransaction = send;
    has(await msg("abastecer 0.02"), /35 carteiras financiadas/);
    for (const w of wallets()) assert.equal(get(w), 20_000_000);

  } finally { conn.sendRawTransaction = send; }
});
await step("status processed e timeout preservam pending; expiração exige duas leituras", async () => {
  const { sendFast } = await import("../lib.js");
  const { refreshPendingTransfers } = await import("../transfers.js");
  const { SystemProgram } = await import("@solana/web3.js");
  const w = Keypair.generate();
  lam.set(w.publicKey.toBase58(), 10_000_000);
  const destination = Keypair.generate().publicKey;
  const confirm = conn.confirmTransaction, status = conn.getSignatureStatuses, height = conn.getBlockHeight;
  try {
    conn.confirmTransaction = async () => { throw new Error("timeout falso"); };
    conn.getSignatureStatuses = async () => ({ context: {slot: 1}, value: [{ confirmationStatus: "processed", slot: 1, err: null, confirmations: 0 }] });
    await assert.rejects(sendFast(w, [SystemProgram.transfer({ fromPubkey: w.publicKey, toPubkey: destination, lamports: 1_000_000 })]), /pendente/);
    const state = () => db.prepare("SELECT status FROM wallet_transfers WHERE sender=?").pluck().get(w.publicKey.toBase58());
    assert.equal(state(), "pending");
    let reads = 0;
    conn.getSignatureStatuses = async () => { reads++; return { context: {slot: 1}, value: [null] }; };
    assert.equal(await refreshPendingTransfers(conn, w.publicKey.toBase58()), true);
    conn.getBlockHeight = async () => 1e9 + 1;
    reads = 0;
    assert.equal(await refreshPendingTransfers(conn, w.publicKey.toBase58()), false);
    assert.equal(reads, 2);
    assert.equal(state(), "expired");
  } finally { conn.confirmTransaction = confirm; conn.getSignatureStatuses = status; conn.getBlockHeight = height; }
});

await step("venda recusada no preflight não transmite nem debita", async () => {
  const { sendFast } = await import("../lib.js");
  const payer = Keypair.generate(), to = Keypair.generate().publicKey;
  const address = payer.publicKey.toBase58();
  lam.set(address, 10_000_000);
  const send = conn.sendRawTransaction;
  let preflights = 0;
  conn.sendRawTransaction = async (raw, options) => {
    if (options?.skipPreflight) return send.call(conn, raw, options);
    preflights++;
    throw new SendTransactionError({ action: "simulate", signature: "", transactionMessage: "Transaction simulation failed: frozen account" });
  };
  try {
    await assert.rejects(sendFast(payer, [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: to, lamports: 1_000_000 })]), /frozen account/);
    assert.equal(preflights, 1);
    assert.equal(get(address), 10_000_000);
    assert.equal(get(to.toBase58()), 0);
    assert.equal(db.prepare("SELECT status FROM wallet_transfers WHERE sender=?").pluck().get(address), "failed");
  } finally { conn.sendRawTransaction = send; }
});
await step("saldo fora da conta associada fica pendente e impede Tudo vendido", async () => {
  const { holdings, setWalletLimit } = await import("../engine.js");
  const query = conn.getTokenAccountsByOwner;
  const other = Keypair.generate().publicKey;
  const data = Buffer.alloc(165);
  data.writeBigUInt64LE(17n, 64);
  data[108] = 1;
  setWalletLimit(1);
  conn.getTokenAccountsByOwner = async () => ({ context: { slot: 1 }, value: [{ pubkey: other,
    account: { data, owner: testProgram, executable: false, lamports: RENT } }] });
  try {
    assert.deepEqual(await holdings(), { wallets: 1, total: 17n });
    const out = await msg("VENDER TUDO");
    assert.ok(out.includes(wallets()[0]));
    assert.doesNotMatch(out, /Tudo vendido|Agora use Sacar|Nada para vender/);
  } finally { conn.getTokenAccountsByOwner = query; setWalletLimit(undefined); }
});

await step("erro finalizado na rede cobra uma única taxa e conserva os tokens", async () => {
  const { setWalletLimit } = await import("../engine.js");
  const { sendFast } = await import("../lib.js");
  const sell = chain.sell, send = conn.sendRawTransaction, confirm = conn.confirmTransaction;
  setWalletLimit(1);
  const [address] = wallets(), [ata] = await atas();
  lam.set(address, 30_000_000);
  tokens.set(ata, 70n);
  let attempts = 0;
  conn.sendRawTransaction = async (raw, options) => {
    assert.ok(!options?.skipPreflight);
    attempts++;
    setLam(address, get(address) - 155_000);
    return bs58.encode(Transaction.from(raw).signature!);
  };
  conn.confirmTransaction = async () => ({ context: { slot: 2 }, value: { err: { InstructionError: [2, { Custom: 6003 }] } } });
  chain.sell = async (w: Keypair) => sendFast(w, [SystemProgram.transfer({
    fromPubkey: w.publicKey, toPubkey: MASTER, lamports: 1_000_000,
  })]);
  try {
    const out = await msg("Vender");
    assert.ok(out.includes(address));
    assert.match(out, /Transação finalizada com erro/);
    assert.doesNotMatch(out, /Tudo vendido|Agora use Sacar/);
    assert.equal(attempts, 1);
    assert.equal(get(address), 29_845_000);
    assert.equal(tokens.get(ata), 70n);
  } finally {
    conn.sendRawTransaction = send; conn.confirmTransaction = confirm; chain.sell = sell; setWalletLimit(undefined);
  }
});
await step("mint salvo que migrou bloqueia compra e venda antes do envio", async () => {
  const status = chain.curveStatus, buy = chain.buy, sell = chain.sell;
  let sentOrders = 0;
  chain.curveStatus = async () => "migrated";
  chain.buy = chain.sell = async () => { sentOrders++; return "fake"; };
  try {
    has(await msg("Comprar"), /Curva indisponível/);
    has(await msg("Vender"), /Curva indisponível/);
    assert.equal(sentOrders, 0);
  } finally { chain.curveStatus = status; chain.buy = buy; chain.sell = sell; }
});

await step("reentrega do mesmo clique após reinício não debita a master novamente", async () => {
  const { setWalletLimit } = await import("../engine.js");
  setWalletLimit(3);
  lam.set(funding, 2e9);
  const update = { update_id: ++id, callback_query: { id: "7570398855", from: { id: 42 },
    message: { chat: { id: 42 } }, data: "fund:0.01" } };
  try {
    await tg.processUpdate(update); await tg.jobIdle();
    const after = get(funding);
    assert.equal(after, 2e9 - 30_000_000 - FEE);
    tg.boot();
    await tg.processUpdate(update); await tg.jobIdle();
    assert.equal(get(funding), after);
  } finally { setWalletLimit(undefined); }
});

await step("ordem antiga por mensagem ou botão não movimenta fundos", async () => {
  const before = get(funding);
  const date = Math.floor(Date.now() / 1000) - 130;
  const chat = { id: 42, type: "private" };
  const from = { id: 42 };
  for (const update of [
    { message: { date, chat, from, text: "/abastecer\n0.01" } },
    { callback_query: { id: "old", from, message: { date, chat }, data: "fund:0.01" } },
  ]) {
    sent.length = 0;
    await tg.processUpdate({ update_id: ++id, ...update });
    await tg.jobIdle();
    assert.equal(get(funding), before);
    assert.ok(sent.some(s => s.text?.includes("vencido")));
  }
});

async function confirmPreview() {
  const button = sent.find(s => s.markup?.inline_keyboard?.[0]?.[0]?.callback_data?.startsWith("confirm:"));
  assert.ok(button, "prévia sem botão");
  const data = button.markup.inline_keyboard[0][0].callback_data;
  sent.length = 0;
  await tg.processUpdate({ callback_query: { id: String(++id), from: { id: 42 }, data,
    message: { date: Math.floor(Date.now() / 1000), chat: { id: 42, type: "private" } } } });
  await tg.jobIdle();
  return sent.map(s => s.text).join(" ");
}

await step("divisão bloqueia saldo baixo e exige confirmação vinculada à prévia", async () => {
  lam.set(funding, 116347820);
  has(await msg("/dividir"), /Saldo insuficiente/);
  assert.equal(get(funding), 116347820);
  lam.set(funding, 2e9);
  has(await msg("/dividir"), /40 créditos/);
  has(await msg("confirmar"), /botão Confirmar/);
  await msg("cancelar");
  assert.equal(get(funding), 2e9);
});

await step("mudança de saldo invalida a divisão antes do envio", async () => {
  await msg("/dividir");
  lam.set(funding, 2e9 + 7);
  has(await confirmPreview(), /Saldo ou taxa mudou/);
  assert.equal(get(funding), 2e9 + 7);
});

await step("taxa alterada após a prévia impede o primeiro lote", async () => {
  const before = get(funding);
  await msg("/dividir");
  const quote = conn.getFeeForMessage;
  conn.getFeeForMessage = async () => ({ context: { slot: 1 }, value: FEE + 1 });
  try {
    has(await confirmPreview(), /Saldo ou taxa mudou/);
    assert.equal(get(funding), before);
    assert.equal(store.getSetting("active_master_distribution"), undefined);
  } finally { conn.getFeeForMessage = quote; }
});

await step("divisão retoma só os lotes restantes e preserva reserva e arredondamento", async () => {
  const initial = 2e9 + 7;
  lam.set(funding, initial);
  for (const w of wallets()) lam.set(w, 0);
  await msg("/dividir");
  const send = conn.sendRawTransaction;
  conn.sendRawTransaction = async (...args) => {
    const sig = await send.apply(conn, args);
    await tg.processUpdate({ message: { from: { id: 42 }, chat: { id: 42 }, text: "Parar" } });
    return sig;
  };
  try { has(await confirmPreview(), /5 carteiras.*Interrompido/); }
  finally { conn.sendRawTransaction = send; }
  has(await msg("/dividir"), /35 créditos/);
  has(await confirmPreview(), /35 carteiras/);
  for (const w of wallets()) assert.equal(get(w), Math.floor((initial - 5e7 - 8 * FEE) / 40));
  assert.equal(get(funding), 5e7 + 7);
  assert.equal(store.getSetting("active_master_distribution"), undefined);
});

await step("40 compras em ordem com no máximo uma em andamento", async () => {
  const buy = chain.buy;
  const order: string[] = [];
  let active = 0, peak = 0;
  for (const w of wallets()) lam.set(w, 50_000_000);
  try {
    chain.buy = async (w: Keypair) => {
      peak = Math.max(peak, ++active);
      await new Promise(r => setTimeout(r, 3));
      order.push(w.publicKey.toBase58());
      active--;
      return "fake";
    };
    has(await msg("/comprar 0.01"), /em 40 carteiras/);
    assert.equal(peak, 1);
    assert.deepEqual(order, wallets());
  } finally { chain.buy = buy; }
});

await step("falha da RPC interrompe a fila sem aumentar tolerância ou repetir ordem", async () => {
  const buy = chain.buy;
  const attempts: number[] = [];
  try {
    chain.buy = async (_: Keypair, sol: number, tolerance: number) => {
      attempts.push(tolerance);
      throw new Error("429 Too Many Requests");
    };
    has(await msg("/comprar 0.01"), /Fila interrompida.*39 carteiras/);
    assert.deepEqual(attempts, [12]);
  } finally { chain.buy = buy; }
});

await step("resposta perdida na segunda assinatura interrompe a fila e bloqueia novo lote", async () => {
  const { send } = await import("../lib.js");
  const { refreshPendingTransfers } = await import("../transfers.js");
  const originalBuy = chain.buy, originalSend = conn.sendRawTransaction;
  const target = Keypair.generate().publicKey;
  const senders: string[] = [];
  let submitted = 0;
  try {
    chain.buy = async (w: Keypair) => {
      senders.push(w.publicKey.toBase58());
      return send(w, [SystemProgram.transfer({ fromPubkey: w.publicKey, toPubkey: target, lamports: 1_000_000 })]);
    };
    conn.sendRawTransaction = async (...args) => {
      if (++submitted === 2) throw new Error("resposta perdida");
      return originalSend.apply(conn, args);
    };
    has(await msg("/comprar 0.01"), /Fila interrompida.*38 carteiras/);
    has(await msg("/comprar 0.01"), /Assinatura pendente de reconciliação/);
    assert.deepEqual(senders, wallets().slice(0, 2));
    assert.equal(submitted, 2);
    assert.equal(get(target.toBase58()), 1_000_000);
    const sig = db.prepare("SELECT signature FROM wallet_transfers WHERE sender=? AND status='pending'").pluck().get(senders[1]);
    assert.ok(sig);
    statuses.set(String(sig), { confirmationStatus: "finalized", slot: 1, err: { cancelled: true } });
    assert.equal(await refreshPendingTransfers(conn, senders[1]), false);
  } finally { chain.buy = originalBuy; conn.sendRawTransaction = originalSend; }
});

await step("lote assina e envia em série sem esperar finalização individual e exclui falha final", async () => {
  const { send } = await import("../lib.js");
  const { setWalletLimit } = await import("../engine.js");
  const originalBuy = chain.buy, read = conn.getSignatureStatuses, tx = conn.sendRawTransaction;
  const target = Keypair.generate().publicKey;
  const sentSigs: string[] = [];
  const queried: number[] = [];
  setWalletLimit(3);
  for (const key of wallets()) lam.set(key, 50_000_000);
  try {
    chain.buy = async (w: Keypair, _sol: number, _t: number, _p: PublicKey, signal: AbortSignal, batch: any) =>
      send(w, [SystemProgram.transfer({ fromPubkey: w.publicKey, toPubkey: target, lamports: 1_000_000 })], 150000, signal, batch);
    conn.sendRawTransaction = async (...args) => {
      const sig = await tx.apply(conn, args);
      sentSigs.push(sig);
      return sig;
    };
    conn.getSignatureStatuses = async (sigs) => {
      queried.push(sentSigs.length);
      const state = await read.call(conn, sigs);
      if (state.value[1]) state.value[1].err = { instruction: 1 };
      return state;
    };
    const out = await msg("comprar 0.01");
    assert.deepEqual(queried, [3]);
    assert.equal(new Set(sentSigs).size, 3);
    has(out, /Comprado 0\.0200 SOL em 2 carteiras\n1 falhas/);
    has(out, /Intervalo máximo entre envios aceitos/);
    const states = sentSigs.map(sig => db.prepare("SELECT status FROM wallet_transfers WHERE signature=?").pluck().get(sig));
    assert.deepEqual(states, ["finalized", "failed", "finalized"]);
  } finally { setWalletLimit(undefined); conn.getSignatureStatuses = read; conn.sendRawTransaction = tx; chain.buy = originalBuy; }
});

await step("pendência de venda não vira sucesso nem gera retransmissão", async () => {
  const { TradeBatch } = await import("../transfers.js");
  const { sendFast } = await import("../lib.js");
  const batch = new TradeBatch(), w = Keypair.generate(), target = Keypair.generate().publicKey;
  lam.set(w.publicKey.toBase58(), 30_000_000);
  const sig = await sendFast(w, [SystemProgram.transfer({ fromPubkey: w.publicKey, toPubkey: target, lamports: 1_000_000 })], undefined, batch);
  const original = statuses.get(sig);
  statuses.set(sig, { ...original, confirmationStatus: "confirmed" });
  const issues = await batch.finish(conn, 0);
  assert.ok(issues.has(w.publicKey.toBase58()));
  assert.equal(db.prepare("SELECT status FROM wallet_transfers WHERE signature=?").pluck().get(sig), "pending");
  statuses.set(sig, original);
  assert.equal((await batch.finish(conn, 0)).size, 0);
  assert.equal(get(target.toBase58()), 1_000_000);
});

await step("venda envia uma por vez e consulta as três assinaturas juntas", async () => {
  const { setWalletLimit } = await import("../engine.js");
  const { sendFast } = await import("../lib.js");
  const sell = chain.sell, read = conn.getSignatureStatuses;
  const target = Keypair.generate().publicKey;
  const order: string[] = [];
  const queries: number[] = [];
  let active = 0, peak = 0;
  setWalletLimit(3);
  try {
    const keys = wallets();
    const accounts = await atas();
    keys.forEach((key, i) => { lam.set(key, 50_000_000); tokens.set(accounts[i], 100n); });
    chain.sell = async (w: Keypair, amount: bigint, _t: number, _p: PublicKey, signal: AbortSignal, batch: any) => {
      peak = Math.max(peak, ++active);
      const sig = await sendFast(w, [SystemProgram.transfer({ fromPubkey: w.publicKey, toPubkey: target, lamports: 1_000_000 })], signal, batch);
      const address = w.publicKey.toBase58();
      order.push(address);
      tokens.set(accounts[keys.indexOf(address)], 100n - amount);
      active--;
      return sig;
    };
    conn.getSignatureStatuses = async sigs => {
      queries.push(sigs.length);
      return read.call(conn, sigs);
    };
    const out = await msg("/vender");
    has(out, /Vendido 100% em 3 carteiras/);
    assert.deepEqual(queries, [3]);
    assert.equal(peak, 1);
    assert.deepEqual(order, keys);
  } finally { chain.sell = sell; conn.getSignatureStatuses = read; setWalletLimit(undefined); }
});

// ---------- relatório ----------
for (const [name, ok, why] of results) console.log(`${ok ? "ok  " : "FAIL"} ${name}${why ? ` — ${why}` : ""}`);
const failed = results.filter((r) => !r[1]).length;
console.log(`\n${results.length - failed}/${results.length} passaram · Telegram e rede simulados`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
