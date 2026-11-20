import { queryKey, type WatchCriteria } from "../check/criteria";
import { isIsoDate } from "../check/time";

export const MAX_ACTIVE_WATCHES = 3;

export class WatchLimitError extends Error {
  constructor() {
    super(`at most ${MAX_ACTIVE_WATCHES} active watches per user`);
    this.name = "WatchLimitError";
  }
}

export async function ensureUser(db: D1Database, chatId: number, isAdmin = false, now = Date.now()): Promise<void> {
  await db
    .prepare(
      `INSERT INTO users (chat_id, created_at, is_admin) VALUES (?1, ?2, ?3)
       ON CONFLICT(chat_id) DO UPDATE SET is_admin = MAX(users.is_admin, excluded.is_admin)`,
    )
    .bind(chatId, now, isAdmin ? 1 : 0)
    .run();
}

async function assertCanActivate(db: D1Database, chatId: number): Promise<void> {
  const row = await db
    .prepare(
      `SELECT u.is_admin AS is_admin,
              (SELECT COUNT(*) FROM watches w WHERE w.chat_id = u.chat_id AND w.status = 'active') AS active
       FROM users u WHERE u.chat_id = ?1`,
    )
    .bind(chatId)
    .first<{ is_admin: number; active: number }>();
  if (!row) throw new Error("unknown user " + chatId);
  if (!row.is_admin && row.active >= MAX_ACTIVE_WATCHES) throw new WatchLimitError();
}

export interface NewWatch {
  chatId: number;
  criteria: WatchCriteria;
  /** YYYY-MM-DD, Europe/Vilnius, inclusive. null = any date. */
  untilDate: string | null;
}

/** Creates an active watch. Throws WatchLimitError for non-admins over the limit. */
export async function createWatch(db: D1Database, watch: NewWatch, now = Date.now()): Promise<number> {
  if (watch.untilDate !== null && !isIsoDate(watch.untilDate)) throw new RangeError("untilDate must be YYYY-MM-DD");
  await assertCanActivate(db, watch.chatId);
  const key = await queryKey(watch.criteria);
  const row = await db
    .prepare(
      `INSERT INTO watches (chat_id, criteria_json, query_key, until_date, status, created_at)
       VALUES (?1, ?2, ?3, ?4, 'active', ?5) RETURNING id`,
    )
    .bind(watch.chatId, JSON.stringify(watch.criteria), key, watch.untilDate, now)
    .first<{ id: number }>();
  return row!.id;
}

/** Pauses or resumes a user's watch. Resuming is subject to the active-watch limit. */
export async function setWatchStatus(db: D1Database, chatId: number, watchId: number, status: "active" | "paused"): Promise<boolean> {
  if (status === "active") {
    const current = await db.prepare(`SELECT status FROM watches WHERE id = ?1 AND chat_id = ?2`).bind(watchId, chatId).first<{ status: string }>();
    if (!current) return false;
    if (current.status === "active") return true;
    await assertCanActivate(db, chatId);
  }
  const result = await db.prepare(`UPDATE watches SET status = ?1 WHERE id = ?2 AND chat_id = ?3`).bind(status, watchId, chatId).run();
  return result.meta.changes > 0;
}
