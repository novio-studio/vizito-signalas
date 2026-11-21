import { IprClient, IprError } from "./client";

export const REF_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const INSTITUTIONS_KEY = "institutions";
/** Rows per INSERT … SELECT FROM json_each(?) statement (keeps each bound JSON string well under D1 limits). */
const INSTITUTION_CHUNK = 500;

export interface Municipality {
  id: number;
  name: string;
}
export interface Profession {
  code: number;
  name: string;
}
export interface Institution {
  id: number;
  name: string;
  address: string | null;
  municipalityId: number;
}

function dataArray(body: unknown, path: string): Record<string, unknown>[] {
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) throw new IprError("bad_shape", `${path}: expected { data: [] }`);
  return data.filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null);
}

const clean = (value: unknown) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");

export function parseMunicipalities(body: unknown): Municipality[] {
  return dataArray(body, "municipalities")
    .map((m) => ({ id: Number(m.admId), name: clean(m.pavadinimas) }))
    .filter((m) => Number.isSafeInteger(m.id) && m.name !== "");
}

export function parseProfessions(body: unknown): Profession[] {
  return dataArray(body, "professions")
    .map((p) => ({ code: Number(p.code), name: clean(p.name) }))
    // 3-digit codes are categories ("Gydytojai"), not professions.
    .filter((p) => Number.isSafeInteger(p.code) && String(p.code).length === 6 && p.name !== "");
}

/** Plain trim only: this runs on ~2400 rows in the scheduled handler, where a regex per string doubles the CPU time. */
const trim = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** nameExt is "{name}, {city}, {street}"; the part after the name is kept as the address. */
export function parseInstitutions(body: unknown): Institution[] {
  const out: Institution[] = [];
  for (const i of dataArray(body, "institutions")) {
    const id = Number(i.istgId);
    const municipalityId = Number(i.municipalityId);
    const name = trim(i.istgPavadinimas);
    if (!Number.isSafeInteger(id) || !Number.isSafeInteger(municipalityId) || name === "") continue;
    const ext = trim(i.nameExt);
    const address = ext.startsWith(name) ? ext.slice(name.length).replace(/^[,\s]+/, "") : "";
    out.push({ id, name, address: address || null, municipalityId });
  }
  return out;
}

async function cached<T>(db: D1Database, fetchFn: typeof fetch, key: string, path: string, parse: (body: unknown) => T[], now: number): Promise<T[]> {
  const row = await db.prepare(`SELECT json, fetched_at FROM ref_cache WHERE key = ?1`).bind(key).first<{ json: string; fetched_at: number }>();
  if (row && now - row.fetched_at < REF_MAX_AGE_MS) return JSON.parse(row.json) as T[];
  try {
    const { body } = await new IprClient({ fetch: fetchFn }).getJson(path, {});
    const items = parse(body);
    if (items.length === 0) throw new IprError("bad_shape", `${path}: empty list`);
    await db
      .prepare(`INSERT INTO ref_cache (key, json, fetched_at) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET json = excluded.json, fetched_at = excluded.fetched_at`)
      .bind(key, JSON.stringify(items), now)
      .run();
    return items;
  } catch (error) {
    if (row) return JSON.parse(row.json) as T[]; // stale is better than nothing
    throw error;
  }
}

export const getMunicipalities = (db: D1Database, fetchFn: typeof fetch, now: number) =>
  cached(db, fetchFn, "municipalities", "searchesNew/municipalities", parseMunicipalities, now);

export const getProfessions = (db: D1Database, fetchFn: typeof fetch, now: number) =>
  cached(db, fetchFn, "professions", "searchesNew/professions", parseProfessions, now);

export async function institutionsFresh(db: D1Database, now: number): Promise<boolean> {
  const row = await db.prepare(`SELECT fetched_at FROM ref_cache WHERE key = ?1`).bind(INSTITUTIONS_KEY).first<{ fetched_at: number }>();
  return !!row && now - row.fetched_at < REF_MAX_AGE_MS;
}

