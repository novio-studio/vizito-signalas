import { queryKey, type WatchCriteria } from "../check/criteria";
import { DAY_MS, isIsoDate } from "../check/time";
import { countDaily } from "./stats";

export const MAX_ACTIVE_WATCHES = 3;
/** Expired watches are deleted this long after they expired. */
export const EXPIRED_KEPT_MS = 30 * DAY_MS;

export class WatchLimitError extends Error {
  constructor() {
    super(`at most ${MAX_ACTIVE_WATCHES} active watches per user`);
    this.name = "WatchLimitError";
  }
}

export async function ensureUser(db: D1Database, chatId: number, isAdmin = false, now = Date.now()): Promise<void> {
  const inserted = await db
    .prepare(`INSERT INTO users (chat_id, created_at, is_admin) VALUES (?1, ?2, ?3) ON CONFLICT(chat_id) DO NOTHING`)
    .bind(chatId, now, isAdmin ? 1 : 0)
    .run();
  if (inserted.meta.changes > 0) return countDaily(db, "new_users", now);
  // Existing user: the admin flag is only ever raised, never cleared.
  if (isAdmin) await db.prepare(`UPDATE users SET is_admin = 1 WHERE chat_id = ?1 AND is_admin = 0`).bind(chatId).run();
}

/** Whether the user has accepted the privacy policy (watch criteria can reveal health information). */
export async function hasConsented(db: D1Database, chatId: number): Promise<boolean> {
  const row = await db.prepare(`SELECT consented_at FROM users WHERE chat_id = ?1`).bind(chatId).first<{ consented_at: number | null }>();
  return row?.consented_at != null;
}

/** Stores the consent time; /delete (deleteUserData) removes it with the user row. */
export async function recordConsent(db: D1Database, chatId: number, now = Date.now()): Promise<void> {
  await db.prepare(`UPDATE users SET consented_at = ?2 WHERE chat_id = ?1`).bind(chatId, now).run();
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
  await countDaily(db, "watches_created", now);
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
    if (!current || current.status === "expired") return false;
    if (current.status === "active") return true;
    await assertCanActivate(db, chatId);
  }
  // Expired watches stay expired: only extending (extendExpiredWatch) brings them back.
  const result = await db
    .prepare(`UPDATE watches SET status = ?1 WHERE id = ?2 AND chat_id = ?3 AND status IN ('active', 'paused')`)
    .bind(status, watchId, chatId)
    .run();
  return result.meta.changes > 0;
}

/**
 * "Netinka – ieškoti toliau": from now on the watch reports every never-sent slot, not only earlier ones.
 * Only the chat's own watch is changed. "already" when it was switched before, so a second press changes nothing.
 * last_status is cleared so the next due run fetches slot details again instead of skipping an unchanged group:
 * slots that were found earlier but never sent (later than the frontier) become eligible right away.
 */
export async function setNotifyAny(db: D1Database, chatId: number, watchId: number): Promise<"switched" | "already" | "not_found"> {
  const result = await db
    .prepare(`UPDATE watches SET notify_mode = 'any', last_status = NULL WHERE id = ?1 AND chat_id = ?2 AND notify_mode = 'earlier'`)
    .bind(watchId, chatId)
    .run();
  if (result.meta.changes > 0) return "switched";
  return (await getWatch(db, chatId, watchId)) ? "already" : "not_found";
}

/** A watch as shown in the bot's "my watches" list. */
export interface WatchView {
  id: number;
  criteria_json: string;
  until_date: string | null;
  status: "active" | "paused" | "expired";
  last_checked_at: number | null;
  last_status: string | null;
}

const VIEW_COLUMNS = `id, criteria_json, until_date, status, last_checked_at, last_status`;

