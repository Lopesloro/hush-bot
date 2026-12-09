import Database from "better-sqlite3";

export const db = new Database("./bot.db");
db.pragma("journal_mode = WAL");
db.exec(`
CREATE TABLE IF NOT EXISTS wallets(pubkey TEXT PRIMARY KEY, label TEXT, secret TEXT, created_at INT, sol REAL DEFAULT 0);
CREATE TABLE IF NOT EXISTS txs(sig TEXT PRIMARY KEY, wallet TEXT, side TEXT, sol REAL, tokens TEXT, slot INT, ts INT, cls TEXT, own INT);
CREATE TABLE IF NOT EXISTS snaps(ts INT, price REAL, mcap REAL, progress REAL, vSol TEXT, vTok TEXT);
CREATE INDEX IF NOT EXISTS i_txs_ts ON txs(ts);
`);
