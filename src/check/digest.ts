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
  return name
    .trim()
    .toLocaleLowerCase("lt")
    .split(/(\s+|-)/)
    .map((part) => (part.length ? part.charAt(0).toLocaleUpperCase("lt") + part.slice(1) : part))
    .join("")
    .replace(/\s+/g, " ");
}

const LEGAL_FORM = /^(VšĮ|VŠĮ|UAB|AB|BĮ|VĮ)\s+/u;
const KNOWN_SHORT = [/Kauno klinikos/iu, /Santaros klinikos/iu];

/** Drops legal form and quotes; long university-hospital names collapse to their common short name. */
export function shortOrganization(name: string): string {
  const cleaned = name.replace(/[„“”"]/g, "").trim().replace(LEGAL_FORM, "").trim();
  for (const re of KNOWN_SHORT) {
    const m = cleaned.match(re);
    if (m) return m[0];
  }
  return cleaned;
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

  const timeCount = new Map<string, number>();
  for (const s of slots) timeCount.set(vilniusTime(s.date), (timeCount.get(vilniusTime(s.date)) ?? 0) + 1);
  const buttons = slots.map((s) => {
    const time = vilniusTime(s.date);
    const extra = (timeCount.get(time) ?? 0) > 1 && s.doctor ? " " + surname(s.doctor) : "";
    return { text: `Registruotis ${time}${extra}`, url: s.url };
  });
  return { text, buttons };
}
