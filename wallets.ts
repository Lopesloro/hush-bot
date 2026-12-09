import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { getAssociatedTokenAddress, createCloseAccountInstruction } from "@solana/spl-token";
import bs58 from "bs58";
import { db } from "./db.js";
import { conn, master, send, log, sleep } from "./lib.js";
import { MINT } from "./pump.js";

export function seed(nBot: number, nHolder: number) {
  const mk = (label: string) => {
    const k = Keypair.generate();
    db.prepare("INSERT OR IGNORE INTO wallets VALUES(?,?,?,?,0)").run(
      k.publicKey.toBase58(),
      label,
      bs58.encode(k.secretKey),
      Date.now()
    );
  };
  for (let i = 0; i < nBot; i++) mk("bot");
  for (let i = 0; i < nHolder; i++) mk("holder");
  log(`seed bots=${nBot} holders=${nHolder}`);
}

export function pick(label: string, n = 1): Keypair[] {
  return db
    .prepare("SELECT secret FROM wallets WHERE label=? ORDER BY RANDOM() LIMIT ?")
    .all(label, n)
    .map((r: any) => Keypair.fromSecretKey(bs58.decode(r.secret)));
}

export async function refreshBalances() {
  const rows = db.prepare("SELECT pubkey FROM wallets").all() as any[];
  for (const r of rows) {
    const b = await conn.getBalance(new PublicKey(r.pubkey));
    db.prepare("UPDATE wallets SET sol=? WHERE pubkey=?").run(b / 1e9, r.pubkey);
  }
}

export async function sweepAll() {
  const rows = db.prepare("SELECT secret FROM wallets").all() as any[];
  for (const r of rows) {
    const w = Keypair.fromSecretKey(bs58.decode(r.secret));
    const ata = await getAssociatedTokenAddress(MINT, w.publicKey);
    await send(w, [
      createCloseAccountInstruction(ata, w.publicKey, w.publicKey),
    ]).catch(() => {});
    const b = await conn.getBalance(w.publicKey);
    if (b > 10_000) {
      await send(w, [
        SystemProgram.transfer({ fromPubkey: w.publicKey, toPubkey: master.publicKey, lamports: b - 5_000 }),
      ]).catch(() => {});
    }
    log(`sweep ${w.publicKey.toBase58().slice(0, 8)}`);
    await sleep(400);
  }
}
