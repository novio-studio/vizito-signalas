import { BudgetExceededError } from "../budget";
import { removeGoneUser } from "../db/watches";
import { callTelegram, isFloodWait, isGoneChat, MAX_RETRY_AFTER_S, realSleep, TelegramError, type Sleep } from "./telegram";

export type SendOutcome =
  | { kind: "sent" }
  /** The chat is gone; the user and all their data were deleted. */
  | { kind: "gone" }
  /** Telegram asked us to slow down for longer than we wait: no more sends this run. */
  | { kind: "stopped" }
  | { kind: "budget" }
  | { kind: "failed"; error: TelegramError };

/**
 * Sends the scheduled run's messages. Never retries gone chats (403, 400 "chat not found"): their users are
 * removed on the spot. On 429 waits retry_after once if it is at most MAX_RETRY_AFTER_S, otherwise stops
 * every later send of this run. Callers only record a notification after a "sent" outcome.
 */
export class Notifier {
  stopped = false;
  readonly removed = new Set<number>();

  constructor(
    private readonly db: D1Database,
    private readonly fetchFn: typeof fetch,
    private readonly token: string,
    private readonly now: number,
    private readonly log: (line: string) => void,
    private readonly sleep: Sleep = realSleep,
  ) {}

  async send(chatId: number | string, body: Record<string, unknown>): Promise<SendOutcome> {
    const id = Number(chatId);
    if (this.removed.has(id)) return { kind: "gone" };
    if (this.stopped) return { kind: "stopped" };
    for (let attempt = 0; ; attempt++) {
      try {
        await callTelegram(this.fetchFn, this.token, "sendMessage", body);
        return { kind: "sent" };
      } catch (error) {
        if (error instanceof BudgetExceededError) return { kind: "budget" };
        if (!(error instanceof TelegramError)) throw error;
        if (isGoneChat(error)) {
          this.removed.add(id);
          await removeGoneUser(this.db, id, error.message, this.now, this.log);
          return { kind: "gone" };
        }
        if (isFloodWait(error)) {
          const wait = error.retryAfter ?? Infinity;
          if (attempt === 0 && wait <= MAX_RETRY_AFTER_S) {
            await this.sleep(wait * 1000);
            continue;
          }
          this.stopped = true;
          this.log(JSON.stringify({ event: "telegram_flood_wait", retry_after: error.retryAfter ?? null }));
          return { kind: "stopped" };
        }
        return { kind: "failed", error };
      }
    }
  }
}
