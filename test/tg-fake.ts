// Teste prático falso do controle por Telegram.
// Telegram e Solana são simulados em memória; a RPC aponta para 127.0.0.1:9, então nada sai da máquina.
// Rodar: npm run test:tg
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Keypair, PublicKey, SystemInstruction, SystemProgram, Transaction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddress } from "@solana/spl-token";
import bs58 from "bs58";

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hush-tg-fake-"));
process.chdir(tmp);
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

// ---------- Solana falsa ----------
const RENT = 2_039_280;
const RENT_MIN = 890_880;
const FEE = 5_000;
const lam = new Map<string, number>();
const tokens = new Map<string, bigint>();
const statuses = new Map<string, any>();
const failBuy = new Set<string>();
const failSell = new Set<string>();
const failSellOnce = new Set<string>();
const get = (k: string) => lam.get(k) ?? 0;
function setLam(k: string, v: number) {
  if (v < 0) throw new Error(`saldo insuficiente em ${k.slice(0, 6)}`);
  if (v > 0 && v < RENT_MIN) throw new Error(`conta ${k.slice(0, 6)} ficaria abaixo do mínimo de rent (${v})`);
  lam.set(k, v);
}

const { conn } = await import(path.join(repo, "lib.ts"));
const c = conn as any;
c.getGenesisHash = async () => "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
c.getMultipleAccountsInfo = async (ks: PublicKey[]) =>
  ks.map((k) => (get(k.toBase58()) ? { lamports: get(k.toBase58()) } : null));
c.getBalance = async (k: PublicKey) => get(k.toBase58());
c.getAccountInfo = async (k: PublicKey) => {
  const s = k.toBase58();
  if (tokens.has(s)) return { lamports: RENT, data: Buffer.alloc(165) };
  return get(s) ? { lamports: get(s), data: Buffer.alloc(0) } : null;
};
c.getTokenAccountBalance = async (k: PublicKey) => {
  const t = tokens.get(k.toBase58());
  if (t === undefined) throw new Error("could not find account");
  return { value: { amount: t.toString() } };
};
c.getLatestBlockhash = async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1e9 });
c.getFeeForMessage = async () => ({ value: FEE });
c.getSignatureStatuses = async ([s]: string[]) => ({ value: [statuses.get(s) ?? null] });
c.getBlockHeight = async () => 1;
c.confirmTransaction = async () => ({ value: { err: null } });
c.sendRawTransaction = async (raw: Buffer) => {
  const tx = Transaction.from(raw);
  if (!tx.verifySignatures()) throw new Error("assinatura inválida ou faltando");
  const snapshot = new Map(lam), tsnap = new Map(tokens);
  try {
    setLam(tx.feePayer!.toBase58(), get(tx.feePayer!.toBase58()) - FEE);
    for (const ix of tx.instructions) {
      if (ix.programId.equals(SystemProgram.programId)) {
        const t = SystemInstruction.decodeTransfer(ix);
        const from = t.fromPubkey.toBase58(), to = t.toPubkey.toBase58();
        setLam(from, get(from) - Number(t.lamports));
        setLam(to, get(to) + Number(t.lamports));
      } else if (ix.programId.equals(TOKEN_PROGRAM_ID)) {
        const acc = ix.keys[0].pubkey.toBase58(), dest = ix.keys[1].pubkey.toBase58();
        if ((tokens.get(acc) ?? -1n) !== 0n) throw new Error("close de conta com token (non-native account can only be closed if its balance is zero)");
        tokens.delete(acc);
        setLam(dest, get(dest) + RENT);
      } else throw new Error(`programa inesperado ${ix.programId.toBase58()}`);
    }
  } catch (e) {
    lam.clear(); snapshot.forEach((v, k) => lam.set(k, v));
    tokens.clear(); tsnap.forEach((v, k) => tokens.set(k, v));
    throw e;
  }
  const sig = bs58.encode(tx.signature!);
  statuses.set(sig, { confirmationStatus: "finalized", err: null, slot: 1, confirmations: null });
  return sig;
};

const ACTIVE = Keypair.generate().publicKey;
const MIGRATED = Keypair.generate().publicKey;
const { chain, operational, fundingAddress } = await import(path.join(repo, "engine.ts"));
const PRICE = 30n; // tokens brutos por lamport
chain.curveStatus = async (m: PublicKey) =>
  m.equals(ACTIVE) ? "active" : m.equals(MIGRATED) ? "migrated" : "missing";
