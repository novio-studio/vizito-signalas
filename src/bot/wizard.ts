import { isChildrenService, isGeneralService, shortServiceName, summaryQuery, type WatchCriteria } from "../check/criteria";
import { escapeHtml, shortDay, shortOrganization } from "../check/digest";
import { addMonths, vilniusDate, vilniusEndOfDay, vilniusMidnight, vilniusTime } from "../check/time";
import { canActivateMore, createWatch, findDuplicateWatch, hasConsented, WatchLimitError } from "../db/watches";
import { IprClient, IprError, type SummaryGroup } from "../ipr/client";
import {
  getInstitution,
  getMunicipalities,
  getProfessions,
  institutionsFresh,
  institutionsIn,
  refreshInstitutions,
  normalize,
  searchByName,
} from "../ipr/reference";
import { getSpecialists, searchSpecialists } from "../ipr/specialists";
import { inlineKeyboard, type BotApi, type InlineKeyboardButton, type ReplyMarkup } from "./api";
import { CHECK_INTERVAL_MINUTES, consentButtons, CONSENT_TEXT, LIMIT_REACHED, MENU, watchButtons, watchCard, watchLabel } from "./texts";

/** A wizard older than this must be started again. */
export const WIZARD_TTL_MS = 60 * 60 * 1000;
export const INSTITUTIONS_PER_PAGE = 8;
export const SEARCH_RESULTS = 8;
export const SERVICES_PER_PAGE = 8;

export type Step =
  | "who"
  | "specialty"
  | "specialty_search"
  | "municipality"
  | "municipality_search"
  | "institution"
  | "institution_search"
  | "service"
  | "doctor_institution"
  | "doctor"
  | "until"
  | "until_date"
  | "from"
  | "from_date"
  | "confirm";

const TYPING_STEPS: readonly Step[] = ["specialty_search", "municipality_search", "institution_search", "doctor_institution", "doctor", "until_date", "from_date"];

const PREVIOUS: Record<Step, Step | null> = {
  who: null,
  specialty: "who",
  specialty_search: "specialty",
  municipality: "specialty",
  municipality_search: "municipality",
  institution: "municipality",
  institution_search: "institution",
  service: "institution",
  doctor_institution: "municipality",
  doctor: "doctor_institution",
  until: "institution",
  until_date: "until",
  from: "until",
  from_date: "from",
  confirm: "from",
};

function previousStep(step: Step, data: WizardData): Step | null {
  if (step !== "until") return PREVIOUS[step];
  if (data.byDoctor) return "doctor";
  return data.services && data.services.length > 1 ? "service" : "institution";
}

const STEP_NUMBER: Record<Step, number> = {
  who: 1,
  specialty: 2,
  specialty_search: 2,
  municipality: 3,
  municipality_search: 3,
  institution: 4,
  institution_search: 4,
  service: 5,
  doctor_institution: 4,
  doctor: 5,
  until: 6,
  until_date: 6,
  from: 7,
  from_date: 7,
  confirm: 8,
};

/**
 * Both branches have 8 steps (specialty: institution, then service; doctor: institution, then doctor).
 * When the service step was skipped (one service only), the specialty branch counts 7.
 */
function stepNumber(step: Step, data: WizardData): [number, number] {
  if (data.byDoctor) return [step === "doctor" ? 5 : STEP_NUMBER[step], 8];
  const skipped = data.services !== undefined && data.services.length <= 1;
  if (skipped && STEP_NUMBER[step] > 5) return [STEP_NUMBER[step] - 1, 7];
  return [STEP_NUMBER[step], 8];
}

interface Specialty {
  text: string;
  label: string;
  code: number;
}

/**
 * Popular specialties: button text, short label for titles, profession code, and the children's
 * profession where the professions list has one (all codes verified against /searchesNew/professions).
 */
export const POPULAR_SPECIALTIES: (Specialty & { child?: Specialty })[] = [
  { text: "Dermatologas (odos)", label: "Dermatologas", code: 221210 },
  { text: "Akių gydytojas (oftalmologas)", label: "Akių gydytojas", code: 221228 },
  { text: "Kardiologas (širdies)", label: "Kardiologas", code: 221221, child: { text: "Vaikų kardiologas (širdies)", label: "Vaikų kardiologas", code: 221257 } },
  { text: "Endokrinologas", label: "Endokrinologas", code: 221213, child: { text: "Vaikų endokrinologas", label: "Vaikų endokrinologas", code: 221252 } },
  { text: "Neurologas", label: "Neurologas", code: 221227, child: { text: "Vaikų neurologas", label: "Vaikų neurologas", code: 221259 } },
  { text: "Ortopedas traumatologas", label: "Ortopedas traumatologas", code: 221248 },
  { text: "Ausų, nosies, gerklės (LOR)", label: "Ausų, nosies, gerklės gydytojas", code: 221230 },
  { text: "Gastroenterologas", label: "Gastroenterologas", code: 221216, child: { text: "Vaikų gastroenterologas", label: "Vaikų gastroenterologas", code: 221254 } },
  { text: "Urologas", label: "Urologas", code: 221249 },
  { text: "Akušeris ginekologas", label: "Akušeris ginekologas", code: 221205 },
];

/** The popular buttons as shown for this person: children's professions where they exist. */
export function popularFor(child: boolean | undefined): Specialty[] {
  return POPULAR_SPECIALTIES.map((s) => (child && s.child ? s.child : s));
}

/** The specialty label of a popular button for this person, if the code is one. */
export function popularSpecialtyLabel(code: number, child: boolean | undefined): string | undefined {
  return popularFor(child).find((s) => s.code === code)?.label;
}

const isChildrenProfession = (friendlyName: string) => /^vaikų(\s|$)/iu.test(friendlyName);

export const POPULAR_MUNICIPALITIES: { text: string; id: number }[] = [
  { text: "Vilniaus m.", id: 66 },
  { text: "Kauno m.", id: 6 },
  { text: "Klaipėdos m.", id: 7 },
  { text: "Šiaulių m.", id: 11 },
  { text: "Panevėžio m.", id: 10 },
  { text: "Alytaus m.", id: 2 },
];

/** The municipality name of a popular button, if the id is one. */
export function popularMunicipalityName(id: number): string | undefined {
  return POPULAR_MUNICIPALITIES.find((m) => m.id === id)?.text;
}

export type Org = [id: number, name: string, earliest: number, street?: string];
/** One summary group (institution × service), children's filter applied. */
export type Group = [orgId: number, serviceId: number | string, serviceName: string, earliest: number, referral: 0 | 1, paid: 0 | 1];
/** One "Kokios paslaugos reikia?" choice: service ids, button label, tags, earliest, general consultation. */
type ServiceOption = [ids: (number | string)[], label: string, referral: 0 | 1, paid: 0 | 1, earliest: number, general: 0 | 1];

