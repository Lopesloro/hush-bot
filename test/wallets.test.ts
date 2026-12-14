import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Keypair, PublicKey, SystemInstruction, Transaction, type Connection } from "@solana/web3.js";
import bs58 from "bs58";
import {
  AccountLayout, MintLayout, TOKEN_PROGRAM_ID, decodeTransferCheckedInstruction,
  decodeCloseAccountInstruction, getAssociatedTokenAddressSync,
} from "@solana/spl-token";

process.chdir(mkdtempSync(join(tmpdir(), "wallet-tests-")));
const { db, lockWalletOperations } = await import("../db.js");
const { configureMaster, loadFarm, loadFunding, recoveryWallets } = await import("../wallet-store.js");
const { recoverTransfers } = await import("../transfers.js");
const { sweepSol, sweepTokens } = await import("../wallets.js");

test("importa as carteiras antigas uma vez e conserva endereços e chaves", () => {
  const legacy = Keypair.generate();
  writeFileSync("wallets.json", JSON.stringify([bs58.encode(legacy.secretKey)]));
  const master = Keypair.generate().publicKey;
  configureMaster(master.toBase58());
  assert.throws(() => configureMaster(Keypair.generate().publicKey.toBase58()), /difere/);
  const first = loadFarm(3).map((key) => key.publicKey.toBase58());
  assert.deepEqual(loadFarm(3).map((key) => key.publicKey.toBase58()), first);
  assert.ok(first.includes(legacy.publicKey.toBase58()));
  const funding = loadFunding();
  assert.ok(loadFunding().publicKey.equals(funding.publicKey));
  assert.equal(recoveryWallets().length, 4);
  const unlock = lockWalletOperations();
  assert.throws(() => lockWalletOperations(), /andamento/);
  unlock();
});

function simulate(source: Keypair, destination: PublicKey, balance: number) {
  const fee = 7_321;
  const deliveries: Buffer[] = [];
  let finalized = false;
  let loseResponse = false;
  let failed = false;
  let reserved = balance;
  const rpc = {
    getBalance: async (address: PublicKey) => address.equals(source.publicKey) ? reserved : 0,
    getLatestBlockhash: async () => ({ blockhash: source.publicKey.toBase58(), lastValidBlockHeight: 10 }),
    getFeeForMessage: async () => ({ value: fee }),
    getSignatureStatuses: async () => ({
      value: [finalized ? { confirmationStatus: "finalized", err: failed ? "InsufficientFundsForRent" : null } : null],
    }),
    getBlockHeight: async () => 5,
    sendRawTransaction: async (bytes: Buffer) => {
      assert.ok(db.prepare("SELECT signature FROM wallet_transfers WHERE status = 'pending'").get());
      deliveries.push(bytes);
      const tx = Transaction.from(bytes);
      assert.ok(tx.verifySignatures());
      const transfer = SystemInstruction.decodeTransfer(tx.instructions[0]);
      assert.ok(transfer.toPubkey.equals(destination));
      assert.ok(transfer.fromPubkey.equals(source.publicKey));
      assert.equal(transfer.lamports, BigInt(tx.feePayer?.equals(source.publicKey) ? balance - fee : balance));
      finalized = true;
      if (!failed) reserved = 0;
      if (loseResponse) throw new Error("RPC indisponível após receber");
      return bs58.encode(tx.signature!);
    },
    confirmTransaction: async () => ({ value: { err: failed ? "InsufficientFundsForRent" : null } }),
  } as unknown as Connection;

  return { rpc, deliveries, loseResponse: () => { loseResponse = true; }, fail: () => { failed = true; } };
}

test("devolve o SOL para a master usando a taxa cotada e registra finalização", async () => {
  const source = Keypair.generate();
  const master = Keypair.generate().publicKey;
  const chain = simulate(source, master, 125_000);
  await sweepSol(chain.rpc, source, master);
  await sweepSol(chain.rpc, source, master);
  assert.equal(chain.deliveries.length, 1);
  assert.deepEqual(
    db.prepare("SELECT status, fee, amount FROM wallet_transfers WHERE sender = ?").get(source.publicKey.toBase58()),
    { status: "finalized", fee: 7_321, amount: "117679" },
  );
});