export async function listWatches(db: D1Database, chatId: number): Promise<WatchView[]> {
  const rows = await db.prepare(`SELECT ${VIEW_COLUMNS} FROM watches WHERE chat_id = ?1 ORDER BY status = 'expired', id`).bind(chatId).all<WatchView>();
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
    db.prepare(`DELETE FROM chat_limits WHERE chat_id = ?1`).bind(chatId),
    db.prepare(`DELETE FROM users WHERE chat_id = ?1`).bind(chatId),
  ]);
}

/**
 * Telegram said this chat is gone (blocked / deactivated / not found): deletes everything like /delete
 * and records only the time and reason for /stats.
 */
export async function removeGoneUser(db: D1Database, chatId: number, reason: string, now: number, log: (line: string) => void): Promise<void> {
  await deleteUserData(db, chatId);
  await db.prepare(`INSERT INTO removed_users (removed_at, reason) VALUES (?1, ?2)`).bind(now, reason.slice(0, 200)).run();
  // No chat id in the log: the user is gone, only Telegram's reason is worth keeping.
  log(JSON.stringify({ event: "user_removed", reason: reason.slice(0, 200) }));
}

/** Marks watches whose until_date (inclusive, Europe/Vilnius) is before `today` as expired. Returns how many. */
export async function expireWatches(db: D1Database, today: string, now: number): Promise<number> {
  const result = await db
    .prepare(
      `UPDATE watches SET status = 'expired', expired_at = ?2, expiry_notice_sent = 0
       WHERE status IN ('active', 'paused') AND until_date IS NOT NULL AND until_date < ?1`,
    )
    .bind(today, now)
    .run();
  return result.meta.changes;
}

/** Deletes watches expired more than EXPIRED_KEPT_MS ago (with their notified rows) and old removal records. */
export async function pruneExpired(db: D1Database, now: number): Promise<void> {
  const cutoff = now - EXPIRED_KEPT_MS;
  await db.batch([
    db.prepare(`DELETE FROM notified WHERE watch_id IN (SELECT id FROM watches WHERE status = 'expired' AND expired_at <= ?1)`).bind(cutoff),
    db.prepare(`DELETE FROM watches WHERE status = 'expired' AND expired_at <= ?1`).bind(cutoff),
    db.prepare(`DELETE FROM removed_users WHERE removed_at <= ?1`).bind(cutoff),
    db.prepare(`DELETE FROM chat_limits WHERE window_start <= ?1 AND COALESCE(last_cb_at, 0) <= ?1`).bind(now - DAY_MS),
  ]);
}

export type ExtendResult = { ok: true } | { ok: false; reason: "not_found" | "not_expired" } | { ok: false; reason: "duplicate"; duplicate: WatchView };

/**
 * "Watch one more month": the expired watch becomes active again with a new until date and the same criteria.
 * Subject to the duplicate rule and MAX_ACTIVE_WATCHES (throws WatchLimitError).
 */
export async function extendExpiredWatch(db: D1Database, chatId: number, watchId: number, untilDate: string): Promise<ExtendResult> {
  if (!isIsoDate(untilDate)) throw new RangeError("untilDate must be YYYY-MM-DD");
  const watch = await getWatch(db, chatId, watchId);
  if (!watch) return { ok: false, reason: "not_found" };
  if (watch.status !== "expired") return { ok: false, reason: "not_expired" };
  const duplicate = await findDuplicateWatch(db, chatId, JSON.parse(watch.criteria_json) as WatchCriteria, untilDate);
  if (duplicate) return { ok: false, reason: "duplicate", duplicate };
  await assertCanActivate(db, chatId);
  // A fresh period: the old frontier no longer means anything; notified rows still prevent repeats.
  const result = await db
    .prepare(
      `UPDATE watches SET status = 'active', until_date = ?1, expired_at = NULL, expiry_notice_sent = 0,
         frontier_at = NULL, last_status = NULL, last_error = NULL
       WHERE id = ?2 AND chat_id = ?3 AND status = 'expired'`,
    )
    .bind(untilDate, watchId, chatId)
    .run();
  return result.meta.changes > 0 ? { ok: true } : { ok: false, reason: "not_expired" };
}