chain.buy = async (w: Keypair, sol: number) => {
  const me = w.publicKey.toBase58();
  await new Promise((r) => setTimeout(r, 2000)); // tempo de rede: com 20 em paralelo, o Parar pega o 1º lote
  if (failBuy.has(me)) throw new Error("slippage excedido (falso)");
  const ata = (await getAssociatedTokenAddress(ACTIVE, w.publicKey)).toBase58();
  const cost = Math.floor(sol * 1e9) + FEE + (tokens.has(ata) ? 0 : RENT);
  setLam(me, get(me) - cost);
  tokens.set(ata, (tokens.get(ata) ?? 0n) + BigInt(Math.floor(sol * 1e9)) * PRICE);
  return "fake-buy";
};
chain.sell = async (w: Keypair, amount: bigint) => {
  const me = w.publicKey.toBase58();
  if (failSell.has(me)) throw new Error("curva ocupada (falso)");
  if (failSellOnce.delete(me)) throw new Error("slippage na venda (falso)");
  const ata = (await getAssociatedTokenAddress(ACTIVE, w.publicKey)).toBase58();
  const held = tokens.get(ata) ?? 0n;
  if (amount > held) throw new Error("venda maior que o saldo");
  tokens.set(ata, held - amount);
  setLam(me, get(me) + Number(amount / PRICE) - FEE);
  return "fake-sell";
};

const store = await import(path.join(repo, "wallet-store.ts"));
const { db } = await import(path.join(repo, "db.ts"));
const MASTER = Keypair.generate().publicKey;
store.loadFarm(40);
store.configureMaster(MASTER.toBase58());
const tg = await import(path.join(repo, "tg.ts"));
tg.boot();

