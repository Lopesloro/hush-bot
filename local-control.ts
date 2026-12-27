import { createConnection, createServer } from "node:net";
import { lstatSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";

async function main() {
  const command = process.argv[2];
  if (!["serve", "status"].includes(command)) throw new Error("Use serve ou status");
  if (!process.getuid) throw new Error("Este protótipo requer socket Unix");
  const dir = join(homedir(), ".hush-control");
  if (command === "serve") mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Error("O diretório de controle deve ser privado e pertencer ao usuário");
  }
  const path = join(dir, "status.sock");
  if (Buffer.byteLength(path) > 100) throw new Error("Caminho do socket muito longo");
  if (command === "serve") {
    const server = createServer(socket => {
      socket.on("error", () => socket.destroy());
      socket.setTimeout(2000, () => socket.destroy());
      socket.end(JSON.stringify({
        mode: "diagnostico", pid: process.pid, uptime: Math.floor(process.uptime()),
        database: false, polling: false,
      }) + "\n");
    });
    server.maxConnections = 16;
    server.listen(path);
    await once(server, "listening");
    console.log("Serviço de diagnóstico ativo");
    process.once("SIGINT", () => server.close());
    process.once("SIGTERM", () => server.close());
    return;
  }
  const socket = createConnection(path);
  socket.setTimeout(2000, () => socket.destroy(new Error("Tempo de resposta excedido")));
  let body = "";
  for await (const chunk of socket) {
    body += chunk;
    if (body.length > 1024) throw new Error("Resposta muito longa");
  }
  const data = JSON.parse(body);
  if (data.mode !== "diagnostico" || !Number.isSafeInteger(data.pid) ||
      !Number.isSafeInteger(data.uptime) || data.database !== false || data.polling !== false) {
    throw new Error("Resposta de status inválida");
  }
  console.log(JSON.stringify(data));
}

await main().catch((error: NodeJS.ErrnoException) => {
  const code = error.code;
  console.error(code === "EADDRINUSE" ? "Socket ocupado. Confira status antes de reiniciar."
    : code === "ENOENT" || code === "ECONNREFUSED" ? "Serviço indisponível." : error.message);
  process.exitCode = 1;
});
