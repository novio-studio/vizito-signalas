import { titleCaseName } from "../check/digest";
import { IprClient, IprError } from "./client";
import { normalize, REF_MAX_AGE_MS } from "./reference";

/** A doctor as kept in the cache: just the specialist id and the display name. */
export interface Specialist {
  id: number;
  name: string;
}

const cacheKey = (organizationId: number) => `specialists:${organizationId}`;

/** "JONAS JONAITIS(Lietuvos sveikatos … Kauno klinikos)" → "JONAS JONAITIS". */
export function stripInstitution(text: string): string {
  const i = text.indexOf("(");
  return (i >= 0 ? text.slice(0, i) : text).trim();
}

/**
 * Compacts /searchesNew/specialists to [{ id, name }]: the institution in parentheses dropped,
 * title-cased, one entry per id. Rows of another institution (if the API ever mixes them) are skipped.
 */
export function parseSpecialists(body: unknown, organizationId: number): Specialist[] {
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) throw new IprError("bad_shape", "specialists: expected { data: [] }");
  const seen = new Set<number>();
  const out: Specialist[] = [];
  for (const s of data as Record<string, unknown>[]) {
    if (typeof s !== "object" || s === null) continue;
    const id = Number(s.id);
    if (!Number.isSafeInteger(id) || seen.has(id)) continue;
    const org = (s.institution as { istgId?: unknown } | null | undefined)?.istgId;
    if (org != null && Number(org) !== organizationId) continue;
    const first = typeof s.spcAsmVardas === "string" ? s.spcAsmVardas.trim() : "";
    const last = typeof s.spcAsmPavarde === "string" ? stripInstitution(s.spcAsmPavarde) : "";
    const raw = first && last ? `${first} ${last}` : typeof s.fullName === "string" ? stripInstitution(s.fullName) : "";
    if (raw === "") continue;
    seen.add(id);
    out.push({ id, name: titleCaseName(raw) });
  }
  return out;
}

/**
 * Doctors of one institution, cached in ref_cache for 24 h (stale copy if e.sveikata fails).
 * Always called with an organizationId: the unfiltered list is ~18 MB.
 */
export async function getSpecialists(db: D1Database, fetchFn: typeof fetch, organizationId: number, now: number): Promise<Specialist[]> {
  if (!Number.isSafeInteger(organizationId) || organizationId <= 0) throw new RangeError("organizationId is required");
  const key = cacheKey(organizationId);
  const row = await db.prepare(`SELECT json, fetched_at FROM ref_cache WHERE key = ?1`).bind(key).first<{ json: string; fetched_at: number }>();
  if (row && now - row.fetched_at < REF_MAX_AGE_MS) return JSON.parse(row.json) as Specialist[];
  try {
    const { body } = await new IprClient({ fetch: fetchFn }).getJson("searchesNew/specialists", { organizationId });
    const items = parseSpecialists(body, organizationId);
    await db
      .prepare(`INSERT INTO ref_cache (key, json, fetched_at) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET json = excluded.json, fetched_at = excluded.fetched_at`)
      .bind(key, JSON.stringify(items), now)
      .run();
    return items;
  } catch (error) {
    if (row) return JSON.parse(row.json) as Specialist[];
    throw error;
  }
}

/**
 * Doctors whose first name or surname starts with each typed word (case- and diacritic-insensitive):
 * "jonai" and "Jonaitis" find "Jonas Jonaitis", "jon" finds every Jonas. Surname matches first, then by name.
 */
export function searchSpecialists(items: Specialist[], query: string, limit: number): Specialist[] {
  const words = normalize(query).split(/[\s,.-]+/).filter((w) => w.length > 0);
  if (words.length === 0) return [];
  const scored: { item: Specialist; surname: boolean; key: string }[] = [];
  for (const item of items) {
    const n = normalize(item.name);
    const parts = n.split(/[\s-]+/);
    if (!words.every((w) => parts.some((p) => p.startsWith(w)))) continue;
    const surname = parts.slice(1).some((p) => p.startsWith(words[0]!));
    scored.push({ item, surname, key: n });
  }
  return scored
    .sort((a, b) => Number(b.surname) - Number(a.surname) || a.key.localeCompare(b.key))
    .slice(0, limit)
    .map((s) => s.item);
}