export interface WizardData {
  child?: boolean;
  professionCode?: number;
  specialtyLabel?: string;
  municipalityId?: number;
  municipalityName?: string;
  /** Institutions with free times now: [organizationId, name, earliest epoch ms, street if the name repeats], earliest first. */
  orgs?: Org[];
  /** Summary groups behind `orgs`, for the service step. */
  groups?: Group[];
  /** Choices of the service step for the chosen institution; undefined = not reached yet. */
  services?: ServiceOption[];
  servicePage?: number;
  /** null = any service. */
  healthcareServiceIds?: (number | string)[] | null;
  serviceLabel?: string;
  /** The summary call failed, so orgs is unknown. */
  orgsError?: boolean;
  page?: number;
  /** null = any institution. */
  organizationId?: number | null;
  organizationName?: string;
  untilDate?: string | null;
  /** YYYY-MM-DD: the first day a visit suits; null/undefined = from now. */
  startDate?: string | null;
  /** Doctor branch: watch one specialist in organizationId. */
  byDoctor?: boolean;
  specialistId?: number;
  doctorName?: string;
  /** Last search results as [callback value, button text]; undefined = nothing searched yet. */
  found?: [string, string][];
  /** Page of `found` shown, SEARCH_RESULTS per page. */
  foundPage?: number;
  /** One-line notice shown above the buttons (e.g. a date that could not be read). */
  notice?: string;
}

interface State {
  step: Step;
  data: WizardData;
  messageId: number | null;
  updatedAt: number;
}

export interface WizardCtx {
  db: D1Database;
  api: BotApi;
  fetch: typeof fetch;
  now: number;
}

export const EXPIRED_TEXT = "⌛ Šis pasirinkimas nebegalioja. Pradėkite iš naujo – spauskite „➕ Naujas stebėjimas“ meniu apačioje.";
export const CANCELLED_TEXT = "Gerai, atšaukiau. Naujo stebėjimo nekūriau.";
export const NOTHING_FOUND = "Nieko neradau, pabandykite kitaip.";
export const LOADING_SLOTS = "⏳ Ieškau laisvų laikų…";
export const LOADING_SEARCH = "⏳ Ieškau…";
export const LOADING_SAVE = "⏳ Išsaugau…";
export const DOCTOR_NOT_FOUND = "Tokio gydytojo šioje įstaigoje neradau. Patikrinkite, ar gerai parašyta, arba parašykite tik pavardės pradžią.";
export const DOCTORS_UNAVAILABLE = "Dabar nepavyko gauti šios įstaigos gydytojų sąrašo. Pabandykite dar kartą po kelių minučių.";
export const DOCTOR_NO_SLOTS = "Šiuo metu pas šį gydytoją laisvų laikų nėra – pranešiu, kai atsiras.";
/** Added to every search prompt: a new message is a new search, at any time. */
const TYPE_AGAIN = "\nNeradote? Galite bet kada parašyti iš naujo.";
export const SERVICE_HELP = "Jei nežinote – rinkitės bendrą konsultaciją (pirmoji sąraše).";
export const SERVICE_HELP_NO_GENERAL = "Jei nežinote, kurios – rinkitės „Bet kuri paslauga“.";
export const GENERAL_SERVICE = "Bendra konsultacija";
export const DUPLICATE_WATCH = "Toks stebėjimas jau yra.";
const DATE_HELP = "Pavyzdžiui: <i>2027-03-15</i> arba <i>kovo 15</i>.";

// ---------- state ----------

async function load(db: D1Database, chatId: number): Promise<State | null> {
  const row = await db
    .prepare(`SELECT step, data_json, message_id, updated_at FROM wizard_state WHERE chat_id = ?1`)
    .bind(chatId)
    .first<{ step: Step; data_json: string; message_id: number | null; updated_at: number }>();
  if (!row) return null;
  let data: WizardData;
  try {
    data = JSON.parse(row.data_json) as WizardData;
  } catch {
    data = {};
  }
  return { step: row.step, data, messageId: row.message_id, updatedAt: row.updated_at };
}

async function save(db: D1Database, chatId: number, step: Step, data: WizardData, messageId: number | null, now: number): Promise<void> {
  await db
    .prepare(
      `INSERT INTO wizard_state (chat_id, step, data_json, message_id, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT(chat_id) DO UPDATE SET step = excluded.step, data_json = excluded.data_json, message_id = excluded.message_id, updated_at = excluded.updated_at`,
    )
    .bind(chatId, step, JSON.stringify(data), messageId, now)
    .run();
}

async function clear(db: D1Database, chatId: number): Promise<void> {
  await db.prepare(`DELETE FROM wizard_state WHERE chat_id = ?1`).bind(chatId).run();
}

const isExpired = (state: State, now: number) => now - state.updatedAt > WIZARD_TTL_MS;

// ---------- formatting ----------

const longDate = new Intl.DateTimeFormat("lt-LT", { timeZone: "Europe/Vilnius", year: "numeric", month: "long", day: "numeric" });

/** "2026 m. gruodžio 2 d. 10:30" (Europe/Vilnius). */
export function longDateTime(ms: number): string {
  return `${longDate.format(ms)} ${vilniusTime(ms)}`;
}

/** "2027 m. kovo 15 d." for a YYYY-MM-DD date. */
function longIsoDate(date: string): string {
  return longDate.format(vilniusMidnight(date) + 12 * 3600_000);
}

/** The shared short institution name (shortOrganization), cut to fit a button. */
export function buttonName(name: string, max = 34): string {
  const short = shortOrganization(name);
  return short.length > max ? short.slice(0, max - 1).trimEnd() + "…" : short;
}

export const LABEL_MAX = 40;

/** Short name for buttons: shortOrganization without the part after the first comma and without parentheses. */
export function cleanOrgName(name: string): string {
  const short = shortOrganization(name);
  return short.replace(/\s*\([^)]*\)/g, "").split(",")[0]!.trim() || short;
}

/**
 * "Kauno miesto poliklinika · Šilainių pl. 18" when a disambiguator is known. The name always
 * loses everything after its first comma and any part in parentheses; with a street, a long name is cut so the
 * label stays within LABEL_MAX characters (where at least 16 characters of the name remain).
 */
export function orgLabel(name: string, street?: string): string {
  const base = cleanOrgName(name);
  if (!street) return buttonName(base, 28);
  const place = buttonName(street, 22);
  // A name of up to 24 characters stays whole; a longer one is cut so the label fits LABEL_MAX.
  const room = base.length <= 24 ? 24 : Math.max(16, LABEL_MAX - 3 - place.length);
  return `${buttonName(base, room)} · ${place}`;
}

/** Telegram buttons must never look the same: later repeats get " (2)", " (3)", … */
export function uniqueTexts(texts: string[]): string[] {
  const seen = new Map<string, number>();
  return texts.map((t) => {
    const n = (seen.get(t) ?? 0) + 1;
    seen.set(t, n);
    return n === 1 ? t : `${t} (${n})`;
  });
}

/** "Kaunas, Šilainių pl. 18" → "Šilainių pl. 18" (the part after the city); the whole address if there is no street. */
function streetOf(address: string | null | undefined): string | undefined {
  if (!address) return undefined;
  const rest = address.split(",").slice(1).join(",").trim();
  return rest || address.trim() || undefined;
}

