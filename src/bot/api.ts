import { callTelegram, TelegramError } from "../check/telegram";

export type ReplyMarkup = Record<string, unknown>;

export interface InlineKeyboardButton {
  text: string;
  callback_data: string;
}

export const inlineKeyboard = (rows: InlineKeyboardButton[][]): ReplyMarkup => ({ inline_keyboard: rows });

/** Thin Bot API wrapper. All texts are Telegram HTML. */
export class BotApi {
  constructor(
    private readonly fetchFn: typeof fetch,
    private readonly token: string,
  ) {}

  call<T = unknown>(method: string, body: Record<string, unknown>): Promise<T> {
    return callTelegram<T>(this.fetchFn, this.token, method, body);
  }

  async send(chatId: number, text: string, markup?: ReplyMarkup): Promise<void> {
    await this.call("sendMessage", {
      chat_id: chatId,
      text,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      ...(markup && { reply_markup: markup }),
    });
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
    await this.call("answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      ...(text && { text }),
      ...(alert && { show_alert: true }),
    });
  }
}
