import { DAY_MS, vilniusDate, vilniusEndOfDay, vilniusMidnight } from "./time";

/** Raw slot_history rows are kept this long after they were first seen. */
export const SLOT_HISTORY_KEPT_MS = 90 * DAY_MS;
/** slot_history_daily rows are kept this long. */
export const SLOT_HISTORY_DAILY_KEPT_MS = 730 * DAY_MS;
/** settings key: the last Europe/Vilnius day (YYYY-MM-DD) rolled up. */
const ROLLUP_KEY = "slot_history_rollup";

interface HistoryRow {
  organization_id: number;
  profession_code: number;
  slot_at: number;
  first_seen_at: number;
  baseline: number;
  gone_at: number | null;
}

interface DayTotals {
  organizationId: number;
  professionCode: number;
  newSlots: number;
  goneSlots: number;
  freeMinutes: number[];
  earliestSlot: number | null;
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return Math.round(sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2);
}

/**
 * Rolls yesterday (Europe/Vilnius) up into slot_history_daily, once: the first run after midnight does it,
 * later runs see the settings mark and skip. Safe to repeat (INSERT OR REPLACE). Returns the day rolled up, or null.
 *
 * "Seen free that day" (earliest_slot_day) means first seen or gone that day: an open row says nothing about
 * whether the slot was still observed later.
 */
export async function rollupSlotHistory(db: D1Database, now: number): Promise<string | null> {
  const day = vilniusDate(vilniusMidnight(vilniusDate(now)) - 1);
  const done = await db.prepare(`SELECT value FROM settings WHERE key = ?1`).bind(ROLLUP_KEY).first<{ value: string }>();
  if (done && done.value >= day) return null;

  const start = vilniusMidnight(day);
  const end = vilniusEndOfDay(day);
  const rows = await db
    .prepare(
      `SELECT organization_id, profession_code, slot_at, first_seen_at, baseline, gone_at FROM slot_history
       WHERE first_seen_at BETWEEN ?1 AND ?2 OR gone_at BETWEEN ?1 AND ?2`,
    )
    .bind(start, end)
    .all<HistoryRow>();

  const totals = new Map<string, DayTotals>();
  for (const r of rows.results) {
    const key = `${r.organization_id}:${r.profession_code}`;
    let t = totals.get(key);
    if (!t) totals.set(key, (t = { organizationId: r.organization_id, professionCode: r.profession_code, newSlots: 0, goneSlots: 0, freeMinutes: [], earliestSlot: null }));
    const appeared = !r.baseline && r.first_seen_at >= start && r.first_seen_at <= end;
    const gone = r.gone_at !== null && r.gone_at >= start && r.gone_at <= end;
    if (appeared) t.newSlots++;
    if (gone) t.goneSlots++;
    if (appeared && gone) t.freeMinutes.push((r.gone_at! - r.first_seen_at) / 60_000);
    if (r.slot_at >= start && (t.earliestSlot === null || r.slot_at < t.earliestSlot)) t.earliestSlot = r.slot_at;
  }

  await db.batch([
    ...[...totals.values()].map((t) =>
      db
        .prepare(
          `INSERT OR REPLACE INTO slot_history_daily (day, organization_id, profession_code, new_slots, gone_slots, median_free_minutes, earliest_slot_day)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
        )
        .bind(day, t.organizationId, t.professionCode, t.newSlots, t.goneSlots, median(t.freeMinutes), t.earliestSlot === null ? null : vilniusDate(t.earliestSlot)),
    ),
    db.prepare(`INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(ROLLUP_KEY, day),
  ]);
  return day;
}