/** "Gydytojas vaikų kardiologas" → "Vaikų kardiologas". */
export function friendlyProfession(name: string): string {
  const stripped = name.replace(/^Gydytojas,?\s+(?=\S)/u, "").replace(/\s+/g, " ").trim();
  return stripped.charAt(0).toLocaleUpperCase("lt") + stripped.slice(1);
}

// ---------- dates ----------

function addDays(date: string, days: number): string {
  return new Date(Date.parse(date + "T00:00:00Z") + days * 86_400_000).toISOString().slice(0, 10);
}

function validDate(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return date.toISOString().slice(0, 10);
}

/** Month names (genitive and nominative), lower case, no diacritics. */
const MONTH_NAMES: string[][] = [
  ["sausio", "sausis"],
  ["vasario", "vasaris"],
  ["kovo", "kovas"],
  ["balandzio", "balandis"],
  ["geguzes", "geguze"],
  ["birzelio", "birzelis"],
  ["liepos", "liepa"],
  ["rugpjucio", "rugpjutis"],
  ["rugsejo", "rugsejis"],
  ["spalio", "spalis"],
  ["lapkricio", "lapkritis"],
  ["gruodzio", "gruodis"],
];

/** 1–12 for a month word or a clear abbreviation of one ("gruod.", "Gruodžio", "gruodzio"); null otherwise. */
function monthFromWord(word: string): number | null {
  const w = normalize(word).replace(/\.+$/, "");
  if (w.length < 3) return null;
  const hits = MONTH_NAMES.flatMap((forms, i) => (forms.some((f) => f.startsWith(w)) ? [i + 1] : []));
  return hits.length === 1 ? hits[0]! : null;
}

/**
 * Reads year-month-day dates the way Lithuanians write them: "2027-03-15", "2027.03.15", "2027 03 15",
 * "03-15", "03.15", "kovo 15", "kovo 15 d.", "2027 m. kovo 15 d." (any case, with or without
 * diacritics). Day-first ("15.03", "15.03.2027") only when the first number cannot be a month (> 12).
 * Without a year, a date already past this year means next year. `today` is YYYY-MM-DD.
 */
export function parseUntilDate(input: string, today: string): { date: string } | { error: "invalid" | "past" } {
  const text = normalize(input).replace(/\.+$/, "");
  const year = Number(today.slice(0, 4));
  let m: RegExpExecArray | null;
  let parts: { y: number | null; m: number; d: number } | null = null;
  if ((m = /^(\d{4})\s*[-./ ]\s*(\d{1,2})\s*[-./ ]\s*(\d{1,2})$/.exec(text))) {
    parts = { y: +m[1]!, m: +m[2]!, d: +m[3]! };
  } else if ((m = /^(\d{1,2})\s*[-./ ]\s*(\d{1,2})\s*[-./ ]\s*(\d{4})$/.exec(text))) {
    if (+m[1]! > 12) parts = { y: +m[3]!, m: +m[2]!, d: +m[1]! };
  } else if ((m = /^(\d{1,2})\s*[-./ ]\s*(\d{1,2})$/.exec(text))) {
    const [a, b] = [+m[1]!, +m[2]!];
    parts = a > 12 ? { y: null, m: b, d: a } : { y: null, m: a, d: b };
  } else if ((m = /^(?:(\d{4})\s*(?:m\.?)?\s+)?([a-z]+\.?)\s*(\d{1,2})(?:\s*d)?$/.exec(text))) {
    const month = monthFromWord(m[2]!);
    if (month !== null) parts = { y: m[1] ? +m[1] : null, m: month, d: +m[3]! };
  } else if ((m = /^(\d{1,2})(?:\s*d\.?)?\s+([a-z]+)$/.exec(text))) {
    const month = monthFromWord(m[2]!);
    if (month !== null) parts = { y: null, m: month, d: +m[1]! };
  }
  if (!parts) return { error: "invalid" };

  let date = validDate(parts.y ?? year, parts.m, parts.d);
  if (date === null && parts.y === null) date = validDate(year + 1, parts.m, parts.d); // 02-29 of a leap year
  if (date === null) return { error: "invalid" };
  if (date < today) {
    if (parts.y !== null) return { error: "past" };
    date = validDate(year + 1, parts.m, parts.d);
    if (date === null) return { error: "invalid" };
  }
  return { date };
}

// ---------- rendering ----------

const btn = (text: string, data: string): InlineKeyboardButton => ({ text, callback_data: data });
const NAV: InlineKeyboardButton[] = [btn("⬅️ Atgal", "w:back"), btn("✖️ Atšaukti", "w:x")];

function header(step: Step, data: WizardData): string {
  const [n, total] = stepNumber(step, data);
  return `<b>➕ Naujas stebėjimas</b> · ${n} žingsnis iš ${total}\n\n`;
}

function placeLine(data: WizardData): string {
  return `${escapeHtml(data.specialtyLabel ?? "")}, ${escapeHtml(data.municipalityName ?? "")}`;
}

/** Value for the "Iki:" line, always in words: "2027 m. kovo 15 d." or "bet kada". */
function untilText(data: WizardData): string {
  return data.untilDate ? longIsoDate(data.untilDate) : "bet kada";
}

/** Value for the "Nuo:" line: "2026 m. gruodžio 5 d." or "dabar". */
function fromText(data: WizardData): string {
  return data.startDate ? longIsoDate(data.startDate) : "dabar";
}

/** "Nuo kada" quick choices: [callback arg, button text, days from today]; "now" first. */
const FROM_CHOICES: [string, string, number][] = [
  ["2d", "Po 2 dienų", 2],
  ["7d", "Po savaitės", 7],
];

/** Quick start choices that still fit before the until date. */
function fromChoices(data: WizardData, today: string): [string, string, string][] {
  return FROM_CHOICES.map(([arg, text, days]) => [arg, text, addDays(today, days)] as [string, string, string]).filter(
    ([, , date]) => !data.untilDate || date <= data.untilDate,
  );
}

