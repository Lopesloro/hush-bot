import { Connection, Keypair, SendTransactionError, Transaction, type PublicKey, type TransactionInstruction } from "@solana/web3.js";
import bs58 from "bs58";
import { db } from "./db.js";

const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
type Pending = { signature: string; raw: Buffer; blockhash: string; expires: number };
type Metadata = { batch?: TradeBatch; operation: string; destination?: PublicKey; amount?: bigint | number };

export class PriceRejectedError extends Error {}
export class TradeBlockedError extends Error {}

export async function assertMainnet(rpc: Connection) {
  if (await rpc.getGenesisHash() !== MAINNET_GENESIS) {
    throw new Error("RPC fora da Solana mainnet");
  }
}

export async function prepareTransaction(rpc: Connection, payer: PublicKey, instructions: TransactionInstruction[],
  recent?: { blockhash: string; lastValidBlockHeight: number }) {
  const { blockhash, lastValidBlockHeight } = recent ?? await rpc.getLatestBlockhash("finalized");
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

async function inspectStatus(rpc: Connection, signature: string, expires: number) {
  let state = await readStatus(rpc, signature);
  if (!state && await rpc.getBlockHeight("finalized") > expires) {
    state = await readStatus(rpc, signature);
    if (!state) {
      mark(signature, "expired");
      return "expired" as const;
    }
  }
  return state;
}

async function transmit(rpc: Connection, { raw, signature }: Pending, firstSubmission: boolean) {
  try {
    const received = await rpc.sendRawTransaction(raw, { preflightCommitment: "confirmed", maxRetries: 2 });
    if (received !== signature) throw new Error("RPC devolveu assinatura diferente");
  } catch (error) {
    // Uma simulação recusada no primeiro envio jamais chegou à fila da rede.
    if (firstSubmission && error instanceof SendTransactionError &&
        error.transactionError.message.includes("Transaction simulation failed")) {
      mark(signature, "failed", error.transactionError.message);
      const message = error.transactionError.message;
      // Só uma recusa de preço na simulação justifica recalcular a ordem.
      if (/TooMuchSolRequired|TooLittleSolReceived/.test((error.logs ?? []).join(" "))) throw new PriceRejectedError(message);
      throw new TradeBlockedError(message);
    }
    throw new Error(`Envio não comprovado. Assinatura pendente ${signature}`);
  }
}

// A fila só recebe assinaturas aceitas pela RPC. Nenhum caminho de
// reconciliação deste lote assina ou transmite novamente.
export class TradeBatch {
  private accepted = new Map<string, string>();
  private times: number[] = [];

  record(signature: string, sender: string, sentAt: number) {
    this.accepted.set(signature, sender);
    this.times.push(sentAt);
  }

  timing() {
    const gaps = this.times.slice(1).map((t, i) => t - this.times[i]);
    return { sent: this.times.length, maxMs: Math.ceil(Math.max(0, ...gaps)),
      late: gaps.filter(ms => ms > 2000).length };
  }

  async finish(rpc: Connection, timeoutMs = 45_000) {
    const unresolved = new Map(this.accepted);
    const issues = new Map<string, string>();
    const until = performance.now() + timeoutMs;
    while (unresolved.size) {
      const keys = [...unresolved.keys()];
      try {
        const { value } = await rpc.getSignatureStatuses(keys, { searchTransactionHistory: true });
        for (const [i, sig] of keys.entries()) {
          const status = value[i];
          if (status?.confirmationStatus !== "finalized") continue;
          mark(sig, status.err ? "failed" : "finalized", status.err ?? undefined);
          if (status.err) issues.set(unresolved.get(sig)!, "Transação finalizada com erro: " + sig);
          unresolved.delete(sig);
        }
      } catch {
        // Se a leitura falhar, o registro persiste como pendente.
      }
      if (!unresolved.size || performance.now() >= until) break;
      await new Promise(resolve => setTimeout(resolve, 1200));
    }
    for (const [sig, sender] of unresolved) issues.set(sender, "Confirmação pendente: " + sig);
    return issues;
  }
}

async function settle(rpc: Connection, pending: Pending, firstSubmission = false) {
  const { signature, raw, blockhash, expires } = pending;
  let state = await inspectStatus(rpc, signature, expires);
  if (state === "expired") return false;
  if (state?.confirmationStatus !== "finalized") {
    if (!state) {
      await transmit(rpc, pending, firstSubmission);
    }
    try {
      const { value } = await rpc.confirmTransaction({ signature, blockhash, lastValidBlockHeight: expires }, "finalized");
      state = { slot: 0, confirmations: null, err: value.err, confirmationStatus: "finalized" };
    } catch {
      state = await inspectStatus(rpc, signature, expires);
      if (state === "expired") return false;
      if (state?.confirmationStatus !== "finalized") throw new Error(`Confirmação pendente para ${signature}`);
    }
  }
  if (state.err) {
    mark(signature, "failed", state.err);
    throw new TradeBlockedError(`Transação finalizada com erro ${JSON.stringify(state.err)}. Assinatura ${signature}`);
  }
  mark(signature, "finalized");
  return true;
}

export function hasPendingTransfer(sender: string) {
  return Boolean(db.prepare("SELECT 1 FROM wallet_transfers WHERE sender = ? AND status = 'pending' LIMIT 1").get(sender));
}

// Consulta pendências anteriores sem retransmitir transações durante uma operação nova.
export async function refreshPendingTransfers(rpc: Connection, sender: string) {
  const rows = db.prepare("SELECT signature, expires FROM wallet_transfers WHERE sender = ? AND status = 'pending'").all(sender) as Pick<Pending, "signature" | "expires">[];
  for (const { signature, expires } of rows) {
    const state = await inspectStatus(rpc, signature, expires);
    if (state !== "expired" && state?.confirmationStatus === "finalized") mark(signature, state.err ? "failed" : "finalized", state.err);
  }
  return hasPendingTransfer(sender);
}

export async function recoverTransfers(rpc: Connection, senders?: string[]) {
  const pending = db.prepare("SELECT signature, raw, blockhash, expires, sender FROM wallet_transfers WHERE status = 'pending' ORDER BY created_at").all() as (Pending & { sender: string })[];
  for (const row of pending) {
    if (!senders || senders.includes(row.sender)) await settle(rpc, row);
  }
}

// A venda usa o mesmo preflight, registro da assinatura e confirmação das demais operações.
export async function submitFast(
  rpc: Connection,
  tx: Transaction,
  signer: Keypair,
  metadata: Metadata & { fee: number },
) {
  return submitTransaction(rpc, {
    tx, fee: metadata.fee, blockhash: tx.recentBlockhash!, expires: tx.lastValidBlockHeight!,
  }, signer, signer, metadata);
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

  if (metadata.batch) {
    const sentAt = performance.now();
    await transmit(rpc, { signature, raw, blockhash, expires }, true);
    metadata.batch.record(signature, source.publicKey.toBase58(), sentAt);
    return signature;
  }
  if (!await settle(rpc, { signature, raw, blockhash, expires }, true)) {
    throw new Error(`Transação expirou. Assinatura ${signature}`);
  }
  return signature;
}
