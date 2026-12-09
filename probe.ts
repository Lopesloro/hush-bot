import fs from "fs";
import { PumpSdk } from "@pump-fun/pump-sdk";

console.log("metodos:", Object.getOwnPropertyNames(PumpSdk.prototype).join(", "));
try {
  const pkg = JSON.parse(fs.readFileSync("node_modules/@pump-fun/pump-sdk/package.json", "utf8"));
  console.log("versao:", pkg.version);
} catch {
  console.log("versao: nao lida");
}
