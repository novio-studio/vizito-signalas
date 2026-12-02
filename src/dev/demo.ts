import { BudgetExceededError, SubrequestBudget } from "../budget";
import {
  criteriaFromWizard,
  friendlyProfession,
  institutionsFromSummary,
  popularMunicipalityName,
  popularSpecialtyLabel,
  serviceOptions,
  type WizardData,
} from "../bot/wizard";
import { summaryQuery, type WatchCriteria } from "../check/criteria";
import { runChecks, SUBREQUEST_BUDGET, type RunReport } from "../check/run";
import { addMonths, DAY_MS, vilniusDate } from "../check/time";
import { createWatch, ensureUser } from "../db/watches";
import type { Env } from "../env";
import { IprClient } from "../ipr/client";
import { getMunicipalities, getProfessions, normalize, type Municipality, type Profession } from "../ipr/reference";

/** Profession name patterns (normalized), tried in order; the first one IPR lists is used. */
const ADULT_SPECIALTIES = ["dermatovenerolog"];
/** IPR has no separate children's ENT/ophthalmologist: like the wizard, the general profession with includeChildren. */
const CHILD_SPECIALTIES = ["otorinolaringolog", "oftalmolog"];
const INSTITUTION_SPECIALTIES = ["oftalmolog", "kardiolog"];

export class DemoError extends Error {}

function municipality(list: Municipality[], city: string): Municipality {
  // "Vilniaus m." / "Vilniaus miesto sav.", not "Vilniaus r."
  const found = list.find((m) => new RegExp(`^${city} m(\\.|iesto)`).test(normalize(m.name)));
  if (!found) throw new DemoError(`municipality not found: ${city} m.`);
  return found;
}

/** First adult (non-"vaikų") profession matching one of the patterns. */
function profession(list: Profession[], patterns: string[]): Profession {
  for (const pattern of patterns) {
    const found = list.find((p) => {
      const n = normalize(p.name);
      return n.includes(pattern) && !n.includes("vaiku");
    });
    if (found) return found;
  }
  throw new DemoError(`profession not found: ${patterns.join(" / ")}`);
}

type Fetch = typeof fetch;

/**
 * Walks the wizard's specialty branch like a person would: specialty and municipality buttons (same labels),
 * the summary call of step 4, the given institution (or the earliest one, or any), then the first service
 * choice (general consultations come first) when the wizard would ask. Returns the wizard's own criteria.
 */
async function wizardCriteria(
  f: Fetch,
  child: boolean,
  profession: Profession,
  municipality: Municipality,
  institution: "earliest" | "any",
): Promise<WatchCriteria> {
  const d: WizardData = {
    child,
    professionCode: profession.code,
    specialtyLabel: popularSpecialtyLabel(profession.code, child) ?? friendlyProfession(profession.name),
    municipalityId: municipality.id,
    municipalityName: popularMunicipalityName(municipality.id) ?? municipality.name,
  };
  const { body } = await new IprClient({ fetch: f }).searchSummary(summaryQuery({ municipalityId: municipality.id, professionCode: profession.code }));
  const { orgs, groups } = institutionsFromSummary(body, child);
  if (institution === "earliest") {
    const org = orgs[0];
    if (!org) throw new DemoError(`no institution in ${d.municipalityName} has free times for ${d.specialtyLabel}`);
    d.organizationId = org[0];
    d.organizationName = org[1];
  }
  const services = serviceOptions(groups, d.organizationId);
  if (services.length > 1) {
    d.healthcareServiceIds = services[0]![0];
    d.serviceLabel = services[0]![1];
  }
  return criteriaFromWizard(d);
}

