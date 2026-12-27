import { SystemInstruction, SystemProgram, type Connection, type Keypair, type PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { randomUUID } from "node:crypto";
import { db } from "./db.js";
import { getSetting, setSetting } from "./wallet-store.js";
import { prepareTransaction, recoverTransfers, refreshPendingTransfers, submitTransaction } from "./transfers.js";

type FundingQuote = { balance: number; deficit: number; fee: number; reserve: number };
type FundingOptions = {
  live: boolean;
  signal?: AbortSignal;
  equalCredits?: boolean;
  targetLamports: number;
  reserveLamports: number;
  onQuote: (quote: FundingQuote) => void;
  onFinalized: (signature: string) => void;
};

export async function distributeFunding(
  rpc: Connection,
  funding: Keypair | { publicKey: PublicKey },
  destinations: readonly PublicKey[],
  options: FundingOptions,
) {
  if (options.signal?.aborted) return { funded: 0, sentLamports: 0 };
  const signer = "secretKey" in funding ? funding : undefined;
  if (options.live && !signer) throw new Error("Assinador da master indisponível");
  const sender = funding.publicKey.toBase58();
  const addresses = destinations.map(key => key.toBase58());
  if (addresses.includes(sender) || new Set(addresses).size !== addresses.length) throw new Error("Destinos repetidos ou incluem a própria origem");
  if (options.live) {
    if (!options.signal) await recoverTransfers(rpc, [sender]);
    else if (await refreshPendingTransfers(rpc, sender)) throw new Error("Abastecimento anterior pendente de reconciliação");
  }
  // Cada lote tem um identificador persistido antes da assinatura. Após uma parada,
  // a retomada ignora os lotes finalizados mesmo que o destino já tenha gasto o SOL.
  const planKey = "active_master_distribution";
  const spec = JSON.stringify([sender, options.targetLamports, addresses]);
  const saved = options.equalCredits ? getSetting(planKey) : undefined;
  const plan: { id: string; spec: string } = saved ? JSON.parse(saved) : { id: randomUUID(), spec };
  if (saved && plan.spec !== spec) throw new Error("Há uma distribuição incompleta. Retome com o mesmo valor e as mesmas carteiras.");
  const batches: { operation: string; instructions: TransactionInstruction[] }[] = [];
  let deficit = 0;
  for (let i = 0; i < destinations.length; i += 5) {
    const part = destinations.slice(i, i + 5);
    const operation = options.equalCredits ? `fund:${plan.id}:${i}` : "fund";
    if (saved && db.prepare("SELECT 1 FROM wallet_transfers WHERE operation=? AND status='finalized'").get(operation)) continue;
    const balances = options.equalCredits ? [] : await rpc.getMultipleAccountsInfo(part, "finalized");
    const instructions: TransactionInstruction[] = [];
    for (const [index, destination] of part.entries()) {
      const amount = options.targetLamports - (balances[index]?.lamports ?? 0);
      if (amount <= 0) continue;
      instructions.push(SystemProgram.transfer({ fromPubkey: funding.publicKey, toPubkey: destination, lamports: amount }));
      deficit += amount;
    }
    if (instructions.length) batches.push({ operation, instructions });
  }
  // Todas as transferências usam uma assinatura, sem prioridade. Revalidar
  // a taxa de cada lote antes de assinar evita gastar a reserva.
  const unitFee = batches.length ? (await prepareTransaction(rpc, funding.publicKey, batches[0].instructions)).fee : 0;
  const fee = batches.length * unitFee;
  const balance = await rpc.getBalance(funding.publicKey, "finalized");
  const reserve = batches.length ? options.reserveLamports : 0;
  options.onQuote({ balance, deficit, fee, reserve });

  let funded = 0;
  let sentLamports = 0;
  if (!options.live) return { funded, sentLamports };
  if (balance < deficit + fee + reserve) throw new Error("Saldo insuficiente na carteira de abastecimento");
  if (options.equalCredits && !saved) setSetting(planKey, JSON.stringify(plan));
  for (const { operation, instructions: batch } of batches) {
    if (options.signal?.aborted) break;
    const tx = await prepareTransaction(rpc, funding.publicKey, batch);
    if (options.signal?.aborted) break;
    if (tx.fee !== unitFee) throw new Error("Taxa alterada. Atualize a prévia antes de retomar.");
    const signature = await submitTransaction(rpc, tx, signer!, signer!, { operation });
    funded += batch.length;
    sentLamports += batch.reduce((sum, ix) => sum + Number(SystemInstruction.decodeTransfer(ix).lamports), 0);
    options.onFinalized(signature);
  }
  if (options.equalCredits && funded === batches.reduce((sum, batch) => sum + batch.instructions.length, 0)) {
    db.prepare("DELETE FROM settings WHERE key=?").run(planKey);
  }
  return { funded, sentLamports };
}
