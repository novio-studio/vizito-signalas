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

/** "{doctor or specialty} · {short organization}"; either part may be empty. */
export function watchTitle(label: string | null | undefined, organization: string | null | undefined): string {
  return [label?.trim() ?? "", organization ? shortOrganization(organization) : ""].filter((s) => s !== "").join(" · ");
}

function surname(doctor: string | null): string {
  if (!doctor) return "";
  const parts = doctor.split(" ");
  return parts[parts.length - 1]!;
}

/**
 * Digest HTML text (Telegram parse_mode HTML) + one button per slot. `slots` must be sorted by time.
 * `anyInstitution`: the watch covers a whole municipality, so the header names the place and every slot its institution.
 */
export function digestMessage(
  slots: DigestSlot[],
  label: string,
  anyInstitution?: { place: string | null },
): { text: string; buttons: InlineButton[] } {
  const orgs = [...new Set(slots.map((s) => s.organization).filter((o): o is string => !!o).map(shortOrganization))];
  const header = anyInstitution
    ? [label.trim(), anyInstitution.place?.trim() ?? ""].filter((s) => s !== "").join(" · ")
    : watchTitle(label, orgs.join(", "));

  const lines: string[] = [];
  let currentDay = "";
  for (const s of slots) {
    const day = vilniusDate(s.date);
    if (day !== currentDay) {
      if (currentDay) lines.push("");
      lines.push(`🗓️ ${escapeHtml(lithuanianDay(s.date))}`);
      currentDay = day;
    } else {
      lines.push("");
    }
    const time = `<b>${vilniusTime(s.date)}</b>`;
    lines.push(s.doctor ? `${time} – ${escapeHtml(s.doctor)}` : time);
    const tags = (s.referralRequired ? " · reikia siuntimo" : "") + (s.paid ? " · mokamas" : "");
    const where = anyInstitution && s.organization ? `${shortOrganization(s.organization)} · ` : "";
    lines.push(`<i>${escapeHtml(where + s.service)}${tags}</i>`);
  }
  const body = lines.join("\n");

  const text = ["🔔 Atsirado laisvų laikų", escapeHtml(header)].filter((s) => s !== "").join("\n") + "\n\n" + body + "\n\nRegistracija vyksta e.sveikata.lt (reikės prisijungti).";

  // Several dates: every button names its date. The surname is added only when date + time still collide.
  const manyDays = new Set(slots.map((s) => vilniusDate(s.date))).size > 1;
  const when = (s: DigestSlot) => (manyDays ? `${shortDay(s.date)} ${vilniusTime(s.date)}` : vilniusTime(s.date));
  const whenCount = new Map<string, number>();
  for (const s of slots) whenCount.set(when(s), (whenCount.get(when(s)) ?? 0) + 1);
  const buttons = slots.map((s) => {
    const extra = (whenCount.get(when(s)) ?? 0) > 1 && s.doctor ? " " + surname(s.doctor) : "";
    return { text: `Registruotis ${when(s)}${extra}`, url: s.url };
  });
  return { text, buttons };
}
