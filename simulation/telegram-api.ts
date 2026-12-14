import { setTimeout } from "node:timers/promises";
import { botCommands, type TelegramReply } from "./telegram.js";

type TelegramMethod = TelegramReply["method"] | "getUpdates" | "getMe" | "setMyCommands" | "setMyDescription" | "setMyShortDescription" | "setChatMenuButton";
type Chat = { id: number; type: string };
type WireUpdate = { update_id: number; message?: { text?: string; from?: { id: number }; chat?: Chat } };
type BotResponse = {
  ok?: boolean;
  result?: unknown;
  error_code?: number;
  parameters?: { retry_after?: number };
};

export class TelegramApiError extends Error {
  constructor(readonly method: TelegramMethod, readonly status: number, readonly retryDelay = 1_000) {
    super(`Telegram ${method} falhou (${status || "conexão"}).`);
  }

  get retryable() {
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
}

export function createTelegramApi(token: string, request: typeof fetch = fetch) {
  if (!/^[A-Za-z0-9:_-]+$/.test(token)) throw new Error("Configure HUSH_TELEGRAM_TOKEN no arquivo privado.");
  const base = `https://api.telegram.org/bot${token}`;

  async function call(method: TelegramMethod, params: object, signal?: AbortSignal) {
    let response: Response;
    let body: BotResponse | null = null;
    const deadline = AbortSignal.timeout(35_000);
    const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
      response = await request(`${base}/${method}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(params), signal: requestSignal, redirect: "error",
      });
    } catch {
      throw new TelegramApiError(method, 0);
    }
    try {
      body = await response.json() as BotResponse;
    } catch {
      if (response.ok) throw new TelegramApiError(method, 502);
    }

    if (response.ok && body?.ok === true) return body.result;
    const status = typeof body?.error_code === "number" ? body.error_code : response.status;
    const seconds = body?.parameters?.retry_after;
    const wait = typeof seconds === "number" && Number.isFinite(seconds) ? Math.max(1_000, seconds * 1_000) : 1_000;
    throw new TelegramApiError(method, status === 200 ? 502 : status, wait);
  }

  return {
    async getUpdates(offset: number | undefined, timeout: number, signal?: AbortSignal): Promise<WireUpdate[]> {
      const result = await call("getUpdates", { offset, timeout, allowed_updates: ["message", "callback_query"] }, signal);
      if (!Array.isArray(result)) throw new TelegramApiError("getUpdates", 502);
      return result.filter((update): update is WireUpdate =>
        update && Number.isSafeInteger(update.update_id) && update.update_id >= 0);
    },
    async username(signal?: AbortSignal) {
      const user = await call("getMe", {}, signal) as { username?: unknown } | undefined;
      if (typeof user?.username !== "string" || !/^[A-Za-z0-9_]+$/.test(user.username)) {
        throw new TelegramApiError("getMe", 502);
      }
      return user.username;
    },
    async configureMenu(chatId: number, signal?: AbortSignal) {
      await call("setMyCommands", { commands: botCommands, scope: { type: "chat", chat_id: chatId } }, signal);
      await call("setChatMenuButton", { chat_id: chatId, menu_button: { type: "commands" } }, signal);
      await call("setMyDescription", { description: "Hush Bot para simular compras e vendas na Solana, consultar posições e ver as carteiras cadastradas. Use /menu para começar." }, signal);
      await call("setMyShortDescription", { short_description: "Hush Bot · Simulação, posições e carteiras Solana." }, signal);
    },
    async reply(reply: TelegramReply, signal?: AbortSignal) {
      await call(reply.method, reply.params, signal);
    },
  };
}

type TelegramApi = ReturnType<typeof createTelegramApi>;

function privateCommand(update: WireUpdate, command: string) {
  const message = update.message;
  if (typeof message?.text !== "string" || message.text.trim() !== command || message.chat?.type !== "private") return;
  const userId = message.from?.id;
  const chatId = message.chat.id;
  if (typeof userId !== "number" || !Number.isSafeInteger(userId) || userId <= 0
    || !Number.isSafeInteger(chatId) || chatId <= 0) return;
  return { userId, chatId };
}

export async function discoverPrivateChats(api: TelegramApi, signal?: AbortSignal) {
  const updates = await api.getUpdates(undefined, 0, signal);
  const chats = new Map<number, { userId: number; chatId: number }>();
  for (const update of updates) {
    const match = privateCommand(update, "/start");
    if (match) chats.set(match.chatId, match);
  }
  return [...chats.values()];
}

export async function pairPrivateChat(api: TelegramApi, code: string, signal: AbortSignal) {
  let offset: number | undefined;
  while (!signal.aborted) {
    const updates = await api.getUpdates(offset, 25, signal);
    for (const update of updates.sort((a, b) => a.update_id - b.update_id)) {
      if (offset !== undefined && update.update_id < offset) continue;
      const match = privateCommand(update, `/start ${code}`);
      if (match) return match;
      offset = update.update_id + 1;
    }
  }
}

export async function pollTelegram(
  api: TelegramApi,
  handle: (update: unknown) => TelegramReply[],
  signal: AbortSignal,
  options: { wait?: (ms: number, signal: AbortSignal) => Promise<void>; onError?: (error: TelegramApiError) => void } = {},
) {
  let offset: number | undefined;
  const wait = options.wait ?? ((ms, interrupt) => setTimeout(ms, undefined, { signal: interrupt }));
  async function retry<T>(operation: () => Promise<T>, skipRejectedReply: boolean) {
    while (!signal.aborted) {
      try {
        return await operation();
      } catch (error) {
        if (signal.aborted) return;
        if (!(error instanceof TelegramApiError)) throw error;
        if (skipRejectedReply && [400, 403].includes(error.status)) {
          options.onError?.(error);
          return;
        }
        if (!error.retryable) throw error;
        options.onError?.(error);
        await wait(error.retryDelay, signal);
      }
    }
  }

  try {
    while (!signal.aborted) {
      const updates = await retry(() => api.getUpdates(offset, 25, signal), false);
      if (!updates) break;
      for (const update of updates.sort((a, b) => a.update_id - b.update_id)) {
        if (signal.aborted) return;
        if (offset !== undefined && update.update_id < offset) continue;
        for (const reply of handle(update)) {
          await retry(() => api.reply(reply, signal), true);
        }
        offset = update.update_id + 1;
      }
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}
