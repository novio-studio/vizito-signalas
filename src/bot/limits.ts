/**
 * Per-chat abuse protection, stored in D1 (table chat_limits).
 *
 * Why D1 and not an in-memory Map: a Worker runs in many isolates that are created and evicted at will,
 * so an in-memory counter would be per isolate and reset at random — a flood spread over isolates (or
 * a double tap landing on two of them) would get through. One D1 row per chat is shared by every isolate,
 * and each check is a single atomic statement (D1 serialises writes), so concurrent updates are counted
 * correctly. The cost is one small write per update, well within D1 limits for a bot this size.
 */

export const RATE_LIMIT = 30;
export const RATE_WINDOW_MS = 60_000;
export const DOUBLE_TAP_MS = 2_000;

export type RateVerdict = "ok" | "limited" | "limited_warn";

/** Counts this update in the chat's 60 s window. Above RATE_LIMIT: "limited_warn" at most once per window, else "limited". */
export async function countUpdate(db: D1Database, chatId: number, now: number): Promise<RateVerdict> {
  const row = await db
    .prepare(
      `INSERT INTO chat_limits (chat_id, window_start, count) VALUES (?1, ?2, 1)
       ON CONFLICT(chat_id) DO UPDATE SET
         count        = CASE WHEN chat_limits.window_start <= ?2 - ?3 THEN 1 ELSE chat_limits.count + 1 END,
         window_start = CASE WHEN chat_limits.window_start <= ?2 - ?3 THEN ?2 ELSE chat_limits.window_start END
       RETURNING count`,
    )
    .bind(chatId, now, RATE_WINDOW_MS)
    .first<{ count: number }>();
  if (!row || row.count <= RATE_LIMIT) return "ok";
  // Claim the once-per-minute warning atomically.
  const warn = await db
    .prepare(`UPDATE chat_limits SET warned_at = ?2 WHERE chat_id = ?1 AND (warned_at IS NULL OR warned_at <= ?2 - ?3)`)
    .bind(chatId, now, RATE_WINDOW_MS)
    .run();
  return warn.meta.changes > 0 ? "limited_warn" : "limited";
}

/** True if the same callback_data on the same message was already taken within DOUBLE_TAP_MS. Records this tap otherwise. */
export async function isDoubleTap(db: D1Database, chatId: number, messageId: number, data: string, now: number): Promise<boolean> {
  const key = `${messageId}:${data}`;
  const result = await db
    .prepare(
      `UPDATE chat_limits SET last_cb_key = ?2, last_cb_at = ?3
       WHERE chat_id = ?1 AND NOT (last_cb_key IS ?2 AND COALESCE(last_cb_at, 0) > ?3 - ?4)`,
    )
    .bind(chatId, key, now, DOUBLE_TAP_MS)
    .run();
  return result.meta.changes === 0;
}