function render(step: Step, data: WizardData, today: string): { text: string; markup: ReplyMarkup } {
  const rows: InlineKeyboardButton[][] = [];
  let body = "";
  const found = data.found ?? [];
  const foundPages = Math.max(1, Math.ceil(found.length / SEARCH_RESULTS));
  const foundPage = Math.min(Math.max(data.foundPage ?? 0, 0), foundPages - 1);
  /** The current page of results, the pager and "🔄 Ieškoti kitaip" (whenever something was searched). */
  const foundRows = () => {
    if (data.found === undefined) return [];
    const out = found.slice(foundPage * SEARCH_RESULTS, (foundPage + 1) * SEARCH_RESULTS).map(([value, text]) => [btn(text, value)]);
    const pager: InlineKeyboardButton[] = [];
    if (foundPage > 0) pager.push(btn("◀️ Ankstesni", `w:fp:${foundPage - 1}`));
    if (foundPage < foundPages - 1) pager.push(btn("Kiti ▶️", `w:fp:${foundPage + 1}`));
    if (pager.length) out.push(pager);
    out.push([btn("🔄 Ieškoti kitaip", "w:again")]);
    return out;
  };
  const foundNote = (none = NOTHING_FOUND) => {
    if (data.found === undefined) return "";
    if (found.length === 0) return `\n\n${none}`;
    if (found.length <= SEARCH_RESULTS) return "\n\nRadau – pasirinkite:";
    const from = foundPage * SEARCH_RESULTS + 1;
    return `\n\nRadau ${found.length}, rodau ${from}–${Math.min(from + SEARCH_RESULTS - 1, found.length)}. Jei nematote reikiamo, parašykite tiksliau.`;
  };

  switch (step) {
    case "who":
      body = "Kam ieškote vizito?";
      rows.push([btn("👤 Suaugusiam", "w:who:a"), btn("🧒 Vaikui", "w:who:c")]);
      break;

    case "specialty":
      body = "Pas kokį gydytoją norite patekti?\n\nJei reikiamo nėra sąraše, spauskite „🔎 Kitas gydytojas“.";
      for (const s of popularFor(data.child)) rows.push([btn(s.text, `w:sp:${s.code}`)]);
      rows.push([btn("🔎 Kitas gydytojas", "w:sps")]);
      rows.push([btn("👨‍⚕️ Ieškoti pagal gydytojo pavardę", "w:spd")]);
      break;

    case "specialty_search":
      body = "Parašykite gydytojo specialybę ar jos dalį ir išsiųskite žinutę.\nPavyzdžiui: <i>psichiatras</i> arba <i>alergologas</i>." + TYPE_AGAIN + foundNote();
      rows.push(...foundRows());
      break;

    case "municipality": {
      body = "Kuriame mieste ar rajone ieškoti?";
      for (let i = 0; i < POPULAR_MUNICIPALITIES.length; i += 2) {
        rows.push(POPULAR_MUNICIPALITIES.slice(i, i + 2).map((m) => btn(m.text, `w:mu:${m.id}`)));
      }
      rows.push([btn("🔎 Kita savivaldybė", "w:mus")]);
      break;
    }

    case "municipality_search":
      body = "Parašykite miesto ar rajono pavadinimą ar jo dalį.\nPavyzdžiui: <i>Utena</i> arba <i>Kauno r.</i>" + TYPE_AGAIN + foundNote();
      rows.push(...foundRows());
      break;

    case "institution": {
      const orgs = data.orgs ?? [];
      if (data.orgsError) {
        body = `${placeLine(data)}\n\nDabar nepavyko gauti įstaigų sąrašo. Galite stebėti visas įstaigas arba susirasti savo įstaigą pagal pavadinimą.`;
      } else if (orgs.length === 0) {
        body = `${placeLine(data)}\n\nŠiuo metu laisvų laikų nėra. Bet aš vis tiek galiu stebėti ir pranešti, kai atsiras.\n\nPasirinkite, kurią įstaigą stebėti:`;
      } else {
        const pages = Math.ceil(orgs.length / INSTITUTIONS_PER_PAGE);
        const page = Math.min(Math.max(data.page ?? 0, 0), pages - 1);
        body = `${placeLine(data)}\n\nKurioje gydymo įstaigoje?\nPrie kiekvienos parašytas artimiausias laisvas laikas.`;
        if (pages > 1) body += `\n\nPuslapis ${page + 1} iš ${pages}.`;
        const texts = uniqueTexts(orgs.map(([, name, earliest, street]) => `${orgLabel(name, street)} · nuo ${shortDay(earliest)}`));
        orgs.forEach(([id], i) => {
          if (Math.floor(i / INSTITUTIONS_PER_PAGE) === page) rows.push([btn(texts[i]!, `w:in:${id}`)]);
        });
        const pager: InlineKeyboardButton[] = [];
        if (page > 0) pager.push(btn("◀️ Ankstesni", `w:pg:${page - 1}`));
        if (page < pages - 1) pager.push(btn("Kiti ▶️", `w:pg:${page + 1}`));
        if (pager.length) rows.push(pager);
      }
      rows.push([btn("🏥 Bet kuri įstaiga", "w:in:any")]);
      rows.push([btn("🔎 Mano įstaigos nėra sąraše", "w:ins")]);
      break;
    }

    case "institution_search":
      body = `${placeLine(data)}\n\nParašykite įstaigos pavadinimą ar jo dalį.\nPavyzdžiui: <i>Santaros</i> arba <i>poliklinika</i>.` + TYPE_AGAIN + foundNote();
      rows.push(...foundRows());
      break;

    case "service": {
      const services = data.services ?? [];
      const pages = Math.max(1, Math.ceil(services.length / SERVICES_PER_PAGE));
      const page = Math.min(Math.max(data.servicePage ?? 0, 0), pages - 1);
      const where = data.organizationId != null ? `\n🏥 ${escapeHtml(shortOrganization(data.organizationName ?? ""))}` : "";
      // A tag every choice has is said once in the text instead of on every button.
      const allReferral = services.every((o) => o[2] === 1);
      const allPaid = services.every((o) => o[3] === 1);
      const help = services.some((o) => o[5] === 1) ? SERVICE_HELP : SERVICE_HELP_NO_GENERAL;
      body = `${placeLine(data)}${where}\n\nKokios paslaugos reikia?\nPrie kiekvienos parašytas artimiausias laisvas laikas.\n${help}`;
      if (allReferral) body += "\nVisoms paslaugoms reikia siuntimo.";
      if (allPaid) body += "\nVisos paslaugos mokamos.";
      if (pages > 1) body += `\n\nPuslapis ${page + 1} iš ${pages}.`;
      const texts = uniqueTexts(
        services.map(([, label, referral, paid, earliest]) => `nuo ${shortDay(earliest)} · ${label}${referral && !allReferral ? " · reikia siuntimo" : ""}${paid && !allPaid ? " · mokamas" : ""}`),
      );
      services.forEach((_, i) => {
        if (Math.floor(i / SERVICES_PER_PAGE) === page) rows.push([btn(texts[i]!, `w:sv:${i}`)]);
      });
      const pager: InlineKeyboardButton[] = [];
      if (page > 0) pager.push(btn("◀️ Ankstesni", `w:svp:${page - 1}`));
      if (page < pages - 1) pager.push(btn("Kiti ▶️", `w:svp:${page + 1}`));
      if (pager.length) rows.push(pager);
      rows.push([btn("✅ Bet kuri paslauga", "w:sv:any")]);
      break;
    }

    case "doctor_institution":
      body =
        `${escapeHtml(data.municipalityName ?? "")}\n\nParašykite gydymo įstaigos pavadinimą ar jo dalį ir išsiųskite žinutę.\nPavyzdžiui: <i>Kauno klinikos</i> arba <i>poliklinika</i>.` +
        TYPE_AGAIN +
        foundNote();
      rows.push(...foundRows());
      break;

    case "doctor":
      body = `🏥 ${escapeHtml(shortOrganization(data.organizationName ?? ""))}\n\nParašykite gydytojo pavardę ar jos dalį ir išsiųskite žinutę.\nPavyzdžiui: <i>Petraitis</i> arba <i>Petr</i>.` + TYPE_AGAIN + foundNote(DOCTOR_NOT_FOUND);
      rows.push(...foundRows());
      break;

    case "until":
      body = "Iki kada jums tiktų vizitas?\nPranešiu tik apie laikus iki šios dienos.";
      rows.push([btn("Bet kada", "w:un:any")], [btn("Per 2 savaites", "w:un:14d")], [btn("Per mėnesį", "w:un:1m")], [btn("Per 3 mėnesius", "w:un:3m")], [btn("✏️ Įvesti datą", "w:un:type")]);
      break;

    case "until_date":
      body = `Parašykite datą, iki kurios jums tiktų vizitas, ir išsiųskite žinutę.\n${DATE_HELP}`;
      break;

    case "from":
      body = "Nuo kada jums tiktų vizitas?\nPranešiu tik apie laikus nuo šios dienos.";
      rows.push([btn("Nuo dabar", "w:fr:now")], ...fromChoices(data, today).map(([arg, text]) => [btn(text, `w:fr:${arg}`)]), [btn("✏️ Savo data", "w:fr:type")]);
      break;

    case "from_date":
      body = `Parašykite datą, nuo kurios jums tiktų vizitas, ir išsiųskite žinutę.\n${DATE_HELP}`;
      break;

    case "confirm":
      body = [
        "<b>Patikrinkite, ar viskas teisingai:</b>",
        "",
        `👤 Kam: ${data.child ? "vaikui" : "suaugusiam"}`,
        ...(data.byDoctor
          ? [`👨‍⚕️ Gydytojas: ${escapeHtml(data.doctorName ?? "")}`, `🏥 Įstaiga: ${escapeHtml(shortOrganization(data.organizationName ?? ""))}`, `📍 Vieta: ${escapeHtml(data.municipalityName ?? "")}`]
          : [
              `🩺 Gydytojas: ${escapeHtml(data.specialtyLabel ?? "")}`,
              `📍 Vieta: ${escapeHtml(data.municipalityName ?? "")}`,
              `🏥 Įstaiga: ${data.organizationId != null ? escapeHtml(shortOrganization(data.organizationName ?? "")) : "bet kuri"}`,
              `🔬 Paslauga: ${data.healthcareServiceIds?.length ? escapeHtml(data.serviceLabel ?? "") : "bet kuri"}`,
            ]),
        `🗓️ Nuo: ${fromText(data)}`,
        `🗓️ Iki: ${untilText(data)}`,
      ].join("\n");
      rows.push([btn("✅ Pradėti stebėti", "w:ok")]);
      break;
  }
  if (data.notice) body += `\n\n⚠️ ${data.notice}`;
  // Step 1 has nothing to go back to.
  rows.push(step === "who" ? [NAV[1]!] : NAV);
  return { text: header(step, data) + body, markup: inlineKeyboard(rows) };
}

