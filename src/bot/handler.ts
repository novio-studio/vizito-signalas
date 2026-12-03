import { isGoneChat, type Sleep } from "../check/telegram";
import { addMonths, vilniusDate } from "../check/time";
import {
  deleteUserData,
  deleteWatch,
  ensureUser,
  extendExpiredWatch,
  getWatch,
  hasConsented,
  listWatches,
  recordConsent,
  removeGoneUser,
  reportBooked,
  setNotifyAny,
  setWatchStatus,
  WatchLimitError,
} from "../db/watches";
import type { Env } from "../env";
import { simulatingFailure } from "../dev/simulate";
import { isAdminCommand, runAdminCommand } from "./admin";
import { BotApi } from "./api";
import { countUpdate, isDoubleTap } from "./limits";
import * as t from "./texts";
import { DUPLICATE_WATCH, startWizard, wizardCallback, wizardText, type WizardCtx } from "./wizard";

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
  sleep?: Sleep;
  log?: (line: string) => void;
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
  const log = options.log ?? ((line) => console.log(line));
  const ctx: Ctx = {
    env,
    db: env.DB,
    api: new BotApi(fetchFn, env.TELEGRAM_BOT_TOKEN, options.sleep),
    fetch: fetchFn,
    now: options.now ?? Date.now(),
  };
  const query = update.callback_query;
  const chat = update.message?.chat ?? query?.message?.chat;
  const chatId = chat?.type === "private" && Number.isSafeInteger(chat.id) ? chat.id : null;

  try {
    if (chatId !== null) {
      const verdict = await countUpdate(ctx.db, chatId, ctx.now);
      if (verdict !== "ok") {
        if (query) await ctx.api.answer(query.id, verdict === "limited_warn" ? t.RATE_LIMITED : undefined);
        else if (verdict === "limited_warn") await ctx.api.send(chatId, t.RATE_LIMITED);
        return;
      }
      if (query?.message && (await isDoubleTap(ctx.db, chatId, query.message.message_id, query.data ?? "", ctx.now))) {
        return ctx.api.answer(query.id);
      }
    }
    if (update.message) await onMessage(ctx, update.message);
    else if (query) await onCallback(ctx, query);
  } catch (error) {
    // The chat can no longer receive anything: forget the user, as /delete would.
    if (chatId !== null && isGoneChat(error)) return removeGoneUser(ctx.db, chatId, (error as Error).message, ctx.now, log);
    throw error;
  } finally {
    // Every callback query gets an answer, even when handling failed, so the button stops spinning.
    if (query && !ctx.api.answered.has(query.id)) await ctx.api.answer(query.id).catch(() => {});
  }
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
  if (text === t.BTN_NEW) return newWatch(ctx, chatId);
  if (text === t.BTN_LIST) return sendWatchList(ctx, chatId);
  if (command === "delete") return ctx.api.send(chatId, t.DELETE_ALL_ASK, t.DELETE_ALL_BUTTONS);
  if (command && admin && isAdminCommand(command)) return ctx.api.send(chatId, await runAdminCommand(ctx.db, command, ctx.now, await simulatingFailure(ctx.env)), t.MENU);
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
  if (data === "nw") {
    await ctx.api.answer(query.id);
    await ensureUser(ctx.db, chatId, isAdminChat(ctx.env, chatId), ctx.now);
    return newWatch(ctx, chatId);
  }

  const consent = /^c:(?:(n)|y(?::(\d{1,15}))?)$/.exec(data);
  if (consent) {
    if (!consent[1]) {
      await ensureUser(ctx.db, chatId, isAdminChat(ctx.env, chatId), ctx.now);
      await recordConsent(ctx.db, chatId, ctx.now);
      // Consent given from "🔁 Stebėti dar mėnesį": extend now; the consent message becomes the watch card.
      if (consent[2] !== undefined) return extend(ctx, chatId, messageId, query.id, Number(consent[2]));
    }
    // The consent message keeps its text, only the buttons go away.
    await ctx.api.answer(query.id);
    await ctx.api.edit(chatId, messageId, t.CONSENT_TEXT);
    if (consent[1]) return ctx.api.send(chatId, t.CONSENT_DECLINED, t.MENU);
    return startWizard(ctx, chatId);
  }

  // "Netinka – ieškoti toliau" on a digest. The digest itself is never edited; someone else's or a deleted watch is ignored.
  const keep = /^m:(\d{1,15})$/.exec(data);
  if (keep) {
    const result = await setNotifyAny(ctx.db, chatId, Number(keep[1]), ctx.now);
    if (result !== "switched") return ctx.api.answer(query.id, result === "already" ? t.KEEP_SEARCHING_OK : undefined);
    await ctx.api.answer(query.id);
    return ctx.api.send(chatId, t.KEEP_SEARCHING_OK);
  }

  // "✅ Užsiregistravau" on a digest: same rules as m:. Only a real active → paused change is counted; an already
  // paused or expired watch gets the same reply without a count.
  const booked = /^b:(\d{1,15})$/.exec(data);
  if (booked) {
    const watchId = Number(booked[1]);
    const result = await reportBooked(ctx.db, chatId, watchId, ctx.now);
    await ctx.api.answer(query.id);
    if (result === "not_found") return;
    return ctx.api.send(chatId, t.BOOKED_OK, t.bookedButtons(watchId));
  }

  const m = /^(p|r|d|dy|dn|x):(\d{1,15})$/.exec(data);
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
    case "x":
      return extend(ctx, chatId, messageId, query.id, watchId);
    case "p":
    case "r": {
      if (watch.status === "expired") {
        await ctx.api.answer(query.id, t.WATCH_EXPIRED);
        return ctx.api.edit(chatId, messageId, t.watchCard(watch, ctx.now), t.watchButtons(watch));
      }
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

/** "➕ Naujas stebėjimas": the consent message first if the user has not accepted it yet, otherwise the wizard. */
async function newWatch(ctx: Ctx, chatId: number): Promise<void> {
  if (!(await hasConsented(ctx.db, chatId))) return ctx.api.send(chatId, t.CONSENT_TEXT, t.consentButtons());
  return startWizard(ctx, chatId);
}

/**
 * "🔁 Stebėti dar mėnesį" on an expiry message: same criteria, until today + 1 month (Vilnius).
 * Asks for consent first if the user has not given it yet.
 */
async function extend(ctx: Ctx, chatId: number, messageId: number, queryId: string, watchId: number): Promise<void> {
  if (!(await hasConsented(ctx.db, chatId))) {
    await ctx.api.answer(queryId);
    return ctx.api.send(chatId, t.CONSENT_TEXT, t.consentButtons(watchId));
  }
  const untilDate = addMonths(vilniusDate(ctx.now), 1);
  let result;
  try {
    result = await extendExpiredWatch(ctx.db, chatId, watchId, untilDate);
  } catch (error) {
    if (error instanceof WatchLimitError) return ctx.api.answer(queryId, t.LIMIT_REACHED, true);
    throw error;
  }
  if (!result.ok && result.reason === "duplicate") {
    await ctx.api.answer(queryId);
    await ctx.api.edit(chatId, messageId, DUPLICATE_WATCH);
    return ctx.api.send(chatId, t.watchCard(result.duplicate, ctx.now), t.watchButtons(result.duplicate));
  }
  const watch = await getWatch(ctx.db, chatId, watchId);
  if (!watch) {
    await ctx.api.answer(queryId, t.WATCH_NOT_FOUND, true);
    return ctx.api.edit(chatId, messageId, t.WATCH_NOT_FOUND);
  }
  await ctx.api.answer(queryId, result.ok ? t.extendedOk(untilDate) : t.NOT_EXPIRED);
  return ctx.api.edit(chatId, messageId, t.watchCard(watch, ctx.now), t.watchButtons(watch));
}
