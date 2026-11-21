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

/** Whether the user may have one more active watch (admins are not limited). */
export async function canActivateMore(db: D1Database, chatId: number): Promise<boolean> {
  try {
    await assertCanActivate(db, chatId);
    return true;
  } catch (error) {
    if (error instanceof WatchLimitError) return false;
    throw error;
  }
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

/** What makes two watches the same: who/what, where, which services, children's flag. */
function identity(c: WatchCriteria): string {
  const ids = c.healthcareServiceIds?.length ? [...new Set(c.healthcareServiceIds.map(String))].sort() : null;
  return JSON.stringify([c.specialistId ?? null, c.professionCode ?? null, c.organizationId ?? null, c.municipalityId, ids, c.includeChildren === true]);
}

/** The user's active or paused watch with the same criteria (see identity) and until date, if any. */
export async function findDuplicateWatch(db: D1Database, chatId: number, criteria: WatchCriteria, untilDate: string | null): Promise<WatchView | null> {
  const rows = await db
    .prepare(`SELECT ${VIEW_COLUMNS} FROM watches WHERE chat_id = ?1 AND status IN ('active', 'paused') AND until_date IS ?2 ORDER BY id`)
    .bind(chatId, untilDate)
    .all<WatchView>();
  const want = identity(criteria);
  return (
    rows.results.find((row) => {
      try {
        return identity(JSON.parse(row.criteria_json) as WatchCriteria) === want;
      } catch {
        return false;
      }
    }) ?? null
  );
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

/** A watch as shown in the bot's "my watches" list. */
export interface WatchView {
  id: number;
  criteria_json: string;
  until_date: string | null;
  status: "active" | "paused";
  last_checked_at: number | null;
  last_status: string | null;
}

const VIEW_COLUMNS = `id, criteria_json, until_date, status, last_checked_at, last_status`;

export async function listWatches(db: D1Database, chatId: number): Promise<WatchView[]> {
  const rows = await db.prepare(`SELECT ${VIEW_COLUMNS} FROM watches WHERE chat_id = ?1 ORDER BY id`).bind(chatId).all<WatchView>();
  return rows.results;
}

/** The watch only if it belongs to this chat. */
export async function getWatch(db: D1Database, chatId: number, watchId: number): Promise<WatchView | null> {
  return db.prepare(`SELECT ${VIEW_COLUMNS} FROM watches WHERE id = ?1 AND chat_id = ?2`).bind(watchId, chatId).first<WatchView>();
}

/** Deletes a watch (and its notified rows) only if it belongs to this chat. */
export async function deleteWatch(db: D1Database, chatId: number, watchId: number): Promise<boolean> {
  const [, removed] = await db.batch([
    db
      .prepare(`DELETE FROM notified WHERE watch_id = ?1 AND EXISTS (SELECT 1 FROM watches WHERE id = ?1 AND chat_id = ?2)`)
      .bind(watchId, chatId),
    db.prepare(`DELETE FROM watches WHERE id = ?1 AND chat_id = ?2`).bind(watchId, chatId),
  ]);
  return (removed?.meta.changes ?? 0) > 0;
}

/** Removes the user, all their watches and notified rows. */
export async function deleteUserData(db: D1Database, chatId: number): Promise<void> {
  await db.batch([
    db.prepare(`DELETE FROM notified WHERE watch_id IN (SELECT id FROM watches WHERE chat_id = ?1)`).bind(chatId),
    db.prepare(`DELETE FROM watches WHERE chat_id = ?1`).bind(chatId),
    db.prepare(`DELETE FROM wizard_state WHERE chat_id = ?1`).bind(chatId),
    db.prepare(`DELETE FROM users WHERE chat_id = ?1`).bind(chatId),
  ]);
}
