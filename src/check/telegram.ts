const TELEGRAM_TIMEOUT_MS = 12_000;

export class TelegramError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TelegramError";
  }
}

export interface InlineButton {
  text: string;
  url: string;
}

/** Calls a Bot API method and returns its `result`. Resolves only when Telegram answers ok:true. Never puts the token in errors. */
export async function callTelegram<T = unknown>(fetchFn: typeof fetch, token: string, method: string, body: Record<string, unknown>): Promise<T> {
  let response: Response;
  try {
    response = await fetchFn(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
    });
  } catch (error) {
    if ((error as Error)?.name === "BudgetExceededError") throw error;
    const name = (error as { name?: string } | null)?.name;
    throw new TelegramError(name === "TimeoutError" || name === "AbortError" ? "Telegram timed out" : "Telegram request failed");
  }
  const result = (await response.json().catch(() => null)) as { ok?: boolean; description?: string; result?: T } | null;
  if (!response.ok || result?.ok !== true) {
    const description = typeof result?.description === "string" ? ": " + result.description.slice(0, 200) : "";
    throw new TelegramError(`Telegram HTTP ${response.status}${description}`);
  }
  return result.result as T;
}

/** Sends a message (plain text unless parseMode is set) with one URL button per row. */
export async function sendTelegram(
  fetchFn: typeof fetch,
  token: string,
  chatId: number | string,
  text: string,
  buttons: InlineButton[] = [],
  parseMode?: "HTML",
): Promise<void> {
  const body: Record<string, unknown> = { chat_id: chatId, text, link_preview_options: { is_disabled: true } };
  if (parseMode) body.parse_mode = parseMode;
  if (buttons.length) body.reply_markup = { inline_keyboard: buttons.map((b) => [b]) };
  await callTelegram(fetchFn, token, "sendMessage", body);
}
