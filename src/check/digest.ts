import type { WatchCriteria } from "./criteria";
import type { InlineButton } from "./telegram";
import { vilniusDate, vilniusTime } from "./time";

/** One slot as shown in a digest message. */
export interface DigestSlot {
  date: number;
  doctor: string | null;
  service: string;
  organization: string | null;
  url: string;
  /** Visit needs a referral (siuntimas). */
  referralRequired: boolean;
  /** Patient pays (not covered by Ligonių kasos / PSDF). */
  paid: boolean;
}

/** Escapes text for Telegram parse_mode HTML. */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const lithuanianDate = new Intl.DateTimeFormat("lt-LT", {
  timeZone: "Europe/Vilnius",
  year: "numeric",
  month: "long",
  day: "numeric",
  weekday: "long",
});

/** "2027 m. sausio 22 d., penktadienis" (Europe/Vilnius). */
export function lithuanianDay(ms: number): string {
  return lithuanianDate.format(ms);
}

/** "JONAS JONAITIS-ŠIMKUTĖ" → "Jonas Jonaitis-Šimkutė". */
export function titleCaseName(name: string): string {
  // Plain (not "lt" locale) case mapping: same result for Lithuanian names and ~4× cheaper, which
  // matters when a whole institution's doctor list (~1000 names) is title-cased in one request.
  return name
    .trim()
    .toLowerCase()
    .replace(/(^|[\s-])([^\s-])/g, (_, sep: string, first: string) => sep + first.toUpperCase())
    .replace(/\s+/g, " ");
}

/** Legal-form words dropped from institution names, wherever they stand ("UAB X", "X, UAB", "X MB"). */
const LEGAL_TOKENS = new Set(["UAB", "VšĮ", "VŠĮ", "MB", "AB", "BĮ", "VĮ", "IĮ", "TŪB", "KŪB"]);
const LEGAL_PHRASES = [/viešoji įstaiga/giu, /uždaroji akcinė bendrovė/giu, /akcinė bendrovė/giu, /mažoji bendrija/giu, /individuali įmonė/giu, /biudžetinė įstaiga/giu];
/** Well-known names: the first match wins and replaces the whole name or a part of it. */
const KNOWN_SHORT: [RegExp, string | null][] = [
  [/Kauno klinikos/iu, null],
  [/Santaros klinikos/iu, null],
  [/Lietuvos sveikatos mokslų universiteto( ligoninė)?/iu, "LSMU"],
  [/Vilniaus universiteto ligoninė/iu, "VUL"],
];

/**
 * The one short institution name used in wizard buttons, watch titles and digests: no legal form
 * (UAB, VšĮ, MB, "Viešoji įstaiga", …), no quotes, no stray commas, single spaces; university
 * hospitals collapse to their common names ("Kauno klinikos", "LSMU Kauno ligoninė").
 */