// ---------- flow ----------

/** Shows a step: edits the wizard message in place, or (after the user typed something) replaces it with a new one at the bottom. */
async function show(w: WizardCtx, chatId: number, state: State | null, step: Step, data: WizardData, fresh = false): Promise<void> {
  const view = render(step, data, vilniusDate(w.now));
  let messageId = state?.messageId ?? null;
  if (fresh || messageId === null) {
    if (messageId !== null) await w.api.delete(chatId, messageId);
    messageId = (await w.api.sendForId(chatId, view.text, view.markup)) ?? null;
  } else {
    await w.api.edit(chatId, messageId, view.text, view.markup);
  }
  const { notice: _notice, ...kept } = data;
  await save(w.db, chatId, step, kept, messageId, w.now);
}

/**
 * Interim wizard message (step header + "⏳ …", no buttons) while something slow runs, so the person
 * always sees a reaction. `fresh` (after typed input): replaces the wizard message with a new one at the
 * bottom of the chat and remembers its id; the result then edits that message in place.
 */
async function loading(w: WizardCtx, chatId: number, state: State, step: Step, text: string, fresh = false): Promise<void> {
  const body = header(step, state.data) + text;
  if (fresh || state.messageId === null) {
    if (state.messageId !== null) await w.api.delete(chatId, state.messageId);
    state.messageId = (await w.api.sendForId(chatId, body)) ?? null;
    await w.db.prepare(`UPDATE wizard_state SET message_id = ?1, updated_at = ?2 WHERE chat_id = ?3`).bind(state.messageId, w.now, chatId).run();
  } else {
    await w.api.edit(chatId, state.messageId, body);
  }
}

/** "➕ Naujas stebėjimas": checks the active-watch limit, then sends step 1. */
export async function startWizard(w: WizardCtx, chatId: number): Promise<void> {
  if (!(await canActivateMore(w.db, chatId))) return w.api.send(chatId, LIMIT_REACHED, MENU);
  const old = await load(w.db, chatId);
  if (old?.messageId != null) await w.api.delete(chatId, old.messageId);
  await show(w, chatId, null, "who", {});
}

