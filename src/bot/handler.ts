import { deleteUserData, deleteWatch, ensureUser, getWatch, listWatches, setWatchStatus, WatchLimitError } from "../db/watches";
import type { Env } from "../env";
import { isAdminCommand, runAdminCommand } from "./admin";
import { BotApi } from "./api";
import * as t from "./texts";
import { startWizard, wizardCallback, wizardText, type WizardCtx } from "./wizard";

/** The parts of a Telegram Update this bot reads. */
export interface Update {
  update_id?: number;
  message?: Message;
  callback_query?: CallbackQuery;
}
interface Chat {
  id: number;
  type: string;
}
interface Message {
  message_id: number;
  chat: Chat;
  text?: string;
}
interface CallbackQuery {
  id: string;
  from: { id: number };
  message?: { message_id: number; chat: Chat };
  data?: string;
}

export interface BotOptions {
  fetch?: typeof fetch;
  now?: number;
}

interface Ctx extends WizardCtx {
  env: Env;
}

export function isAdminChat(env: Env, chatId: number): boolean {
  return !!env.ADMIN_CHAT_ID && String(chatId) === env.ADMIN_CHAT_ID.trim();
}

/** "/start@MyBot payload" → "start". null for non-commands. */
function parseCommand(text: string): string | null {
  const m = /^\/([A-Za-z0-9_]+)(?:@\S+)?(?:\s|$)/.exec(text);
  return m ? m[1]!.toLowerCase() : null;
}

export async function handleUpdate(env: Env, update: Update, options: BotOptions = {}): Promise<void> {
  const fetchFn = options.fetch ?? ((input, init) => fetch(input, init));
  const ctx: Ctx = {
    env,
    db: env.DB,
    api: new BotApi(fetchFn, env.TELEGRAM_BOT_TOKEN),
    fetch: fetchFn,
    now: options.now ?? Date.now(),
  };
  if (update.message) await onMessage(ctx, update.message);
  else if (update.callback_query) await onCallback(ctx, update.callback_query);
}

async function onMessage(ctx: Ctx, message: Message): Promise<void> {
  if (message.chat?.type !== "private" || !Number.isSafeInteger(message.chat.id)) return;
  const chatId = message.chat.id;
  const admin = isAdminChat(ctx.env, chatId);
  await ensureUser(ctx.db, chatId, admin, ctx.now);

  const text = (message.text ?? "").trim();
  const command = parseCommand(text);

  if (command === "start") return ctx.api.send(chatId, t.START_TEXT, t.MENU);
  if (command === "pagalba" || command === "help" || text === t.BTN_HELP) return ctx.api.send(chatId, t.HELP_TEXT, t.MENU);
  if (text === t.BTN_NEW) return startWizard(ctx, chatId);
  if (text === t.BTN_LIST) return sendWatchList(ctx, chatId);
  if (command === "delete") return ctx.api.send(chatId, t.DELETE_ALL_ASK, t.DELETE_ALL_BUTTONS);
  if (command && admin && isAdminCommand(command)) return ctx.api.send(chatId, await runAdminCommand(ctx.db, command, ctx.now), t.MENU);
  if (!command && text !== "" && (await wizardText(ctx, chatId, text))) return;

  return ctx.api.send(chatId, t.UNKNOWN_TEXT, t.MENU);
}

async function sendWatchList(ctx: Ctx, chatId: number): Promise<void> {
  const watches = await listWatches(ctx.db, chatId);
  if (watches.length === 0) return ctx.api.send(chatId, t.NO_WATCHES, t.MENU);
  for (const watch of watches) await ctx.api.send(chatId, t.watchCard(watch, ctx.now), t.watchButtons(watch));
}

async function onCallback(ctx: Ctx, query: CallbackQuery): Promise<void> {
  const chat = query.message?.chat;
  // Private chats only, and the button must be pressed by the chat's own user.
  if (!chat || chat.type !== "private" || chat.id !== query.from?.id) return ctx.api.answer(query.id);
  const chatId = chat.id;
  const messageId = query.message!.message_id;
  const data = query.data ?? "";

  if (data === "ua:y") {
    await deleteUserData(ctx.db, chatId);
    await ctx.api.answer(query.id);
    await ctx.api.edit(chatId, messageId, t.DELETE_ALL_DONE);
    return ctx.api.send(chatId, t.DELETE_ALL_BYE, { remove_keyboard: true });
  }
  if (data === "ua:n") {
    await ctx.api.answer(query.id);
    return ctx.api.edit(chatId, messageId, t.DELETE_ALL_CANCELLED);
  }

  if (data.startsWith("w:")) return wizardCallback(ctx, chatId, messageId, query.id, data);

  const m = /^(p|r|d|dy|dn):(\d{1,15})$/.exec(data);
  if (!m) return ctx.api.answer(query.id);
  const action = m[1]!;
  const watchId = Number(m[2]);

  // Every action starts with an ownership check: the watch must belong to this chat.
  const watch = await getWatch(ctx.db, chatId, watchId);
  if (!watch) {
    await ctx.api.answer(query.id, t.WATCH_NOT_FOUND, true);
    return ctx.api.edit(chatId, messageId, t.WATCH_NOT_FOUND);
  }

  switch (action) {
    case "p":
    case "r": {
      try {
        await setWatchStatus(ctx.db, chatId, watchId, action === "p" ? "paused" : "active");
      } catch (error) {
        if (error instanceof WatchLimitError) return ctx.api.answer(query.id, t.LIMIT_REACHED, true);
        throw error;
      }
      const updated = (await getWatch(ctx.db, chatId, watchId)) ?? watch;
      await ctx.api.answer(query.id, action === "p" ? t.PAUSED_OK : t.RESUMED_OK);
      return ctx.api.edit(chatId, messageId, t.watchCard(updated, ctx.now), t.watchButtons(updated));
    }
    case "d": {
      const ask = t.deleteWatchAsk(watch, ctx.now);
      await ctx.api.answer(query.id);
      return ctx.api.edit(chatId, messageId, ask.text, ask.markup);
    }
    case "dn":
      await ctx.api.answer(query.id);
      return ctx.api.edit(chatId, messageId, t.watchCard(watch, ctx.now), t.watchButtons(watch));
    case "dy":
      await deleteWatch(ctx.db, chatId, watchId);
      await ctx.api.answer(query.id);
      return ctx.api.edit(chatId, messageId, t.watchDeleted(t.watchLabel(watch)));
  }
}
