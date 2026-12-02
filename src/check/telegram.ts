const TELEGRAM_TIMEOUT_MS = 12_000;

/** Longest Telegram flood-wait (seconds) a send waits out before retrying once. */
export const MAX_RETRY_AFTER_S = 10;

export class TelegramError extends Error {
  constructor(
    message: string,
    /** HTTP status of Telegram's answer; undefined for network errors and timeouts. */
    readonly status?: number,
    /** parameters.retry_after (seconds) on 429 answers. */
    readonly retryAfter?: number,
  ) {
    super(message);
    this.name = "TelegramError";
  }
}

/** The chat can never receive messages again: bot blocked, user deactivated (403) or chat not found (400). */
export function isGoneChat(error: unknown): boolean {
  if (!(error instanceof TelegramError)) return false;
  return error.status === 403 || (error.status === 400 && /chat not found/i.test(error.message));
}

export function isFloodWait(error: unknown): error is TelegramError {
  return error instanceof TelegramError && error.status === 429;
}

export type Sleep = (ms: number) => Promise<void>;
export const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export type InlineButton = { text: string; url: string } | { text: string; callback_data: string };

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
  const result = (await response.json().catch(() => null)) as {
    ok?: boolean;
    description?: string;
    result?: T;
    parameters?: { retry_after?: unknown };
  } | null;
  if (!response.ok || result?.ok !== true) {
    const description = typeof result?.description === "string" ? ": " + result.description.slice(0, 200) : "";
    const retryAfter = Number(result?.parameters?.retry_after ?? response.headers.get("Retry-After"));
    throw new TelegramError(`Telegram HTTP ${response.status}${description}`, response.status, Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter : undefined);
  }
  return result.result as T;
}

/**
 * callTelegram that waits out one 429 when retry_after is at most MAX_RETRY_AFTER_S, then retries once.
 * A longer wait, or a second 429, is thrown to the caller.
 */
export async function callTelegramPatiently<T = unknown>(
  fetchFn: typeof fetch,
  token: string,
  method: string,
  body: Record<string, unknown>,
  sleep: Sleep = realSleep,
): Promise<T> {
  try {
    return await callTelegram<T>(fetchFn, token, method, body);
  } catch (error) {
    if (!isFloodWait(error) || (error.retryAfter ?? Infinity) > MAX_RETRY_AFTER_S) throw error;
    await sleep(error.retryAfter! * 1000);
    return callTelegram<T>(fetchFn, token, method, body);
  }
}

/** sendMessage body (plain text unless parseMode is set) with one inline button per row. */
export function messageBody(chatId: number | string, text: string, buttons: InlineButton[] = [], parseMode?: "HTML"): Record<string, unknown> {
  const body: Record<string, unknown> = { chat_id: chatId, text, link_preview_options: { is_disabled: true } };
  if (parseMode) body.parse_mode = parseMode;
  if (buttons.length) body.reply_markup = { inline_keyboard: buttons.map((b) => [b]) };
  return body;
}
