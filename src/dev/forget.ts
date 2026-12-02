import type { CachedSlot } from "../check/coverage";

export interface ForgottenSlot {
  watchId: number;
  day: string;
  slotId: string;
  time: string;
}

/**
 * DEV_MODE only: makes the next check see one slot "appear" on an existing later day of a watch's group. The
 * latest never-sent slot of the latest cached day (not the group's first cached day) is removed from the cache,
 * and the group is made due. The next run finds one slot more than the cache expects, locates the day by halving,
 * fetches it and treats the slot as newly appeared – as if someone had just cancelled that visit.
 */
export async function forgetSlot(db: D1Database, watchId: number): Promise<ForgottenSlot | null> {
  const watch = await db.prepare(`SELECT query_key FROM watches WHERE id = ?1 AND status = 'active'`).bind(watchId).first<{ query_key: string }>();
  if (!watch) return null;
  const rows = await db
    .prepare(`SELECT entry_key, day, slots_json FROM search_dates WHERE query_key = ?1 AND slot_count > 0 ORDER BY day DESC`)
    .bind(watch.query_key)
    .all<{ entry_key: string; day: number; slots_json: string }>();
  const sent = await db.prepare(`SELECT appointment_id FROM notified WHERE watch_id = ?1`).bind(watchId).all<{ appointment_id: string }>();
  const already = new Set(sent.results.map((r) => r.appointment_id));
  const first = Math.min(...rows.results.map((r) => r.day));
  // Later days first, the first cached day only as a last resort.
  for (const row of [...rows.results.filter((r) => r.day > first), ...rows.results.filter((r) => r.day === first)]) {
    const slots = JSON.parse(row.slots_json) as CachedSlot[];
    const slot = [...slots].reverse().find((s) => !already.has(s.id));
    if (!slot) continue;
    const kept = slots.filter((s) => s !== slot);
    await db.batch([
      db
        .prepare(`UPDATE search_dates SET slots_json = ?1, slot_count = ?2 WHERE query_key = ?3 AND entry_key = ?4 AND day = ?5`)
        .bind(JSON.stringify(kept), kept.length, watch.query_key, row.entry_key, row.day),
      db.prepare(`UPDATE search_runs SET last_run_at = NULL WHERE query_key = ?1`).bind(watch.query_key),
    ]);
    return { watchId, day: format(row.day, "day"), slotId: slot.id, time: format(slot.t, "time") };
  }
  return null;
}

function format(ms: number, part: "day" | "time"): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Vilnius", ...(part === "day" ? { dateStyle: "short" } : { timeStyle: "short" }) }).format(ms);
}