/** Typed text while a wizard is open. Returns false if the wizard does not take text now. */
export async function wizardText(w: WizardCtx, chatId: number, text: string): Promise<boolean> {
  const state = await load(w.db, chatId);
  if (!state) return false;
  if (isExpired(state, w.now)) {
    await clear(w.db, chatId);
    if (state.messageId !== null) await w.api.edit(chatId, state.messageId, EXPIRED_TEXT);
    await w.api.send(chatId, EXPIRED_TEXT, MENU);
    return true;
  }
  if (!TYPING_STEPS.includes(state.step)) return false;
  const data: WizardData = { ...state.data, foundPage: 0 };
  await w.api.typing(chatId);
  // Searches may call e.sveikata or scan a list: show "⏳ Ieškau…" at the bottom first, then the result in its place.
  if (state.step !== "until_date" && state.step !== "from_date") await loading(w, chatId, state, state.step, LOADING_SEARCH, true);

  switch (state.step) {
    case "specialty_search": {
      let professions: { code: number; name: string }[];
      try {
        professions = await getProfessions(w.db, w.fetch, w.now);
      } catch (error) {
        if (!(error instanceof IprError)) throw error;
        professions = POPULAR_SPECIALTIES.flatMap((s) => [s, ...(s.child ? [s.child] : [])]).map((s) => ({ code: s.code, name: s.label }));
      }
      // Children's professions first for a child; hidden for an adult. Each button carries its own code.
      const matches = searchByName(professions, text, (p) => p.name).map((p) => ({ code: p.code, text: friendlyProfession(p.name) }));
      const ordered = data.child
        ? [...matches.filter((p) => isChildrenProfession(p.text)), ...matches.filter((p) => !isChildrenProfession(p.text))]
        : matches.filter((p) => !isChildrenProfession(p.text));
      data.found = ordered.map((p) => [`w:sp:${p.code}`, p.text]);
      break;
    }
    case "municipality_search": {
      let municipalities: { id: number; name: string }[];
      try {
        municipalities = await getMunicipalities(w.db, w.fetch, w.now);
      } catch (error) {
        if (!(error instanceof IprError)) throw error;
        municipalities = POPULAR_MUNICIPALITIES.map((m) => ({ id: m.id, name: m.text }));
      }
      data.found = searchByName(municipalities, text, (m) => m.name).map((m) => [`w:mu:${m.id}`, m.name]);
      break;
    }
    case "doctor": {
      try {
        const doctors = await getSpecialists(w.db, w.fetch, data.organizationId!, w.now);
        data.found = searchSpecialists(doctors, text).map((s) => [`w:dr:${s.id}`, s.name]);
      } catch (error) {
        if (!(error instanceof IprError)) throw error;
        data.found = undefined;
        data.notice = DOCTORS_UNAVAILABLE;
      }
      break;
    }
    case "institution_search":
    case "doctor_institution": {
      const prefix = state.step === "doctor_institution" ? "w:di:" : "w:in:";
      let institutions = await institutionsIn(w.db, data.municipalityId!);
      if (institutions.length === 0 && !(await institutionsFresh(w.db, w.now))) {
        try {
          await refreshInstitutions(w.db, w.fetch, w.now);
          institutions = await institutionsIn(w.db, data.municipalityId!);
        } catch (error) {
          if (!(error instanceof IprError)) throw error;
        }
      }
      // Institutions with free times for the chosen profession (specialty branch) go first and say so.
      const withTimes = new Map((state.step === "institution_search" ? (data.orgs ?? []) : []).map(([id, , earliest]) => [id, earliest]));
      const matches = searchByName(institutions, text, (i) => `${i.name} ${i.address ?? ""}`, Infinity, {
        exact: (i) => [i.name, shortOrganization(i.name)],
        rankName: (i) => shortOrganization(i.name),
        first: (i) => withTimes.has(i.id),
      });
      const when = (id: number) => {
        if (!withTimes.has(id)) return "";
        const earliest = withTimes.get(id)!;
        return Number.isFinite(earliest) ? ` · nuo ${shortDay(earliest)}` : " · yra laikų";
      };
      const texts = uniqueTexts(matches.map((i) => orgLabel(i.name, streetOf(i.address)) + when(i.id)));
      data.found = matches.map((i, k) => [prefix + i.id, texts[k]!]);
      break;
    }
    case "until_date": {
      const parsed = parseUntilDate(text, vilniusDate(w.now));
      if ("error" in parsed) {
        data.notice = parsed.error === "past" ? `Ši data jau praėjo. Parašykite šiandienos arba vėlesnę datą. ${DATE_HELP}` : `Nesupratau datos. ${DATE_HELP}`;
        await show(w, chatId, state, "until_date", data, true);
        return true;
      }
      data.untilDate = parsed.date;
      // A start date after the new until date no longer fits.
      if (data.startDate && data.startDate > parsed.date) data.startDate = null;
      await show(w, chatId, state, "from", data, true);
      return true;
    }
    case "from_date": {
      const today = vilniusDate(w.now);
      const parsed = parseUntilDate(text, today);
      if ("error" in parsed || (data.untilDate && parsed.date > data.untilDate)) {
        data.notice =
          "error" in parsed
            ? parsed.error === "past"
              ? `Ši data jau praėjo. Parašykite šiandienos arba vėlesnę datą. ${DATE_HELP}`
              : `Nesupratau datos. ${DATE_HELP}`
            : `Ši data vėlesnė nei „Iki“ data (${longIsoDate(data.untilDate!)}). Parašykite ankstesnę datą.`;
        await show(w, chatId, state, "from_date", data, true);
        return true;
      }
      // Today is the same as "from now".
      data.startDate = parsed.date > today ? parsed.date : null;
      await show(w, chatId, state, "confirm", data, true);
      return true;
    }
  }
  await show(w, chatId, state, state.step, data);
  return true;
}

/** Step 4's institutions (earliest first) and summary groups from one summary call, children's filter applied. */
export function institutionsFromSummary(body: SummaryGroup[], child: boolean | undefined): { orgs: Org[]; groups: Group[] } {
  const groups: Group[] = [];
  const byOrg = new Map<number, Org>();
  for (const g of body) {
    if (!child && isChildrenService(g.healthcareServiceName)) continue;
    const id = Number(g.organizationId);
    if (!Number.isSafeInteger(id)) continue;
    groups.push([id, g.healthcareServiceId, String(g.healthcareServiceName), g.earliestTime, g.referralNeed?.type === "T" ? 1 : 0, g.fundType?.type === "M" ? 1 : 0]);
    const prev = byOrg.get(id);
    if (!prev || g.earliestTime < prev[2]) byOrg.set(id, [id, String(g.organizationName ?? prev?.[1] ?? id), g.earliestTime]);
  }
  return { orgs: [...byOrg.values()].sort((a, b) => a[2] - b[2]), groups };
}

/** Loads the institutions with free times for the chosen specialty and municipality (one summary call). */
async function loadInstitutions(w: WizardCtx, data: WizardData): Promise<void> {
  data.page = 0;
  data.orgs = [];
  data.groups = [];
  data.services = undefined;
  data.orgsError = false;
  try {
    const { body } = await new IprClient({ fetch: w.fetch }).searchSummary(
      summaryQuery({ municipalityId: data.municipalityId!, professionCode: data.professionCode! }),
    );
    Object.assign(data, institutionsFromSummary(body, data.child));
    await disambiguate(w, data.orgs!);
  } catch (error) {
    if (!(error instanceof IprError)) throw error;
    data.orgsError = true;
  }
}

/**
 * Several entries with the same short name (one chain, several branches): add the street from the
 * institutions table (the full address if the streets also match). Fills an empty table on demand.
 * Any texts still equal get numbered when rendered (uniqueTexts).
 */
async function disambiguate(w: WizardCtx, orgs: Org[]): Promise<void> {
  const groups = new Map<string, Org[]>();
  for (const org of orgs) {
    const key = orgLabel(org[1]);
    groups.set(key, [...(groups.get(key) ?? []), org]);
  }
  const repeated = [...groups.values()].filter((g) => g.length > 1);
  if (repeated.length === 0) return;
  if (!(await w.db.prepare(`SELECT 1 AS x FROM institutions LIMIT 1`).first())) {
    await refreshInstitutions(w.db, w.fetch, w.now).catch((error) => {
      if (!(error instanceof IprError)) throw error;
    });
  }
  for (const group of repeated) {
    const addresses = await Promise.all(group.map(async (org) => (await getInstitution(w.db, org[0]))?.address ?? null));
    const streets = addresses.map(streetOf);
    const streetsDiffer = new Set(streets).size === streets.length;
    group.forEach((org, i) => {
      const extra = streetsDiffer ? streets[i] : (addresses[i] ?? undefined);
      if (extra) org[3] = extra;
    });
  }
}