test("reconcilia envio aceito cuja resposta se perdeu, sem enviar de novo", async () => {
  const source = Keypair.generate();
  const master = Keypair.generate().publicKey;
  const chain = simulate(source, master, 90_000);
  chain.loseResponse();
  await assert.rejects(sweepSol(chain.rpc, source, master), /pendente/);
  await recoverTransfers(chain.rpc);
  await sweepSol(chain.rpc, source, master);
  assert.equal(chain.deliveries.length, 1);
  assert.deepEqual(db.prepare("SELECT status FROM wallet_transfers WHERE sender = ?").get(source.publicKey.toBase58()), {
    status: "finalized",
  });
});

test("cobra a taxa da conta de abastecimento quando o saldo é inferior à taxa", async () => {
  const source = Keypair.generate();
  const master = Keypair.generate().publicKey;
  const funding = Keypair.generate();
  const chain = simulate(source, master, 1000);
  await sweepSol(chain.rpc, source, master, funding);
  const tx = Transaction.from(chain.deliveries[0]);
  assert.ok(tx.feePayer?.equals(funding.publicKey));
  assert.equal(tx.signatures.length, 2);
});

test("registra uma falha da rede como falha e mantém o saldo pendente", async () => {
  const source = Keypair.generate();
  const master = Keypair.generate().publicKey;
  const chain = simulate(source, master, 150_000);
  chain.fail();
  await assert.rejects(sweepSol(chain.rpc, source, master), /finalizada com erro/);
  assert.equal(await chain.rpc.getBalance(source.publicKey), 150_000);
  assert.deepEqual(db.prepare("SELECT status FROM wallet_transfers WHERE sender = ?").get(source.publicKey.toBase58()), {
    status: "failed",
  });
});

test("encaminha tokens íntegros para a conta da master e recupera o depósito da conta antiga", async () => {
  const source = Keypair.generate();
  const funding = Keypair.generate();
  const master = Keypair.generate().publicKey;
  const mint = Keypair.generate().publicKey;
  const pubkey = Keypair.generate().publicKey;
  const data = Buffer.alloc(AccountLayout.span);
  const mintData = Buffer.alloc(MintLayout.span);
  const amount = 2n ** 55n;
  AccountLayout.encode({
    mint, owner: source.publicKey, amount, delegateOption: 0, delegate: PublicKey.default,
    state: 1, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0,
    closeAuthority: PublicKey.default,
  }, data);
  MintLayout.encode({
    mintAuthorityOption: 0, mintAuthority: PublicKey.default, supply: amount, decimals: 6,
    isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default,
  }, mintData);
  const account = { data, owner: TOKEN_PROGRAM_ID, executable: false, lamports: 2_039_280 };
  let sent = 0;
  const rpc = {
    getTokenAccountsByOwner: async (_address: PublicKey, { programId }: { programId: PublicKey }) => ({
      value: programId.equals(TOKEN_PROGRAM_ID) ? [{ pubkey, account }] : [],
    }),
    getAccountInfo: async () => ({ ...account, data: mintData }),
    getLatestBlockhash: async () => ({ blockhash: source.publicKey.toBase58(), lastValidBlockHeight: 10 }),
    getFeeForMessage: async () => ({ value: 10_000 }),
    getSignatureStatuses: async () => ({ value: [null] }),
    getBlockHeight: async () => 5,
    sendRawTransaction: async (bytes: Buffer) => {
      const tx = Transaction.from(bytes);
      assert.ok(tx.verifySignatures());
      assert.ok(tx.feePayer?.equals(funding.publicKey));
      const [, transfer, close] = tx.instructions;
      const decoded = decodeTransferCheckedInstruction(transfer);
      assert.equal(decoded.data.amount, amount);
      assert.ok(decoded.keys.destination.pubkey.equals(getAssociatedTokenAddressSync(mint, master)));
      assert.ok(decodeCloseAccountInstruction(close).keys.destination.pubkey.equals(master));
      sent++;
      return bs58.encode(tx.signature!);
    },
    confirmTransaction: async () => ({ value: { err: null } }),
  } as unknown as Connection;
  assert.deepEqual(await sweepTokens(rpc, source, master, funding, mint), []);
  assert.equal(sent, 1);
});