export function shortOrganization(name: string): string {
  let s = name.replace(/[„“”"«»]/g, " ");
  for (const re of LEGAL_PHRASES) s = s.replace(re, " ");
  s = s
    .split(/\s+/)
    .filter((token) => !LEGAL_TOKENS.has(token.replace(/^[,;]+|[,;]+$/g, "")))
    .join(" ")
    .replace(/\s+,/g, ",")
    .replace(/,(\s*,)+/g, ",")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/^[\s,;]+|[\s,;]+$/g, "")
    .replace(/\s+/g, " ");
  for (const [re, to] of KNOWN_SHORT) {
    const m = s.match(re);
    if (m) return to === null ? m[0] : s.replace(re, to).replace(/\s+/g, " ").trim();
  }
  return s || name.trim();
}

const MONTHS_SHORT = ["saus.", "vas.", "kovo", "bal.", "geg.", "birž.", "liep.", "rugpj.", "rugs.", "spal.", "lapkr.", "gruod."];

/** "gruod. 2 d." (Europe/Vilnius). */
export function shortDay(ms: number): string {
  const d = vilniusDate(ms);
  return `${MONTHS_SHORT[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))} d.`;
}

export const TITLE_MAX = 55;

/**
 * Watch title with a chosen service: "{specialty} ({service, lower-case first letter}) · {place}",
 * the service trimmed with "…" so the whole title stays within TITLE_MAX characters.
 */
export function serviceTitle(label: string, service: string, place: string): string {
  const svc = service.trim().charAt(0).toLocaleLowerCase("lt") + service.trim().slice(1);
  const tail = place ? ` · ${place}` : "";
  const room = TITLE_MAX - label.length - tail.length - 3;
  const cut = svc.length <= room ? svc : svc.slice(0, Math.max(room - 1, 1)).trimEnd() + "…";
  return `${label} (${cut})${tail}`;
}

/** The watch title for "✅ Stebiu!", "📋 Mano stebėjimai" and digests; `fallback` when the criteria carry no label. */
export function criteriaTitle(c: Partial<WatchCriteria> | null, fallback = ""): string {
  const label = typeof c?.label === "string" && c.label.trim() !== "" ? c.label.trim() : fallback;
  const place = typeof c?.organizationName === "string" ? shortOrganization(c.organizationName) : typeof c?.municipalityName === "string" ? c.municipalityName.trim() : "";
  if (c?.healthcareServiceIds?.length && typeof c.serviceLabel === "string" && c.serviceLabel.trim() !== "") return serviceTitle(label, c.serviceLabel, place);
  return [label, place].filter((s) => s !== "").join(" · ");
}

/** "{doctor or specialty} · {short organization}"; either part may be empty. */
export function watchTitle(label: string | null | undefined, organization: string | null | undefined): string {
  return [label?.trim() ?? "", organization ? shortOrganization(organization) : ""].filter((s) => s !== "").join(" · ");
}

function surname(doctor: string | null): string {
  if (!doctor) return "";
  const parts = doctor.split(" ");
  return parts[parts.length - 1]!;
}

export interface DigestOptions {
  /** The watch covers a whole municipality: the header names the place and every slot its institution. */
  anyInstitution?: { place: string | null };
  /** Ready header (the watch title), used instead of one built from the label. */
  header?: string;
  /** The watch has exactly one service: slots do not repeat its name. */
  oneService?: boolean;
}

/** One slot of a digest, ready to render: plain text (not escaped). */
export interface DigestModelSlot {
  /** "09:30" (Europe/Vilnius). */
  time: string;
  doctor: string | null;
  /** "{institution} · {service} · reikia siuntimo · mokamas"; parts that do not apply are left out, may be "". */
  detail: string;
  url: string;
  /** "Registruotis 09:30", with the date when the digest spans several days and the surname on a collision. */
  buttonLabel: string;
}

/** One day of a digest; days come in slot order. */
export interface DigestModelDay {
  /** "2027 m. sausio 22 d., penktadienis". */
  dayLabel: string;
  slots: DigestModelSlot[];
}

/** Channel-independent content of a digest: renderers only format it. */
export interface DigestModel {
  /** The watch title shown under the bell line; may be "". */
  header: string;
  days: DigestModelDay[];
}

/** The digest content for `slots` (sorted by time). */
export function digestModel(slots: DigestSlot[], label: string, options: DigestOptions = {}): DigestModel {
  const { anyInstitution } = options;
  const orgs = [...new Set(slots.map((s) => s.organization).filter((o): o is string => !!o).map(shortOrganization))];
  const header =
    options.header ??
    (anyInstitution ? [label.trim(), anyInstitution.place?.trim() ?? ""].filter((s) => s !== "").join(" · ") : watchTitle(label, orgs.join(", ")));

  // Several dates: every button names its date. The surname is added only when date + time still collide.
  const manyDays = new Set(slots.map((s) => vilniusDate(s.date))).size > 1;
  const when = (s: DigestSlot) => (manyDays ? `${shortDay(s.date)} ${vilniusTime(s.date)}` : vilniusTime(s.date));
  const whenCount = new Map<string, number>();
  for (const s of slots) whenCount.set(when(s), (whenCount.get(when(s)) ?? 0) + 1);

  const days: DigestModelDay[] = [];
  let currentDay = "";
  for (const s of slots) {
    const day = vilniusDate(s.date);
    if (day !== currentDay) {
      days.push({ dayLabel: lithuanianDay(s.date), slots: [] });
      currentDay = day;
    }
    const parts = [anyInstitution && s.organization ? shortOrganization(s.organization) : "", options.oneService ? "" : s.service];
    if (s.referralRequired) parts.push("reikia siuntimo");
    if (s.paid) parts.push("mokamas");
    const extra = (whenCount.get(when(s)) ?? 0) > 1 && s.doctor ? " " + surname(s.doctor) : "";
    days[days.length - 1]!.slots.push({
      time: vilniusTime(s.date),
      doctor: s.doctor,
      detail: parts.filter((p) => p !== "").join(" · "),
      url: s.url,
      buttonLabel: `Registruotis ${when(s)}${extra}`,
    });
  }
  return { header, days };
}

/** Telegram renderer: HTML text (parse_mode HTML) + one button per slot. */
export function telegramDigest(model: DigestModel): { text: string; buttons: InlineButton[] } {
  const lines: string[] = [];
  for (const [i, day] of model.days.entries()) {
    if (i > 0) lines.push("");
    lines.push(`🗓️ ${escapeHtml(day.dayLabel)}`);
    for (const [j, s] of day.slots.entries()) {
      if (j > 0) lines.push("");
      const time = `<b>${s.time}</b>`;
      lines.push(s.doctor ? `${time} – ${escapeHtml(s.doctor)}` : time);
      if (s.detail) lines.push(`<i>${escapeHtml(s.detail)}</i>`);
    }
  }
  const body = lines.join("\n");
  const text =
    ["🔔 Atsirado laisvų laikų", escapeHtml(model.header)].filter((s) => s !== "").join("\n") +
    "\n\n" +
    body +
    "\n\nRegistracija vyksta e.sveikata.lt (reikės prisijungti).";
  const buttons = model.days.flatMap((day) => day.slots.map((s) => ({ text: s.buttonLabel, url: s.url })));
  return { text, buttons };
}

/** Digest HTML text (Telegram parse_mode HTML) + one button per slot. `slots` must be sorted by time. */
export function digestMessage(slots: DigestSlot[], label: string, options: DigestOptions = {}): { text: string; buttons: InlineButton[] } {
  return telegramDigest(digestModel(slots, label, options));
}
