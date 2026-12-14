import fs from "node:fs";
import Database from "better-sqlite3";

const path = "./bot.db";
const file = fs.openSync(path, "a", 0o600);
fs.fchmodSync(file, 0o600);
fs.closeSync(file);
for (const suffix of ["-wal", "-shm"]) {
  if (fs.existsSync(path + suffix)) fs.chmodSync(path + suffix, 0o600);
}

export const db = new Database(path);
db.pragma("journal_mode = WAL");
db.pragma("synchronous = FULL");
db.exec(`
CREATE TABLE IF NOT EXISTS wallets(pubkey TEXT PRIMARY KEY, label TEXT, secret TEXT, created_at INT, sol REAL DEFAULT 0);
CREATE TABLE IF NOT EXISTS txs(sig TEXT PRIMARY KEY, wallet TEXT, side TEXT, sol REAL, tokens TEXT, slot INT, ts INT, cls TEXT, own INT);
CREATE TABLE IF NOT EXISTS snaps(ts INT, price REAL, mcap REAL, progress REAL, vSol TEXT, vTok TEXT);
CREATE INDEX IF NOT EXISTS i_txs_ts ON txs(ts);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS wallet_lock(id INTEGER PRIMARY KEY CHECK(id = 1), pid INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS wallet_transfers(
  signature TEXT PRIMARY KEY, operation TEXT NOT NULL, sender TEXT NOT NULL, destination TEXT,
  amount TEXT, fee INTEGER NOT NULL, raw BLOB NOT NULL, expires INTEGER NOT NULL, blockhash TEXT NOT NULL,
  status TEXT NOT NULL, created_at INTEGER NOT NULL, detail TEXT
);
`);

export function lockWalletOperations() {
  db.transaction(() => {
    const row = db.prepare("SELECT pid FROM wallet_lock WHERE id = 1").get() as { pid: number } | undefined;
    if (row) {
      try {
        process.kill(row.pid, 0);
        throw new Error("Já existe uma operação de carteiras em andamento");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    db.prepare("INSERT OR REPLACE INTO wallet_lock VALUES (1, ?)").run(process.pid);
  }).immediate();
  return () => db.prepare("DELETE FROM wallet_lock WHERE id = 1 AND pid = ?").run(process.pid);
}
