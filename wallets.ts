import { Keypair, PublicKey, SystemProgram, type Connection, type TransactionInstruction } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, NATIVE_MINT, NATIVE_MINT_2022,
  createAssociatedTokenAccountIdempotentInstruction, createCloseAccountInstruction, createTransferCheckedInstruction,
  getAssociatedTokenAddressSync, getMint, getTransferFeeAmount, getTransferFeeConfig, unpackAccount,
} from "@solana/spl-token";
import { db } from "./db.js";
import { CFG } from "./config.js";
import { conn } from "./lib.js";
import { assertMainnet, prepareTransaction, recoverTransfers, submitTransaction } from "./transfers.js";
import { recoveryWallets, requireMasterAddress } from "./wallet-store.js";

export async function sweepSol(rpc: Connection, source: Keypair, master: PublicKey, funding?: Keypair) {
  if (source.publicKey.equals(master)) throw new Error("A master não pode ser carteira operacional");
  const balance = await rpc.getBalance(source.publicKey, "finalized");
  if (balance === 0) return;
  const instruction = (lamports: number) => SystemProgram.transfer({
    fromPubkey: source.publicKey,
    toPubkey: master,
    lamports,
  });
  let payer = source;
  let prepared = await prepareTransaction(rpc, payer.publicKey, [instruction(1)]);
  if (balance <= prepared.fee) {
    if (!funding || funding.publicKey.equals(source.publicKey)) {
      throw new Error("Saldo abaixo da taxa de devolução");
    }
    payer = funding;
  }
  const amount = balance - (payer === source ? prepared.fee : 0);
  const estimated = prepared.fee;
  prepared = await prepareTransaction(rpc, payer.publicKey, [instruction(amount)]);
  if (payer === source && prepared.fee !== estimated) throw new Error("Taxa mudou, recalcule a devolução");
  const signature = await submitTransaction(rpc, prepared, source, payer, { operation: "return_sol", destination: master, amount });
  const remaining = await rpc.getBalance(source.publicKey, "finalized");
  db.prepare("UPDATE wallets SET sol = ? WHERE pubkey = ?").run(remaining / 1e9, source.publicKey.toBase58());
  console.log(JSON.stringify({ operation: "return_sol", source: source.publicKey.toBase58(), destination: master.toBase58(), amount, fee: prepared.fee, remaining, signature }));
  if (remaining) throw new Error(`Ainda restam ${remaining} lamports`);
}

export async function sweepTokens(rpc: Connection, source: Keypair, master: PublicKey, funding: Keypair | undefined, mint: PublicKey | undefined) {
  const issues: string[] = [];
  for (const program of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    const accounts = await rpc.getTokenAccountsByOwner(source.publicKey, { programId: program }, "finalized");
    for (const { pubkey, account } of accounts.value) {
      try {
        const token = unpackAccount(pubkey, account, program);
        const native = token.mint.equals(NATIVE_MINT) || token.mint.equals(NATIVE_MINT_2022);
        const canClose = (!token.closeAuthority || token.closeAuthority.equals(source.publicKey))
          && !getTransferFeeAmount(token)?.withheldAmount;
        const instructions: TransactionInstruction[] = [];
        const payer = funding ?? source;
        const amount = native ? 0n : token.amount;
        if (amount > 0n) {
          if (!mint || !token.mint.equals(mint)) throw new Error(`Token fora do mint configurado ${token.mint.toBase58()}`);
          const info = await getMint(rpc, mint, "finalized", program);
          if (getTransferFeeConfig(info)) throw new Error("Mint com taxa própria, saldo mantido para revisão");
          const target = getAssociatedTokenAddressSync(mint, master, false, program);
          instructions.push(
            createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, target, master, mint, program),
            createTransferCheckedInstruction(pubkey, mint, target, source.publicKey, amount, info.decimals, [], program),
          );
        }
        if (canClose) instructions.push(createCloseAccountInstruction(pubkey, master, source.publicKey, [], program));
        if (instructions.length) {
          const tx = await prepareTransaction(rpc, payer.publicKey, instructions);
          const signature = await submitTransaction(rpc, tx, source, payer, { operation: "return_token", destination: master, amount });
          console.log(JSON.stringify({ operation: "return_token", source: source.publicKey.toBase58(), destination: master.toBase58(), mint: token.mint.toBase58(), amount: amount.toString(), fee: tx.fee, signature }));
        }
        if (!canClose) issues.push(`Conta de token ${pubkey.toBase58()} permanece aberta`);
      } catch (error) {
        issues.push(`${pubkey.toBase58()} ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return issues;
}

export async function sweepAll(live: boolean) {
  const master = requireMasterAddress();
  const all = recoveryWallets();
  if (all.some(({ key }) => key.publicKey.equals(master))) throw new Error("A master também consta como carteira operacional");
  const wallets = all.sort((a, b) => Number(a.label === "funding") - Number(b.label === "funding"));
  const funding = wallets.find(({ label }) => label === "funding")?.key;
  if (!live) {
    console.log(JSON.stringify({ mode: "preview", master: master.toBase58(), wallets: wallets.length }));
    return;
  }

  const mint = CFG.mint ? new PublicKey(CFG.mint) : undefined;
  await assertMainnet(conn);
  await recoverTransfers(conn);
  let pending = 0;
  for (const { key, label } of wallets) {
    if (label === "funding" && pending) {
      console.error("Carteira de abastecimento mantida para concluir pendências");
      break;
    }
    try {
      const tokenIssues = await sweepTokens(conn, key, master, label === "funding" ? undefined : funding, mint);
      if (tokenIssues.length) {
        pending++;
        console.error(JSON.stringify({ wallet: key.publicKey.toBase58(), pending: tokenIssues }));
        continue;
      }
      await sweepSol(conn, key, master, funding);
    } catch (error) {
      pending++;
      console.error(JSON.stringify({ wallet: key.publicKey.toBase58(), pending: error instanceof Error ? error.message : String(error) }));
    }
  }
  if (pending) throw new Error(`Devolução incompleta em ${pending} carteira(s). Consulte o histórico e rode o recolhimento novamente.`);
  console.log("Devolução finalizada");
}