/** Downloads the institutions list (~700 KB, one request) and replaces the institutions table. Returns the row count. */
export async function refreshInstitutions(db: D1Database, fetchFn: typeof fetch, now: number): Promise<number> {
  const { body } = await new IprClient({ fetch: fetchFn }).getJson("searchesNew/institutions", {});
  const items = parseInstitutions(body);
  if (items.length === 0) throw new IprError("bad_shape", "institutions: empty list");
  const statements = [db.prepare(`DELETE FROM institutions`)];
  for (let i = 0; i < items.length; i += INSTITUTION_CHUNK) {
    const rows = items.slice(i, i + INSTITUTION_CHUNK).map((x) => [x.id, x.name, x.address, x.municipalityId]);
    statements.push(
      db
        .prepare(
          `INSERT OR REPLACE INTO institutions (id, name, address, municipality_id)
           SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]')
           FROM json_each(?1)`,
        )
        .bind(JSON.stringify(rows)),
    );
  }
  statements.push(
    db
      .prepare(`INSERT INTO ref_cache (key, json, fetched_at) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET json = excluded.json, fetched_at = excluded.fetched_at`)
      .bind(INSTITUTIONS_KEY, JSON.stringify({ count: items.length }), now),
  );
  await db.batch(statements);
  return items.length;
}

export async function institutionsIn(db: D1Database, municipalityId: number): Promise<Institution[]> {
  const rows = await db
    .prepare(`SELECT id, name, address, municipality_id FROM institutions WHERE municipality_id = ?1`)
    .bind(municipalityId)
    .all<{ id: number; name: string; address: string | null; municipality_id: number }>();
  return rows.results.map((r) => ({ id: r.id, name: r.name, address: r.address, municipalityId: r.municipality_id }));
}

export async function getInstitution(db: D1Database, id: number): Promise<Institution | null> {
  const r = await db
    .prepare(`SELECT id, name, address, municipality_id FROM institutions WHERE id = ?1`)
    .bind(id)
    .first<{ id: number; name: string; address: string | null; municipality_id: number }>();
  return r && { id: r.id, name: r.name, address: r.address, municipalityId: r.municipality_id };
}

/** Lower-case, no diacritics, single spaces: "Šiaulių" → "siauliu". */
export function normalize(text: string): string {
  return text.toLocaleLowerCase("lt").normalize("NFD").replace(/\p{M}/gu, "").replace(/\s+/g, " ").trim();
}

const WORD_SPLIT = /[\s,.„"“”()-]+/;

export interface SearchOptions<T> {
  /** Drop the last two letters of typed words of 5+ letters, so Lithuanian endings do not matter. Default true. */
  trimEndings?: boolean;
  /** Names an exact match is checked against (default: the searched text itself). */
  exact?: (item: T) => string[];
  /** The name as displayed; ranking (phrase tier, length, alphabet) uses it instead of the searched text. */
  rankName?: (item: T) => string;
  /** Items for which this is true rank above all others. */
  first?: (item: T) => boolean;
}

/**
 * Items where every typed word starts some word of the name (case- and diacritic-insensitive), so
 * "urologas" finds "Urologas" but not "Neurologas". Typed words of 5+ letters lose their last two
 * letters so Lithuanian endings do not matter ("Utena" finds "Utenos"), unless trimEndings is false.
 * Ranking: `first` items above all, then exact match, then names where a word starts with the whole query as typed, then the
 * other matches; ties by shorter name, then alphabetically.
 */
export function searchByName<T>(items: T[], query: string, name: (item: T) => string, limit = Infinity, options: SearchOptions<T> = {}): T[] {
  const typed = normalize(query).split(WORD_SPLIT).filter((w) => w.length > 0);
  if (typed.length === 0) return [];
  const words = options.trimEndings === false ? typed : typed.map((w) => (w.length >= 5 ? w.slice(0, -2) : w));
  const phrase = " " + typed.join(" ");
  const scored: { item: T; boost: number; tier: number; key: string }[] = [];
  for (const item of items) {
    const n = normalize(name(item));
    const parts = n.split(WORD_SPLIT).filter((p) => p.length > 0);
    if (!words.every((w) => parts.some((p) => p.startsWith(w)))) continue;
    const shown = options.rankName ? normalize(options.rankName(item)) : n;
    const joined = shown.split(WORD_SPLIT).filter((p) => p.length > 0).join(" ");
    const exactNames = options.exact ? options.exact(item).map((e) => normalize(e).split(WORD_SPLIT).filter((p) => p.length > 0).join(" ")) : [joined];
    const tier = exactNames.includes(typed.join(" ")) ? 0 : (" " + joined).includes(phrase) ? 1 : 2;
    scored.push({ item, boost: options.first?.(item) ? 0 : 1, tier, key: shown });
  }
  return scored
    .sort((a, b) => a.boost - b.boost || a.tier - b.tier || a.key.length - b.key.length || a.key.localeCompare(b.key, "lt"))
    .slice(0, limit)
    .map((s) => s.item);
}
