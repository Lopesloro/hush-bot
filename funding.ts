import { SystemProgram, type Connection, type Keypair, type PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { prepareTransaction, recoverTransfers, submitTransaction } from "./transfers.js";

type FundingQuote = { balance: number; deficit: number; fee: number; reserve: number };
type FundingOptions = {
  live: boolean;
  targetLamports: number;
  reserveLamports: number;
  onQuote: (quote: FundingQuote) => void;
  onFinalized: (signature: string) => void;
};

export async function distributeFunding(
  rpc: Connection,
  funding: Keypair,
  destinations: readonly PublicKey[],
  options: FundingOptions,
) {
  if (options.live) await recoverTransfers(rpc);
  const balances = [];
  for (let i = 0; i < destinations.length; i += 100) {
    balances.push(...await rpc.getMultipleAccountsInfo(destinations.slice(i, i + 100), "finalized"));
  }

  const instructions: TransactionInstruction[] = [];
  let deficit = 0;
  for (const [index, destination] of destinations.entries()) {
    const amount = options.targetLamports - (balances[index]?.lamports ?? 0);
    if (amount <= 0) continue;
    instructions.push(SystemProgram.transfer({ fromPubkey: funding.publicKey, toPubkey: destination, lamports: amount }));
    deficit += amount;
  }

  const batches = [];
  for (let i = 0; i < instructions.length; i += 5) batches.push(instructions.slice(i, i + 5));
  const quotes = await Promise.all(batches.map((batch) => prepareTransaction(rpc, funding.publicKey, batch)));
  const fee = quotes.reduce((sum, quote) => sum + quote.fee, 0);
  const balance = await rpc.getBalance(funding.publicKey, "finalized");
  const reserve = batches.length ? options.reserveLamports : 0;
  options.onQuote({ balance, deficit, fee, reserve });

  if (!options.live) return;
  if (balance < deficit + fee + reserve) throw new Error("Saldo insuficiente na carteira de abastecimento");
  for (const batch of batches) {
    const tx = await prepareTransaction(rpc, funding.publicKey, batch);
    const signature = await submitTransaction(rpc, tx, funding, funding, { operation: "fund" });
    options.onFinalized(signature);
  }
}
