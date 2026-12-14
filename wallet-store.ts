import fs from "node:fs";
import { Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import { db } from "./db.js";

type Wallet = { pubkey: string; label: string; secret: string; created_at: number };
const insert = db.prepare("INSERT INTO wallets (pubkey, label, secret, created_at) VALUES (?, ?, ?, ?)");
const rows = db.prepare("SELECT pubkey, label, secret, created_at FROM wallets ORDER BY created_at, rowid");

function persist(key: Keypair, label: string) {
  insert.run(key.publicKey.toBase58(), label, bs58.encode(key.secretKey), Date.now());
  return key;
}

function restore(row: Wallet) {
  const key = Keypair.fromSecretKey(bs58.decode(row.secret));
  if (key.publicKey.toBase58() !== row.pubkey) throw new Error(`Chave não corresponde a ${row.pubkey}`);
  return key;
}

function getWallets() {
  return rows.all() as Wallet[];
}

export const importLegacyWallets = db.transaction(() => {
  if (!fs.existsSync("./wallets.json") || getSetting("legacy_wallets_imported")) return;
  const secrets: string[] = JSON.parse(fs.readFileSync("./wallets.json", "utf8"));
  const known = new Set(getWallets().map(({ pubkey }) => pubkey));
  for (const secret of secrets) {
    const key = Keypair.fromSecretKey(bs58.decode(secret));
    const address = key.publicKey.toBase58();
    if (known.has(address)) continue;
    persist(key, "bot");
    known.add(address);
  }
  setSetting("legacy_wallets_imported", "1");
});

export const loadFarm = db.transaction((count: number) => {
  importLegacyWallets();
  const keys = getWallets().filter(({ label }) => label === "bot").map(restore);
  while (keys.length < count) keys.push(persist(Keypair.generate(), "bot"));
  return keys;
}).immediate;

export const loadFunding = db.transaction(() => {
  const row = getWallets().find(({ label }) => label === "funding");
  return row ? restore(row) : persist(Keypair.generate(), "funding");
}).immediate;

export function listWallets() {
  return db.prepare("SELECT pubkey, label, created_at FROM wallets ORDER BY created_at, rowid").all();
}

export function recoveryWallets() {
  importLegacyWallets.immediate();
  return getWallets().map((row) => ({ key: restore(row), label: row.label }));
}

export function walletSecret(address: string) {
  const row = getWallets().find(({ pubkey }) => pubkey === address);
  if (!row) throw new Error("Carteira operacional não encontrada");
  restore(row);
  return row.secret;
}

export function getSetting(key: string) {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value;
}

export function setSetting(key: string, value: string) {
  db.prepare("INSERT OR REPLACE INTO settings VALUES (?, ?)").run(key, value);
}

export const configureMaster = db.transaction((address: string) => {
  const key = new PublicKey(address);
  if (!PublicKey.isOnCurve(key.toBytes())) throw new Error("Endereço master fora da curva Solana");
  const canonical = key.toBase58();
  const current = getSetting("master_address");
  if (current && current !== canonical) throw new Error("O endereço informado difere da master cadastrada");
  if (!current) setSetting("master_address", canonical);
  return key;
}).immediate;

export function requireMasterAddress() {
  const address = getSetting("master_address");
  if (!address) throw new Error("Cadastre a master com npm run wallets -- init ENDEREÇO");
  return new PublicKey(address);
}