/** Removes the chat's demo watches with their notified rows and any search state only they used. Returns how many. */
export async function clearDemo(db: D1Database, chatId: number): Promise<number> {
  const keys = await db.prepare(`SELECT DISTINCT query_key FROM watches WHERE chat_id = ?1 AND demo = 1`).bind(chatId).all<{ query_key: string }>();
  const [, removed] = await db.batch([
    db.prepare(`DELETE FROM notified WHERE watch_id IN (SELECT id FROM watches WHERE chat_id = ?1 AND demo = 1)`).bind(chatId),
    db.prepare(`DELETE FROM watches WHERE chat_id = ?1 AND demo = 1`).bind(chatId),
  ]);
  const orphan = `?1 NOT IN (SELECT query_key FROM watches)`;
  const cleanup = keys.results.flatMap(({ query_key }) => [
    db.prepare(`DELETE FROM search_entries WHERE query_key = ?1 AND ${orphan}`).bind(query_key),
    db.prepare(`DELETE FROM search_dates WHERE query_key = ?1 AND ${orphan}`).bind(query_key),
    db.prepare(`DELETE FROM search_runs WHERE query_key = ?1 AND ${orphan}`).bind(query_key),
  ]);
  if (cleanup.length) await db.batch(cleanup);
  return removed?.meta.changes ?? 0;
}

export interface DemoResult {
  run: RunReport;
  watches: { id: number; label: string; untilDate: string; status: string | null; error: string | null; foundSlots: boolean; slotsSent: number }[];
}

/**
 * DEV_MODE only: replaces the chat's demo watches with three built from live IPR reference data and runs the
 * normal check + notification pipeline for just those, so real digests arrive in the chat.
 */
export async function createDemo(env: Env, chatId: number, now = Date.now()): Promise<DemoResult> {
  const db = env.DB;
  // Reference lookups count against the same per-invocation budget as the check run that follows.
  const budget = new SubrequestBudget(SUBREQUEST_BUDGET, (i, init) => fetch(i, init));
  const today = vilniusDate(now);
  const oneMonth = addMonths(today, 1);
  const twoWeeks = new Date(Date.parse(today + "T00:00:00Z") + 14 * DAY_MS).toISOString().slice(0, 10);

  let specs: { criteria: WatchCriteria; untilDate: string }[];
  try {
    const [municipalities, professions] = await Promise.all([getMunicipalities(db, budget.fetch, now), getProfessions(db, budget.fetch, now)]);
    const vilnius = municipality(municipalities, "vilniaus");
    const kaunas = municipality(municipalities, "kauno");
    const adult = profession(professions, ADULT_SPECIALTIES);
    const child = profession(professions, CHILD_SPECIALTIES);
    const forInstitution = profession(professions, INSTITUTION_SPECIALTIES);
    const [a, c, i] = await Promise.all([
      wizardCriteria(budget.fetch, false, adult, vilnius, "any"),
      wizardCriteria(budget.fetch, true, child, kaunas, "any"),
      // The institution with the earliest adult slot for this specialty in Vilnius right now.
      wizardCriteria(budget.fetch, false, forInstitution, vilnius, "earliest"),
    ]);
    specs = [
      { criteria: a, untilDate: oneMonth },
      { criteria: c, untilDate: oneMonth },
      { criteria: i, untilDate: twoWeeks },
    ];
  } catch (error) {
    if (error instanceof BudgetExceededError) throw new DemoError("subrequest budget used up by reference lookups");
    throw error;
  }

  await clearDemo(db, chatId);
  await ensureUser(db, chatId, false, now);
  const ids: number[] = [];
  for (const spec of specs) {
    const id = await createWatch(db, { chatId, criteria: spec.criteria, untilDate: spec.untilDate }, now);
    await db.prepare(`UPDATE watches SET demo = 1 WHERE id = ?1`).bind(id).run();
    ids.push(id);
  }

  const run = await runChecks(env, { now, onlyWatchIds: ids, budget: budget.remaining });

  const rows = await db
    .prepare(
      `SELECT id, until_date, last_status, last_error, (SELECT COUNT(*) FROM notified n WHERE n.watch_id = watches.id) AS sent
       FROM watches WHERE chat_id = ?1 AND demo = 1 ORDER BY id`,
    )
    .bind(chatId)
    .all<{ id: number; until_date: string; last_status: string | null; last_error: string | null; sent: number }>();
  const watches = rows.results.map((r, i) => ({
    id: r.id,
    label: specs[i]?.criteria.label ?? "",
    untilDate: r.until_date,
    status: r.last_status,
    error: r.last_error,
    foundSlots: r.sent > 0,
    slotsSent: r.sent,
  }));
  return { run, watches };
}
