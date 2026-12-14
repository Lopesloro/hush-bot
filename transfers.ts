import { Connection, Keypair, Transaction, type PublicKey, type TransactionInstruction } from "@solana/web3.js";
import bs58 from "bs58";
import { db } from "./db.js";

const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
type Pending = { signature: string; raw: Buffer; blockhash: string; expires: number };
type Metadata = { operation: string; destination?: PublicKey; amount?: bigint | number };

export async function assertMainnet(rpc: Connection) {
  if (await rpc.getGenesisHash() !== MAINNET_GENESIS) {
    throw new Error("RPC fora da Solana mainnet");
  }
}

export async function prepareTransaction(rpc: Connection, payer: PublicKey, instructions: TransactionInstruction[]) {
  const { blockhash, lastValidBlockHeight } = await rpc.getLatestBlockhash("finalized");
  const tx = new Transaction({ feePayer: payer, blockhash, lastValidBlockHeight }).add(...instructions);
  const { value: fee } = await rpc.getFeeForMessage(tx.compileMessage(), "confirmed");
  if (fee === null) throw new Error("RPC não calculou a taxa da transação");
  return { tx, fee, blockhash, expires: lastValidBlockHeight };
}

function mark(signature: string, status: string, detail?: unknown) {
  db.prepare("UPDATE wallet_transfers SET status = ?, detail = ? WHERE signature = ?")
    .run(status, detail === undefined ? null : JSON.stringify(detail), signature);
}

async function readStatus(rpc: Connection, signature: string) {
  const { value } = await rpc.getSignatureStatuses([signature], { searchTransactionHistory: true });
  return value[0];
}

async function settle(rpc: Connection, pending: Pending) {
  const { signature, raw, blockhash, expires } = pending;
  let state = await readStatus(rpc, signature);
  if (!state && await rpc.getBlockHeight("finalized") > expires) {
    state = await readStatus(rpc, signature);
    if (!state) {
      mark(signature, "expired");
      return false;
    }
  }
  if (state?.confirmationStatus !== "finalized") {
    if (!state) {
      try {
        const received = await rpc.sendRawTransaction(raw, { preflightCommitment: "confirmed", maxRetries: 2 });
        if (received !== signature) throw new Error("RPC devolveu assinatura diferente");
      } catch {
        throw new Error(`Envio não comprovado. Assinatura pendente ${signature}`);
      }
    }
    try {
      const { value } = await rpc.confirmTransaction({ signature, blockhash, lastValidBlockHeight: expires }, "finalized");
      state = { slot: 0, confirmations: null, err: value.err, confirmationStatus: "finalized" };
    } catch {
      throw new Error(`Confirmação pendente para ${signature}`);
    }
  }
  if (state.err) {
    mark(signature, "failed", state.err);
    throw new Error(`Transação finalizada com erro. Assinatura ${signature}`);
  }
  mark(signature, "finalized");
  return true;
}

export async function recoverTransfers(rpc: Connection) {
  const pending = db.prepare("SELECT signature, raw, blockhash, expires FROM wallet_transfers WHERE status = 'pending' ORDER BY created_at").all() as Pending[];
  for (const row of pending) await settle(rpc, row);
}

// Envio rápido (vendas): sem simulação, reenvia a cada 1,5 s até confirmar ("confirmed", ~1-2 s) ou o blockhash vencer.
// Grava na mesma tabela; o status final fica "confirmed" (não espera os ~13 s do finalized).
export async function submitFast(
  rpc: Connection,
  tx: Transaction,
  signer: Keypair,
  metadata: Metadata & { fee: number },
) {
  tx.sign(signer);
  const signature = bs58.encode(tx.signature!);
  const raw = tx.serialize();
  const blockhash = tx.recentBlockhash!;
  const expires = tx.lastValidBlockHeight!;
  db.prepare(`
    INSERT INTO wallet_transfers (signature, operation, sender, destination, amount, fee, raw, expires, blockhash, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
  `).run(signature, metadata.operation, signer.publicKey.toBase58(), metadata.destination?.toBase58() ?? null,
    metadata.amount?.toString() ?? null, metadata.fee, raw, expires, blockhash, Date.now());

  const blast = () => rpc.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }).catch(() => null);
  await blast();
  const timer = setInterval(blast, 1500);
  try {
    const { value } = await rpc.confirmTransaction({ signature, blockhash, lastValidBlockHeight: expires }, "confirmed");
    if (value.err) {
      mark(signature, "failed", value.err);
      throw new Error(`Transação entrou com erro ${JSON.stringify(value.err)}. Assinatura ${signature}`);
    }
  } catch (e: any) {
    if (String(e?.message).startsWith("Transação entrou com erro")) throw e;
    const state = await readStatus(rpc, signature).catch(() => null);
    if (state && !state.err) { mark(signature, state.confirmationStatus ?? "confirmed"); return signature; }
    mark(signature, state?.err ? "failed" : "expired", state?.err ?? String(e?.message ?? e));
    throw new Error(`Venda não entrou (${String(e?.message ?? e).slice(0, 80)}). Assinatura ${signature}`);
  } finally {
    clearInterval(timer);
  }
  mark(signature, "confirmed");
  return signature;
}

export async function submitTransaction(
  rpc: Connection,
  prepared: Awaited<ReturnType<typeof prepareTransaction>>,
  source: Keypair,
  payer: Keypair,
  metadata: Metadata,
) {
  const { tx, fee, blockhash, expires } = prepared;
  if (source.publicKey.equals(payer.publicKey)) tx.sign(payer);
  else tx.sign(payer, source);
  const signature = bs58.encode(tx.signature!);
  const raw = tx.serialize();

  db.prepare(`
    INSERT INTO wallet_transfers (signature, operation, sender, destination, amount, fee, raw, expires, blockhash, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
  `).run(signature, metadata.operation, source.publicKey.toBase58(), metadata.destination?.toBase58() ?? null,
    metadata.amount?.toString() ?? null, fee, raw, expires, blockhash, Date.now());

  if (!await settle(rpc, { signature, raw, blockhash, expires })) {
    throw new Error(`Transação expirou. Assinatura ${signature}`);
  }
  return signature;
}
