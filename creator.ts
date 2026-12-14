import { Keypair } from "@solana/web3.js";
import { PumpSdk } from "@pump-fun/pump-sdk";
import { requireMaster, send, log } from "./lib.js";

const sdk = new PumpSdk();

export async function uploadMeta(m: { name: string; symbol: string; desc: string; img: Buffer }) {
  const fd = new FormData();
  fd.set("name", m.name);
  fd.set("symbol", m.symbol);
  fd.set("description", m.desc);
  fd.set("file", new Blob([new Uint8Array(m.img)]), "logo.png");
  const r = await fetch("https://frontend-api.pump.fun/ipfs", { method: "POST", body: fd });
  if (!r.ok) throw new Error(`ipfs ${r.status}`);
  return (await r.json()).metadataUri as string;
}

export async function createToken(meta: Parameters<typeof uploadMeta>[0]) {
  const master = requireMaster();
  const uri = await uploadMeta(meta);
  const mint = Keypair.generate();
  const ix = await sdk.createInstruction({
    mint: mint.publicKey,
    name: meta.name,
    symbol: meta.symbol,
    uri,
    creator: master.publicKey,
    user: master.publicKey,
  });
  const sig = await send(master, [ix]);
  log(`CREATE ${mint.publicKey.toBase58()} ${sig}`);
  return { mint: mint.publicKey, sig, mintKeypair: mint };
}
