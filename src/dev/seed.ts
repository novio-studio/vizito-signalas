import { queryKey, type WatchCriteria } from "../check/criteria";
import { createWatch, ensureUser } from "../db/watches";

const KAUNAS_CITY = 6;
const KAUNO_KLINIKOS = 1000097423;

/** The two acceptance watches from the project brief. */
export const SEED_WATCHES: { label: string; criteria: WatchCriteria; untilDate: string | null }[] = [
  {
    label: "Jonas Jonaitis, Kauno klinikos, any date",
    criteria: { municipalityId: KAUNAS_CITY, organizationId: KAUNO_KLINIKOS, specialistId: 9000000001, paymentType: 0, referralNeedType: 0, label: "Jonas Jonaitis" },
    untilDate: null,
  },
  {
    label: "Vilnius cardiologist, adults, until 2027-03-31",
    criteria: { municipalityId: KAUNAS_CITY, organizationId: KAUNO_KLINIKOS, professionCode: 221210, paymentType: 0, referralNeedType: 0, label: "Dermatovenerologas" },
    untilDate: "2027-03-15",
  },
  {
    label: "Vilnius cardiologist, adults, any date",
    criteria: { municipalityId: KAUNAS_CITY, organizationId: KAUNO_KLINIKOS, professionCode: 221210, paymentType: 0, referralNeedType: 0, label: "Dermatovenerologas" },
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
    const id = existing?.id ?? (await createWatch(db, { chatId: adminChatId, criteria: w.criteria, untilDate: w.untilDate }, now));
    watches.push({ id, label: w.label, created: !existing });
  }
  return { watches };
}
