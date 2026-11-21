import { callTelegramPatiently, realSleep, TelegramError, type Sleep } from "../check/telegram";

export type ReplyMarkup = Record<string, unknown>;

export interface InlineKeyboardButton {
  text: string;
  callback_data: string;
}

export const inlineKeyboard = (rows: InlineKeyboardButton[][]): ReplyMarkup => ({ inline_keyboard: rows });

/** Thin Bot API wrapper. All texts are Telegram HTML. A 429 with retry_after ≤ 10 s is waited out once. */
export class BotApi {
  /** Callback query ids already answered, so the handler can answer any it missed. */
  readonly answered = new Set<string>();

  constructor(
    private readonly fetchFn: typeof fetch,
    private readonly token: string,
    private readonly sleep: Sleep = realSleep,
  ) {}

  call<T = unknown>(method: string, body: Record<string, unknown>): Promise<T> {
    return callTelegramPatiently<T>(this.fetchFn, this.token, method, body, this.sleep);
  }

  async send(chatId: number, text: string, markup?: ReplyMarkup): Promise<void> {
    await this.sendForId(chatId, text, markup);
  }

  /** Sends a message and returns its message_id. */
  async sendForId(chatId: number, text: string, markup?: ReplyMarkup): Promise<number | undefined> {
    const result = await this.call<{ message_id?: number } | null>("sendMessage", {
      chat_id: chatId,
      text,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      ...(markup && { reply_markup: markup }),
    });
    return typeof result?.message_id === "number" ? result.message_id : undefined;
  }

  /** Shows "typing…" in the chat for a few seconds; failures are ignored. */
  async typing(chatId: number): Promise<void> {
    try {
      await this.call("sendChatAction", { chat_id: chatId, action: "typing" });
    } catch (error) {
      if (!(error instanceof TelegramError)) throw error;
    }
  }

  /** Deletes a message; failures (too old, already gone) are ignored. */
  async delete(chatId: number, messageId: number): Promise<void> {
    try {
      await this.call("deleteMessage", { chat_id: chatId, message_id: messageId });
    } catch (error) {
      if (!(error instanceof TelegramError)) throw error;
    }
  }

  /** Replaces a message's text and inline buttons (none when markup is omitted). */
  async edit(chatId: number, messageId: number, text: string, markup?: ReplyMarkup): Promise<void> {
    try {
      await this.call("editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text,
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        reply_markup: markup ?? { inline_keyboard: [] },
      });
    } catch (error) {
      if (error instanceof TelegramError && /not modified/i.test(error.message)) return;
      throw error;
    }
  }

  async answer(callbackQueryId: string, text?: string, alert = false): Promise<void> {
    this.answered.add(callbackQueryId);
    await this.call("answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      ...(text && { text }),
      ...(alert && { show_alert: true }),
    });
  }
}
