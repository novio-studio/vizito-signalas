import { queryKey, type WatchCriteria } from "../check/criteria";
import { DAY_MS, vilniusDate } from "../check/time";
import { createWatch, ensureUser } from "../db/watches";

/** DEV_MODE only: sets a watch's until_date to yesterday (Vilnius) so the next scheduled run expires it. */
export async function ageWatch(db: D1Database, id: number, now = Date.now()): Promise<string | null> {
  const yesterday = new Date(Date.parse(vilniusDate(now) + "T00:00:00Z") - DAY_MS).toISOString().slice(0, 10);
  const result = await db.prepare(`UPDATE watches SET until_date = ?1 WHERE id = ?2 AND status IN ('active', 'paused')`).bind(yesterday, id).run();
  return result.meta.changes > 0 ? yesterday : null;
}

const KAUNAS_CITY = 6;
const KAUNO_KLINIKOS = 1000097423;
const ORG_NAME = "Kauno klinikos";

/** The two acceptance watches from the project brief. */
export const SEED_WATCHES: { label: string; criteria: WatchCriteria; untilDate: string | null }[] = [
  {
    label: "Jonas Jonaitis, Kauno klinikos, any date",
    criteria: { municipalityId: KAUNAS_CITY, organizationId: KAUNO_KLINIKOS, specialistId: 9000000001, paymentType: 0, referralNeedType: 0, label: "Jonas Jonaitis", organizationName: ORG_NAME },
    untilDate: null,
  },
  {
    label: "Vilnius cardiologist, adults, until 2027-03-31",
    criteria: { municipalityId: KAUNAS_CITY, organizationId: KAUNO_KLINIKOS, professionCode: 221210, paymentType: 0, referralNeedType: 0, label: "Dermatovenerologas", organizationName: ORG_NAME },
    untilDate: "2027-03-15",
  },
  {
    label: "Vilnius cardiologist, adults, any date",
    criteria: { municipalityId: KAUNAS_CITY, organizationId: KAUNO_KLINIKOS, professionCode: 221210, paymentType: 0, referralNeedType: 0, label: "Dermatovenerologas", organizationName: ORG_NAME },
    untilDate: null,
  },
];

/** Deletes a watch and its notified rows. Returns whether a watch was removed. */
export async function unseed(db: D1Database, watchId: number): Promise<boolean> {
  const [, removed] = await db.batch([
    db.prepare(`DELETE FROM notified WHERE watch_id = ?1`).bind(watchId),
    db.prepare(`DELETE FROM watches WHERE id = ?1`).bind(watchId),
  ]);
  return (removed?.meta.changes ?? 0) > 0;
}

/** Inserts the admin user and the acceptance watches. Idempotent. */
export async function seed(db: D1Database, adminChatId: number, now = Date.now()) {
  await ensureUser(db, adminChatId, true, now);
  const watches = [];
  for (const w of SEED_WATCHES) {
    const key = await queryKey(w.criteria);
    const existing = await db
      .prepare(`SELECT id FROM watches WHERE chat_id = ?1 AND query_key = ?2 AND until_date IS ?3`)
      .bind(adminChatId, key, w.untilDate)
      .first<{ id: number }>();
    if (existing) await db.prepare(`UPDATE watches SET criteria_json = ?1 WHERE id = ?2`).bind(JSON.stringify(w.criteria), existing.id).run();
    const id = existing?.id ?? (await createWatch(db, { chatId: adminChatId, criteria: w.criteria, untilDate: w.untilDate }, now));
    watches.push({ id, label: w.label, created: !existing });
  }
  return { watches };
}