/** Callback buttons with data "w:…". */
export async function wizardCallback(w: WizardCtx, chatId: number, messageId: number, queryId: string, data: string): Promise<void> {
  const state = await load(w.db, chatId);
  if (!state || isExpired(state, w.now) || state.messageId !== messageId) {
    if (state && isExpired(state, w.now)) await clear(w.db, chatId);
    await w.api.answer(queryId);
    return w.api.edit(chatId, messageId, EXPIRED_TEXT);
  }
  await w.api.answer(queryId);
  const d: WizardData = { ...state.data, found: undefined, foundPage: undefined };
  const go = (step: Step) => show(w, chatId, state, step, d);
  const [, action = "", arg = ""] = data.split(":");

  switch (action) {
    case "x":
      await clear(w.db, chatId);
      return w.api.edit(chatId, messageId, CANCELLED_TEXT);

    case "back": {
      const prev = previousStep(state.step, d);
      if (prev === null) {
        await clear(w.db, chatId);
        return w.api.edit(chatId, messageId, CANCELLED_TEXT);
      }
      return go(prev);
    }

    case "who":
      if (state.step !== "who" || (arg !== "a" && arg !== "c")) return;
      d.child = arg === "c";
      // Who changed: the institution list (children's services filter) must be rebuilt.
      d.orgs = undefined;
      return go("specialty");

    case "fp":
      if (!TYPING_STEPS.includes(state.step) || !state.data.found) return;
      d.found = state.data.found;
      d.foundPage = Number(arg) || 0;
      return go(state.step);

    case "again":
      if (!TYPING_STEPS.includes(state.step)) return;
      return go(state.step);

    case "sps":
      if (state.step !== "specialty") return;
      return go("specialty_search");

    case "spd":
      if (state.step !== "specialty") return;
      d.byDoctor = true;
      d.professionCode = undefined;
      d.specialtyLabel = undefined;
      d.orgs = undefined;
      return go("municipality");

    case "sp": {
      if (state.step !== "specialty" && state.step !== "specialty_search") return;
      const code = Number(arg);
      // From search results: exactly the profession whose button was pressed, with the name shown on it.
      const fromSearch = state.step === "specialty_search" ? state.data.found?.find(([value]) => value === data)?.[1] : undefined;
      let label = fromSearch ?? popularSpecialtyLabel(code, d.child);
      if (!label) {
        await loading(w, chatId, state, state.step, LOADING_SEARCH);
        const professions = await getProfessions(w.db, w.fetch, w.now).catch(() => []);
        const p = professions.find((x) => x.code === code);
        if (!p) return go(state.step);
        label = friendlyProfession(p.name);
      }
      d.professionCode = code;
      d.specialtyLabel = label;
      d.orgs = undefined;
      d.byDoctor = false;
      d.specialistId = undefined;
      d.doctorName = undefined;
      return go("municipality");
    }

    case "mus":
      if (state.step !== "municipality") return;
      return go("municipality_search");

    case "mu": {
      if (state.step !== "municipality" && state.step !== "municipality_search") return;
      const id = Number(arg);
      // Doctor branch: no free-times list here, the institution is typed in the next step.
      if (!d.byDoctor) await loading(w, chatId, state, "institution", LOADING_SLOTS);
      let name = popularMunicipalityName(id);
      if (!name) {
        const all = await getMunicipalities(w.db, w.fetch, w.now).catch(() => []);
        name = all.find((m) => m.id === id)?.name;
        if (!name) return go(state.step);
      }
      if (d.municipalityId !== id) {
        d.organizationId = undefined;
        d.organizationName = undefined;
      }
      d.municipalityId = id;
      d.municipalityName = name;
      if (d.byDoctor) return go("doctor_institution");
      await loadInstitutions(w, d);
      return go("institution");
    }

    case "pg":
      if (state.step !== "institution") return;
      d.page = Number(arg) || 0;
      return go("institution");

    case "ins":
      if (state.step !== "institution") return;
      return go("institution_search");

    case "in": {
      if (state.step !== "institution" && state.step !== "institution_search") return;
      if (d.municipalityId == null || d.professionCode == null) return go("who");
      if (arg === "any") {
        d.organizationId = null;
        d.organizationName = undefined;
        return toService(d, go);
      }
      const id = Number(arg);
      const fromList = d.orgs?.find(([orgId]) => orgId === id);
      const name = fromList ? fromList[1] : (await getInstitution(w.db, id))?.name;
      if (!Number.isSafeInteger(id) || !name) return go(state.step);
      d.organizationId = id;
      d.organizationName = name;
      return toService(d, go);
    }

    case "svp":
      if (state.step !== "service") return;
      d.servicePage = Number(arg) || 0;
      return go("service");

    case "sv": {
      if (state.step !== "service" || !d.services) return;
      if (arg === "any") {
        d.healthcareServiceIds = null;
        d.serviceLabel = undefined;
        return go("until");
      }
      const option = d.services[Number(arg)];
      if (!option) return go("service");
      d.healthcareServiceIds = option[0];
      d.serviceLabel = option[1];
      return go("until");
    }

    case "di": {
      if (state.step !== "doctor_institution" || d.municipalityId == null) return;
      const id = Number(arg);
      const institution = Number.isSafeInteger(id) ? await getInstitution(w.db, id) : null;
      if (!institution) return go(state.step);
      if (d.organizationId !== id) {
        d.specialistId = undefined;
        d.doctorName = undefined;
      }
      d.organizationId = id;
      d.organizationName = institution.name;
      return go("doctor");
    }

    case "dr": {
      if (state.step !== "doctor" || d.organizationId == null) return;
      const id = Number(arg);
      const name = state.data.found?.find(([value]) => value === data)?.[1];
      if (!Number.isSafeInteger(id) || !name) return go(state.step);
      d.specialistId = id;
      d.doctorName = name;
      return go("until");
    }

    case "un": {
      if (state.step !== "until") return;
      const today = vilniusDate(w.now);
      if (arg === "type") return go("until_date");
      const until: Record<string, string | null> = { any: null, "14d": addDays(today, 14), "1m": addMonths(today, 1), "3m": addMonths(today, 3) };
      if (!(arg in until)) return;
      d.untilDate = until[arg]!;
      if (d.startDate && d.untilDate && d.startDate > d.untilDate) d.startDate = null;
      return go("from");
    }

    case "fr": {
      if (state.step !== "from") return;
      if (arg === "type") return go("from_date");
      if (arg === "now") {
        d.startDate = null;
        return go("confirm");
      }
      const choice = fromChoices(d, vilniusDate(w.now)).find(([value]) => value === arg);
      if (!choice) return go("from");
      d.startDate = choice[2];
      return go("confirm");
    }

    case "ok":
      if (state.step !== "confirm") return;
      await loading(w, chatId, state, "confirm", LOADING_SAVE);
      return finish(w, chatId, messageId, d);
  }
}

/** Button label of a service: "Bendra konsultacija" (+ " (vaikams)") for general ones, else the short name. */
export function serviceButtonLabel(name: string): string {
  if (!isGeneralService(name)) return shortServiceName(name);
  return GENERAL_SERVICE + (isChildrenService(name) ? " (vaikams)" : "");
}

/**
 * The service step's choices for the chosen institution (or all for any institution): one per
 * healthcareServiceId; ids whose buttons would read the same (same label and tags, e.g. one service in
 * several institutions) share a choice. General consultations first, then by earliest time.
 */
