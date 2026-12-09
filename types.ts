export type Label = "bot" | "holder" | "seed";

export interface WalletRow {
  pubkey: string;
  label: Label;
  secret: string;
  created_at: number;
  sol: number;
}

export interface TxRow {
  sig: string;
  wallet: string;
  side: "buy" | "sell";
  sol: number;
  tokens: string;
  slot: number;
  ts: number;
  cls: string;
  own: number;
}