// ---------- roteiro ----------
let id = 0;
const results: [string, boolean, string][] = [];
async function msg(text: string, from = 42) {
  sent.length = 0;
  await tg.processUpdate({ update_id: ++id, message: { from: { id: from }, text } });
  await tg.jobIdle();
  return sent.map((s) => s.text).join("\n---\n");
}
async function step(name: string, fn: () => Promise<void>) {
  try { await fn(); results.push([name, true, ""]); }
  catch (e: any) { results.push([name, false, e.message.split("\n")[0]]); }
}
const has = (out: string, re: RegExp) => assert.match(out, re, `saída: ${out.slice(0, 300)}`);
const wallets = () => operational() as string[];
const atas = async () => Promise.all(wallets().map(async (w) => (await getAssociatedTokenAddress(ACTIVE, new PublicKey(w))).toBase58()));
const funding = fundingAddress().toBase58();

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
await step("Abastecer sem SOL diz quanto falta", async () => has(await msg("fund:0.035"), /Falta SOL[\s\S]*mande mais <b>1\.45/));
await step("Abastecer valor inválido", async () => has(await msg("abastecer 9"), /inválido/));
lam.set(funding, 2e9);
await step("Abastecer 0.035 pede confirmação", async () => has(await msg("fund:0.035"), /Abastecer 40 carteiras[\s\S]*envia <b>1\.4000/));
await step("Confirmar abastece as 40", async () => {
  has(await msg("Confirmar"), /Abastecido 1\.4000 SOL em 8 transações/);
  for (const w of wallets()) assert.equal(get(w), 35_000_000);
});
await step("Abastecer de novo: já têm", async () => has(await msg("fund:0.035"), /já têm/));
await step("Confirmar sem pendência", async () => has(await msg("Confirmar"), /Nada pendente/));
await step("confirmação expira em 2 min", async () => {
  await msg("buy:0.01");
  const real = Date.now;
  Date.now = () => real() + 121_000;
  try { has(await msg("Confirmar"), /expirou/); } finally { Date.now = real; }
});
await step("Cancelar limpa a pendência", async () => {
  await msg("buy:0.01");
  has(await msg("Cancelar"), /Cancelado/);
  has(await msg("Confirmar"), /Nada pendente/);
});
await step("Comprar valor acima do limite", async () => has(await msg("comprar 5"), /inválido/));
await step("Comprar com valor maior que o saldo: nenhuma carteira", async () => has(await msg("comprar 0.2"), /Nenhuma carteira/));
await step("Comprar 0,01 com vírgula pede confirmação", async () => has(await msg("comprar 0,01"), /Comprar <b>0\.01 SOL<\/b> em 40 carteiras/));
failBuy.add(wallets()[3]);
await step("Confirmar compra: 39 ok, 1 falha com motivo", async () => {
  has(await msg("Confirmar"), /Comprado 0\.3900 SOL em 39 carteiras[\s\S]*1 falhas · último erro: slippage/);
});
failBuy.clear();
await step("trava ocupada por outro processo bloqueia", async () => {
  db.prepare("INSERT OR REPLACE INTO wallet_lock VALUES (1, ?)").run(process.ppid);
  await msg("buy:0.01");
  has(await msg("Confirmar"), /Bloqueado: Já existe uma operação/);
  db.prepare("DELETE FROM wallet_lock").run();
});
await step("Parar interrompe a compra no meio", async () => {
  await msg("buy:0.01");
  sent.length = 0;
  const run = tg.processUpdate({ update_id: ++id, message: { from: { id: 42 }, text: "Confirmar" } });
  await new Promise((r) => setTimeout(r, 1200));
  await tg.processUpdate({ update_id: ++id, message: { from: { id: 42 }, text: "Saldo" } });
  await tg.processUpdate({ update_id: ++id, message: { from: { id: 42 }, text: "buy:0.01" } });
  await tg.processUpdate({ update_id: ++id, message: { from: { id: 42 }, text: "Confirmar" } });
  await tg.processUpdate({ update_id: ++id, message: { from: { id: 42 }, text: "Parar" } });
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
  await msg("vender 10");
  sent.length = 0;
  const run = tg.processUpdate({ update_id: ++id, message: { from: { id: 42 }, text: "Confirmar" } });
  await new Promise((r) => setTimeout(r, 300));
  await tg.processUpdate({ update_id: ++id, message: { from: { id: 42 }, text: ACTIVE.toBase58() } });
  await run; await tg.jobIdle();
  has(sent.map((s) => s.text).join("\n"), /Não dá para trocar o token durante/);
});
await step("Vender 50% deixa metade", async () => {
  const before = await Promise.all((await atas()).map((a) => tokens.get(a) ?? 0n));
  const n = before.filter((t) => t > 0n).length;
  has(await msg("sell:50"), new RegExp(`Vender <b>50%</b> do token em ${n} carteiras`));
  has(await msg("Confirmar"), new RegExp(`Vendido 50% em ${n} carteiras`));
  const after = await Promise.all((await atas()).map((a) => tokens.get(a) ?? 0n));
  after.forEach((t, i) => assert.equal(t, before[i] - (before[i] * 5000n) / 10_000n));
});
await step("Vender percentual inválido", async () => has(await msg("vender 0"), /inválido/));
await step("Sacar com token: SOL sai, carteira com token guarda a taxa", async () => {
  const withTok = new Set<string>();
  const as = await atas();
  wallets().forEach((w, i) => { if ((tokens.get(as[i]) ?? 0n) > 0n) withTok.add(w); });
  has(await msg("sweep:bots"), new RegExp(`${withTok.size} carteiras ainda têm token`));
  has(await msg("Confirmar"), new RegExp(`Recolhido [\\d.]+ SOL[\\s\\S]*${withTok.size} carteiras com token ainda aberto`));
  for (const w of wallets()) assert.equal(get(w), withTok.has(w) ? 6_000_000 : 0, `carteira ${w.slice(0, 6)}`);
});
await step("Vender resto depois do Sacar: 1 falha com motivo, resto vende", async () => {
  failSell.add(wallets()[5]);
  has(await msg("Vender resto"), /Vender <b>100%<\/b>/);
  has(await msg("Confirmar"), /Vendido 100% em \d+ carteiras[\s\S]*1 falhas · último erro: curva ocupada/);
  failSell.clear();
  await msg("sell:100"); has(await msg("Confirmar"), /Vendido 100% em 1 carteiras/);
  for (const a of await atas()) assert.ok((tokens.get(a) ?? 0n) === 0n);
  has(await msg("sell:100"), /Nenhuma carteira tem esse token/);
});
const bigShown = () => sent.some((s) => s.markup?.keyboard?.[0]?.[0]?.text === "VENDER TUDO" && s.markup.keyboard.length === 1);
const bigRemoved = () => sent.some((s) => s.markup?.remove_keyboard === true);
const held = async () => (await atas()).reduce((n, a) => n + ((tokens.get(a) ?? 0n) > 0n ? 1 : 0), 0);
await step("depois de comprar aparece o botão grande VENDER TUDO", async () => {
  for (const w of wallets()) lam.set(w, 30_000_000);
  await msg("comprar 0.01");
  has(await msg("Confirmar"), /Comprado 0\.4000 SOL em 40 carteiras/);
  assert.ok(bigShown(), "botão grande não apareceu");
});
await step("Status com token nas carteiras mostra o botão grande", async () => {
  await msg("Status");
  assert.ok(bigShown());
});
await step("VENDER TUDO vende 100% sem confirmação e repete a que falhou", async () => {
  failSellOnce.add(wallets()[7]);
  const out = await msg("VENDER TUDO");
  has(out, /Vendido 100% em 40 carteiras\.\nAgora use Sacar/);
  assert.ok(!/Confirmar/.test(out) && !/falhas/.test(out), out);
  assert.equal(await held(), 0);
  assert.ok(bigRemoved(), "botão grande não saiu depois de vender");
});
await step("VENDER TUDO durante a compra para a compra e vende o que entrou", async () => {
  for (const w of wallets()) lam.set(w, 30_000_000);
  await msg("comprar 0.01");
  sent.length = 0;
  const run = tg.processUpdate({ update_id: ++id, message: { from: { id: 42 }, text: "Confirmar" } });
  await new Promise((r) => setTimeout(r, 500));
  await tg.processUpdate({ update_id: ++id, message: { from: { id: 42 }, text: "VENDER TUDO" } });
  await run; await tg.jobIdle();
  const out = sent.map((s) => s.text).join("\n");
  has(out, /Parando <b>Comprar<\/b>/);
  has(out, /Comprado 0\.2000 SOL em 20 carteiras[\s\S]*interrompido pelo Parar/);
  has(out, /Vendido 100% em 20 carteiras/);
  assert.equal(await held(), 0);
});
await step("VENDER TUDO sem token nas carteiras", async () => {
  has(await msg("vender tudo"), /Nada para vender/);
  assert.ok(bigRemoved());
});
await step("VENDER TUDO com 1 carteira sempre falhando avisa e mantém o botão", async () => {
  for (const w of wallets()) lam.set(w, 30_000_000);
  await msg("comprar 0.01"); await msg("Confirmar");
  failSell.add(wallets()[2]);
  const out = await msg("VENDER TUDO");
  failSell.clear();
  has(out, /Vendido 100% em 39 carteiras[\s\S]*1 falhas · último erro: curva ocupada[\s\S]*1 carteiras ainda com token: toque VENDER TUDO/);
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
await step("Sacar Tudo fecha as contas de token e esvazia principal", async () => {
  const masterBefore = get(MASTER.toBase58());
  has(await msg("sweep:all"), /com a principal/);
  const out = await msg("Confirmar");
  has(out, /Recolhido [\d.]+ SOL em \d+ envios\nrestam 0\.0000/);
  for (const a of await atas()) assert.equal(tokens.has(a), false, "conta de token ficou aberta");
  for (const w of wallets()) assert.equal(get(w), 0);
  assert.equal(get(funding), 0);
  assert.ok(get(MASTER.toBase58()) > masterBefore);
});
await step("Sacar sem nada", async () => has(await msg("sweep:all"), /Nada para recolher/));
await step("HTML recusado pelo Telegram é reenviado sem formatação", async () => {
  failHtmlOnce = true;
  const out = await msg("/start");
  has(out, /HUSH · REAL/);
  assert.ok(!out.includes("<b>"));
});
await step("transações gravadas e finalizadas", async () => {
  const rows = db.prepare("SELECT status, count(*) n FROM wallet_transfers GROUP BY status").all() as any[];
  assert.deepEqual(rows.map((r) => r.status), ["finalized"]);
});

// ---------- relatório ----------
const total = [...lam.values()].reduce((a, b) => a + b, 0);
for (const [name, ok, why] of results) console.log(`${ok ? "ok  " : "FAIL"} ${name}${why ? ` — ${why}` : ""}`);
const failed = results.filter((r) => !r[1]).length;
console.log(`\n${results.length - failed}/${results.length} passaram · master terminou com ${(get(MASTER.toBase58()) / 1e9).toFixed(4)} SOL de ${(total / 1e9).toFixed(4)} em circulação`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