export function serviceOptions(groups: Group[], organizationId: number | null | undefined): ServiceOption[] {
  const byLabel = new Map<string, ServiceOption>();
  for (const [org, serviceId, name, earliest, referral, paid] of groups) {
    if (organizationId != null && org !== organizationId) continue;
    const label = serviceButtonLabel(name);
    const key = `${label}\u0000${referral}${paid}`;
    const option = byLabel.get(key);
    if (!option) byLabel.set(key, [[serviceId], label, referral, paid, earliest, isGeneralService(name) ? 1 : 0]);
    else {
      if (!option[0].some((id) => String(id) === String(serviceId))) option[0].push(serviceId);
      option[4] = Math.min(option[4], earliest);
    }
  }
  return [...byLabel.values()].sort((a, b) => b[5] - a[5] || a[4] - b[4]);
}

/** After the institution: the service step, or straight to "until" when there is nothing to choose. */
function toService(d: WizardData, go: (step: Step) => Promise<void>): Promise<void> {
  d.services = d.groups ? serviceOptions(d.groups, d.organizationId) : [];
  d.servicePage = 0;
  d.healthcareServiceIds = null;
  d.serviceLabel = undefined;
  return go(d.services.length > 1 ? "service" : "until");
}

/** Earliest free time known from step 4 for the chosen institution (or any) and service, or null if none; undefined if unknown. */
function earliestFor(d: WizardData): number | null | undefined {
  if (d.orgsError) return undefined;
  if (d.groups) {
    const ids = d.healthcareServiceIds?.map(String);
    const times = d.groups
      .filter(([org, serviceId]) => (d.organizationId == null || org === d.organizationId) && (!ids || ids.includes(String(serviceId))))
      .map(([, , , t]) => t);
    return times.length ? Math.min(...times) : null;
  }
  const orgs = d.orgs ?? [];
  const list = d.organizationId != null ? orgs.filter(([id]) => id === d.organizationId) : orgs;
  return list.length ? Math.min(...list.map(([, , t]) => t)) : null;
}

/** Doctor branch: one summary call for this specialist; earliest time, null if none, undefined if e.sveikata failed. */
async function doctorEarliest(w: WizardCtx, d: WizardData): Promise<number | null | undefined> {
  const criteria = criteriaFromWizard(d);
  try {
    const { body } = await new IprClient({ fetch: w.fetch }).searchSummary(summaryQuery(criteria));
    const times = body
      .filter((g) => Number(g.organizationId) === criteria.organizationId)
      .filter((g) => criteria.includeChildren || !isChildrenService(g.healthcareServiceName))
      .map((g) => g.earliestTime);
    return times.length ? Math.min(...times) : null;
  } catch (error) {
    if (!(error instanceof IprError)) throw error;
    return undefined;
  }
}

export function criteriaFromWizard(d: WizardData): WatchCriteria {
  if (d.byDoctor) {
    const criteria: WatchCriteria = {
      municipalityId: d.municipalityId!,
      organizationId: d.organizationId!,
      specialistId: d.specialistId!,
      paymentType: 0,
      referralNeedType: 0,
      label: d.doctorName,
      organizationName: d.organizationName,
      municipalityName: d.municipalityName,
    };
    if (d.child) criteria.includeChildren = true;
    return criteria;
  }
  const criteria: WatchCriteria = {
    municipalityId: d.municipalityId!,
    professionCode: d.professionCode!,
    paymentType: 0,
    referralNeedType: 0,
    label: d.specialtyLabel + (d.child && !isChildrenProfession(d.specialtyLabel ?? "") ? " (vaikui)" : ""),
    municipalityName: d.municipalityName,
    healthcareServiceIds: d.healthcareServiceIds?.length ? d.healthcareServiceIds : null,
  };
  if (d.healthcareServiceIds?.length && d.serviceLabel) criteria.serviceLabel = d.serviceLabel;
  if (d.organizationId != null) {
    criteria.organizationId = d.organizationId;
    criteria.organizationName = d.organizationName;
  }
  if (d.child) criteria.includeChildren = true;
  return criteria;
}

async function finish(w: WizardCtx, chatId: number, messageId: number, d: WizardData): Promise<void> {
  // Normally asked before the wizard starts; this covers a wizard opened before consent existed or after /delete.
  if (!(await hasConsented(w.db, chatId))) {
    await clear(w.db, chatId);
    return w.api.edit(chatId, messageId, CONSENT_TEXT, consentButtons());
  }
  const criteria = criteriaFromWizard(d);
  const duplicate = await findDuplicateWatch(w.db, chatId, criteria, d.untilDate ?? null, d.startDate ?? null);
  if (duplicate) {
    await clear(w.db, chatId);
    await w.api.edit(chatId, messageId, DUPLICATE_WATCH);
    return w.api.send(chatId, watchCard(duplicate, w.now), watchButtons(duplicate));
  }
  let watchId: number;
  try {
    watchId = await createWatch(w.db, { chatId, criteria, untilDate: d.untilDate ?? null, startDate: d.startDate ?? null }, w.now);
  } catch (error) {
    if (!(error instanceof WatchLimitError)) throw error;
    await clear(w.db, chatId);
    await w.api.edit(chatId, messageId, LIMIT_REACHED);
    return w.api.send(chatId, "Pasirinkite, ką norite daryti, meniu apačioje 👇", MENU);
  }
  await clear(w.db, chatId);

  const earliest = d.byDoctor ? await doctorEarliest(w, d) : earliestFor(d);
  const lines = ["✅ <b>Stebiu!</b>", escapeHtml(watchLabel({ id: watchId, criteria_json: JSON.stringify(criteria) }))];
  if (earliest === null && d.byDoctor) {
    lines.push(DOCTOR_NO_SLOTS);
    await w.api.edit(chatId, messageId, lines.join("\n"));
    return w.api.send(chatId, "Pasirinkite, ką norite daryti toliau, meniu apačioje 👇", MENU);
  }
  const startsAt = d.startDate ? vilniusMidnight(d.startDate) : null;
  if (earliest === null) lines.push("Laisvų laikų dabar nėra.");
  // The earliest time known here is before the chosen start: the first one after it is not known yet.
  else if (earliest !== undefined && !(startsAt !== null && earliest < startsAt)) {
    if (d.untilDate && earliest > vilniusEndOfDay(d.untilDate)) {
      lines.push(`Laisvų laikų iki jūsų pasirinktos datos dabar nėra (artimiausias – ${longDateTime(earliest)}).`);
    } else {
      lines.push(`Šiuo metu artimiausias laikas – ${longDateTime(earliest)}.`);
    }
  }
  lines.push(`Pirmą pranešimą atsiųsiu per ${CHECK_INTERVAL_MINUTES} min., jei bus laikų.`);
  await w.api.edit(chatId, messageId, lines.join("\n"));
  await w.api.send(chatId, "Pasirinkite, ką norite daryti toliau, meniu apačioje 👇", MENU);
}
