const TIME_ZONE = "Europe/Vilnius";
const DAY_MS = 24 * 60 * 60 * 1000;

/** Every active query group is checked at least this often (the user-facing promise). */
export const CHECK_INTERVAL_MIN = 15;

const dateTimeFormat = new Intl.DateTimeFormat("sv-SE", {
  timeZone: TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

/** "YYYY-MM-DD HH:mm:ss" in Europe/Vilnius. */
function vilniusParts(ms: number): string {
  return dateTimeFormat.format(ms);
}

/** Calendar date (YYYY-MM-DD) of an instant in Europe/Vilnius. */
export function vilniusDate(ms: number): string {
  return vilniusParts(ms).slice(0, 10);
}

/** Wall-clock time (HH:mm) of an instant in Europe/Vilnius. */
export function vilniusTime(ms: number): string {
  return vilniusParts(ms).slice(11, 16);
}

/** Offset of Europe/Vilnius from UTC at the given instant, in ms. */
function offsetAt(ms: number): number {
  const p = vilniusParts(ms);
  const asUtc = Date.UTC(+p.slice(0, 4), +p.slice(5, 7) - 1, +p.slice(8, 10), +p.slice(11, 13), +p.slice(14, 16), +p.slice(17, 19));
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** The instant of 00:00 Europe/Vilnius on the given YYYY-MM-DD date. */
export function vilniusMidnight(date: string): number {
  const naive = Date.parse(date + "T00:00:00Z");
  if (!Number.isFinite(naive)) throw new RangeError("invalid date: " + date);
  let ms = naive - offsetAt(naive);
  ms = naive - offsetAt(ms); // re-evaluate in case DST changes between the two guesses
  return ms;
}

/** Last millisecond of the given YYYY-MM-DD date in Europe/Vilnius (inclusive bound). */
export function vilniusEndOfDay(date: string): number {
  const next = new Date(Date.parse(date + "T00:00:00Z") + DAY_MS).toISOString().slice(0, 10);
  return vilniusMidnight(next) - 1;
}

/** YYYY-MM-DD plus whole months; the day is clamped to the target month (01-31 + 1 month → 02-28). */
export function addMonths(date: string, months: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, lastDay));
  return target.toISOString().slice(0, 10);
}

export function isIsoDate(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value + "T00:00:00Z"));
}

export { DAY_MS };
