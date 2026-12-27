import Database from "better-sqlite3";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs, parseEnv } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { reportSummary } from "./simulation/distribution-report.js";
import { createPaperMarket } from "./simulation/paper-market.js";
import { createTelegramSimulation } from "./simulation/telegram.js";
import { createTelegramApi, discoverPrivateChats, pairPrivateChat, pollTelegram } from "./simulation/telegram-api.js";

const operatorFile = ".env.telegram.operator";
const statusFile = ".hush-telegram-status.json";

function setStatus(state: string, data: Record<string, string> = {}) {
  writeFileSync(statusFile, JSON.stringify({ state, ...data }) + "\n", { mode: 0o600 });
}

function validToken(token: string) {
  return /^\d+:[\w-]+$/.test(token);
}

async function waitForToken(signal: AbortSignal) {
  setStatus("aguardando_token");
  while (!signal.aborted) {
    const settings = existsSync(".env.telegram") ? parseEnv(readFileSync(".env.telegram", "utf8")) : {};
    const token = settings.HUSH_TELEGRAM_TOKEN ?? "";
    if (validToken(token)) return token;
    await sleep(2000, undefined, { signal });
  }
  throw signal.reason;
}

function requiredId(name: string, saved?: number) {
  const value = process.env[name] || String(saved ?? "");
  const id = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(id) || id <= 0) {
    throw new Error(`Configure ${name} com o ID numérico privado descoberto para o seu bot.`);
  }
  return id;
}

function readWalletDirectory() {
  const store = new Database("bot.db", { readonly: true, fileMustExist: true });
  try {
    const master = store.prepare("SELECT value FROM settings WHERE key = 'master_address'").pluck().get() as string | undefined;
    const funding = store.prepare("SELECT pubkey FROM wallets WHERE label = 'funding' LIMIT 1").pluck().get() as string | undefined;
    const operational = store.prepare("SELECT pubkey FROM wallets WHERE label = 'bot' ORDER BY created_at, rowid").pluck().all() as string[];
    return { master, funding, operational };
  } finally {
    store.close();
  }
}

async function main() {
  const { values } = parseArgs({ options: { auto: { type: "boolean" }, discover: { type: "boolean" }, pair: { type: "boolean" }, report: { type: "string" }, "show-menu": { type: "boolean" } } });
  if ([values.auto, values.pair, values.discover].filter(Boolean).length > 1) {
    throw new Error("Escolha apenas um modo por execução.");
  }
  if (values.pair && (existsSync(operatorFile) || process.env.HUSH_TELEGRAM_USER_ID || process.env.HUSH_TELEGRAM_CHAT_ID)) {
    throw new Error("Já existe uma configuração de operador. Inicie com npm run telegram:bot.");
  }
  const stop = new AbortController();
  process.once("SIGINT", () => stop.abort());
  process.once("SIGTERM", () => stop.abort());

  let token = process.env.HUSH_TELEGRAM_TOKEN ?? "";
  if (values.auto) {
    try {
      token = await waitForToken(stop.signal);
      setStatus("conectando");
    } catch (error) {
      if (stop.signal.aborted) return;
      throw error;
    }
  }
  if (!validToken(token)) {
    throw new Error("Configure um token válido e atualizado em HUSH_TELEGRAM_TOKEN no arquivo privado .env.telegram.");
  }
  const api = createTelegramApi(token);
  const autoUsername = values.auto ? await api.username(stop.signal) : undefined;
  if (autoUsername && autoUsername.toLowerCase() !== "testememe21313bot") {
    throw new Error("O token informado pertence a outro bot.");
  }

  if (values.discover) {
    const chats = await discoverPrivateChats(api, stop.signal);
    for (const { userId, chatId } of chats) {
      console.log(`HUSH_TELEGRAM_USER_ID=${userId}\nHUSH_TELEGRAM_CHAT_ID=${chatId}`);
    }
    if (!chats.length) console.log("Envie /start em privado ao seu bot de teste e repita o comando.");
    return;
  }

  const distribution = values.report ? reportSummary(values.report) : undefined;
  if (values.pair || (values.auto && !existsSync(operatorFile))) {
    const username = autoUsername ?? await api.username(stop.signal);
    const code = randomBytes(8).toString("hex");
    console.log(`Abra em privado e toque em Iniciar em até 5 minutos. Não compartilhe o link.\nhttps://t.me/${username}?start=${code}`);
    if (values.auto) setStatus("pronto_para_start", {
      bot: username, command: `/start ${code}`, expiresAt: new Date(Date.now() + 300_000).toISOString(),
    });
    const deadline = AbortSignal.timeout(300_000);
    try {
      const match = await pairPrivateChat(api, code, AbortSignal.any([stop.signal, deadline]));
      if (!match) return;
      writeFileSync(operatorFile, JSON.stringify(match) + "\n", { flag: "wx", mode: 0o600 });
      console.log("Chat privado pareado.");
    } catch (error) {
      if (stop.signal.aborted) return;
      if (deadline.aborted) throw new Error("O código de pareamento expirou. Rode o comando novamente.");
      throw error;
    }
  }

  const saved = existsSync(operatorFile) ? JSON.parse(readFileSync(operatorFile, "utf8")) : undefined;
  const operatorId = requiredId("HUSH_TELEGRAM_USER_ID", saved?.userId);
  const chatId = requiredId("HUSH_TELEGRAM_CHAT_ID", saved?.chatId);
  const handle = createTelegramSimulation(operatorId, createPaperMarket(), {
    chatId, distribution, sessionId: randomUUID(), wallets: existsSync("bot.db") ? readWalletDirectory : undefined,
  });
  if (values["show-menu"]) {
    await api.configureMenu(chatId, stop.signal);
    for (const reply of handle({ message: { text: "/menu", from: { id: operatorId }, chat: { id: chatId, type: "private" } } })) {
      await api.reply(reply, stop.signal);
    }
    console.log("Menu publicado no chat privado.");
    return;
  }
  if (values.auto) setStatus("pareado", { bot: autoUsername! });
  console.log("Bot de teste iniciado. As posições e cotações usam o mercado simulado.");
  await pollTelegram(api, handle, stop.signal, { onError: (error) => {
    if (values.auto) setStatus("erro", { detail: error.message });
    console.error(error.message);
  } });
}

await main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Falha no transporte do bot de teste.";
  if (process.argv.includes("--auto")) setStatus("erro", { detail: message });
  console.error(message);
  process.exitCode = 1;
});
