import type { SubrequestBudget } from "../budget";
import type { AppointmentSlot, CalendarQuery, IprClient, SummaryGroup } from "../ipr/client";
import { isChildrenService, summaryQuery, wantsService, type WatchCriteria } from "./criteria";
import { DAY_MS, vilniusDate, vilniusEndOfDay, vilniusMidnight } from "./time";

/**
 * Full-window coverage of one query group (all watches sharing a query_key).
 *
 * The group's window runs from the earliest start of its watches (never before now) to the latest end. Each
 * check makes one summary call over that window. A summary entry (institution × service × visit method ×
 * payment × referral × doctor) whose earliest time and slot count match what the cache expects is done. A
 * changed entry gets one calendar call for the whole window; the new days and the day of a new earliest time are
 * fetched, and a change the calendar does not explain is located by halving the cached days with range summaries.
 *
 * Baseline rule: slots seen the first time a day is fetched are not new (n = 0), unless the day was published
 * after the previous calendar call, or they are earlier than the entry's previous earliest time. A slot missing
 * from a day's previous fetch is new (n = the time it was seen).
 */

/** Days ahead a watch without an until date looks. */
export const OPEN_END_DAYS = 365;
/** IPR requests (summary, calendar, ranges, days) one regular group check may make. */
export const MAX_GROUP_REQUESTS = 16;
/** A new watch's first look: entries opened and days fetched per entry. */
export const MAX_CALENDAR_GROUPS = 6;
export const DAYS_WITH_SLOTS = 2;
/** Leftover-budget refreshes per group per run, and the age a cached day must reach before it is refreshed. */
export const ROTATION_PER_GROUP = 4;
export const ROTATION_MIN_AGE_MS = 60 * 60 * 1000;
/** Slots per digest; the first look stops once this many are known to be earlier than anything else. */
export const FIRST_LOOK_SLOTS = 5;

export interface CoverageWatch {
  id: number;
  criteria: WatchCriteria;
  /** First and last instant (inclusive) of the watch's window; start is never before now. */
  start: number;
  end: number;
  frontier: number | null;
  mode: "earlier" | "any";
  /** Never checked (or extended): its first digest needs freshly fetched slots. */
  firstLook: boolean;
}

type Coded = { type?: string | null; name?: string | null } | null;

export interface CachedSlot {
  id: string;
  /** Slot time, epoch ms. */
  t: number;
  /** Doctor id (or the query's practitioner) and name. */
  p: string | null;
  d: string | null;
  f?: Coded;
  r?: Coded;
  /** When the slot was first seen as newly appeared; 0 = already there when its day was first fetched. */
  n: number;
}

export interface DateRow {
  slots: CachedSlot[];
  fetchedAt: number;
}

/** [day, newBefore]: see migrations/0011_coverage.sql. */
export type DateMark = [number, number];

export interface EntryState {
  key: string;
  group: SummaryGroup;
  earliest: number;
  count: number;
  dates: DateMark[] | null;
  datesAt: number;
  left: number;
  right: number;
  uncached: number | null;
}

export function entryKey(g: SummaryGroup): string {
  return [g.organizationId, g.healthcareServiceId, g.appointmentMethodId, g.fundType?.type ?? "", g.referralNeed?.type ?? "", g.practitionerId ?? ""].join(":");
}

/** Vilnius midnight of the day an instant falls on. */
export function dayOf(ms: number): number {
  return vilniusMidnight(vilniusDate(ms));
}

function dayEnd(day: number): number {
  return vilniusEndOfDay(vilniusDate(day));
}

/** The watch's window: [start, end], epoch ms. */
export function watchWindow(startDate: string | null, untilDate: string | null, now: number): { start: number; end: number } {
  const start = startDate ? Math.max(now, vilniusMidnight(startDate)) : now;
  const openEnd = new Date(Date.parse(vilniusDate(now) + "T00:00:00Z") + OPEN_END_DAYS * DAY_MS).toISOString().slice(0, 10);
  return { start, end: vilniusEndOfDay(untilDate ?? openEnd) };
}

export function groupWindow(watches: CoverageWatch[]): { left: number; right: number } {
  return { left: Math.min(...watches.map((w) => w.start)), right: Math.max(...watches.map((w) => w.end)) };
}

/** Whether the watch takes slots of this summary entry at all. */
export function wantsEntry(w: Pick<CoverageWatch, "criteria">, g: SummaryGroup): boolean {
  if (w.criteria.organizationId != null && Number(g.organizationId) !== w.criteria.organizationId) return false;
  if (isChildrenService(g.healthcareServiceName) && w.criteria.includeChildren !== true) return false;
  return wantsService(w.criteria, g.healthcareServiceId);
}

/** The part of its window where a watch can still be notified: an 'earlier' watch only before its frontier. */
function interest(w: CoverageWatch): [number, number] | null {
  const to = w.mode === "earlier" && w.frontier !== null ? Math.min(w.end, w.frontier - 1) : w.end;
  return to >= w.start ? [w.start, to] : null;
}

/** The range of an entry worth keeping in cache: the hull of the interests of the watches that take it, or null. */
function entryHull(watches: CoverageWatch[], g: SummaryGroup, earliest: number): [number, number] | null {
  let hull: [number, number] | null = null;
  for (const w of watches) {
    const range = interest(w);
    if (!range || !wantsEntry(w, g) || earliest > range[1]) continue;
    hull = hull ? [Math.min(hull[0], range[0]), Math.max(hull[1], range[1])] : range;
  }
  return hull;
}

const inHull = (day: number, hull: [number, number]) => dayEnd(day) >= hull[0] && day <= hull[1];

/** Cached slots of a row inside [left, right]. */
function expectedOf(row: DateRow | undefined, left: number, right: number): number {
  return row ? row.slots.reduce((n, s) => n + (s.t >= left && s.t <= right ? 1 : 0), 0) : 0;
}

function toId(value: unknown): string | null {
  return (typeof value === "number" && Number.isFinite(value)) || (typeof value === "string" && value !== "") ? String(value) : null;
}

/** The AppointmentSlot shape the digest code reads, rebuilt from a cached slot. */
export function toAppointment(s: CachedSlot): AppointmentSlot {
  return {
    id: s.id,
    date: s.t,
    specialist: s.p !== null || s.d !== null ? { id: s.p ?? "", fullName: s.d ?? "" } : null,
    ...(s.f && { fundType: s.f }),
    ...(s.r && { referralNeed: s.r }),
  };
}

const PAYMENT_TYPES: Record<string, number> = { N: 1, M: 2 };
const REFERRAL_TYPES: Record<string, number> = { T: 1, N: 2 };

function calendarQuery(criteria: WatchCriteria, g: SummaryGroup, left: number, right: number): CalendarQuery {
  const query: CalendarQuery = {
    organizationId: Number(g.organizationId),
    healthCareServiceId: g.healthcareServiceId,
    appointmentMethodId: g.appointmentMethodId,
    paymentType: PAYMENT_TYPES[g.fundType?.type ?? ""] ?? 0,
    referralNeedType: REFERRAL_TYPES[g.referralNeed?.type ?? ""] ?? 0,
    leftBound: left,
    rightBound: right,
  };
  const practitioner = practitionerOf(criteria, g);
  if (practitioner !== null) query.practitionerId = Number(practitioner);
  return query;
}

function practitionerOf(criteria: WatchCriteria, g: SummaryGroup): string | null {
  return criteria.specialistId != null ? String(criteria.specialistId) : toId(g.practitionerId);
}

/** The check that is changing a group's rows, as the slot history diff needs it. */
export interface Observation {
  now: number;
  /** The group's window (epoch ms, inclusive). */
  left: number;
  right: number;
  /** From the query's criteria; 0 = none (doctor search). */
  professionCode: number;
}

/** [organization_id, practitioner_id, service_id, slot_at]: a slot_history key without the profession. */
type HistoryKey = [number, string, string, number];

/**
 * Everything cached for one query group, loaded from and saved to D1 in one go.
 *
 * Saving also records slot availability history (migrations/0013_slot_history.sql) by diffing each changed day
 * row against the row as loaded or last saved:
 * - a slot id in the new row only appeared, if the day had a row before or the baseline rule marks it new
 *   (n > 0); otherwise it is a baseline slot (already there when its day was first fetched);
 * - a slot id in the old row only is gone, if its time is still ahead and inside the window; the same for every
 *   slot of a day the calendar no longer lists and of an entry the summary no longer has;
 * - a row dropped for any other reason (nobody can use the entry, outside the watches' interest, the window
 *   moved), a slot whose time passed, and the whole cache being dropped by the run are not "gone".
 */
export class GroupCache {
  readonly entries = new Map<string, EntryState>();
  readonly rows = new Map<string, Map<number, DateRow>>();
  private readonly dirtyEntries = new Set<string>();
  private readonly deletedEntries = new Set<string>();
  private readonly dirtyRows = new Map<string, Set<number>>();
  /** Slots of each day as loaded or last saved: the old side of the history diff. */
  private readonly savedRows = new Map<string, Map<number, CachedSlot[]>>();
  /** Days removed because the calendar no longer lists them: their open slots are gone. */
  private readonly emptiedRows = new Map<string, Set<number>>();
  private observation: Observation | null = null;

  constructor(readonly queryKey: string) {}

  /** Called by every search before it changes rows; without it, save() records no history. */
  observe(observation: Observation): void {
    this.observation = observation;
  }

  static async load(db: D1Database, queryKey: string): Promise<GroupCache> {
    const cache = new GroupCache(queryKey);
    const [entries, rows] = await Promise.all([
      db
        .prepare(`SELECT entry_key, entry_json, earliest_time, slot_count, dates_json, dates_at, window_left, window_right, uncached FROM search_entries WHERE query_key = ?1`)
        .bind(queryKey)
        .all<{
          entry_key: string;
          entry_json: string;
          earliest_time: number;
          slot_count: number;
          dates_json: string | null;
          dates_at: number | null;
          window_left: number | null;
          window_right: number | null;
          uncached: number | null;
        }>(),
      db.prepare(`SELECT entry_key, day, slots_json, fetched_at FROM search_dates WHERE query_key = ?1`).bind(queryKey).all<{ entry_key: string; day: number; slots_json: string; fetched_at: number }>(),
    ]);
    for (const r of entries.results) {
      try {
        cache.entries.set(r.entry_key, {
          key: r.entry_key,
          group: JSON.parse(r.entry_json) as SummaryGroup,
          earliest: r.earliest_time,
          count: r.slot_count,
          dates: r.dates_json ? (JSON.parse(r.dates_json) as DateMark[]) : null,
          datesAt: r.dates_at ?? 0,
          left: r.window_left ?? 0,
          right: r.window_right ?? 0,
          uncached: r.uncached,
        });
      } catch {
        // A broken row is rebuilt on the next change.
      }
    }
    for (const r of rows.results) {
      try {
        const slots = JSON.parse(r.slots_json) as CachedSlot[];
        cache.rowsOf(r.entry_key).set(r.day, { slots, fetchedAt: r.fetched_at });
        cache.savedOf(r.entry_key).set(r.day, slots);
      } catch {
        // ignore: the day is fetched again when needed
      }
    }
    return cache;
  }

  rowsOf(key: string): Map<number, DateRow> {
    let rows = this.rows.get(key);
    if (!rows) this.rows.set(key, (rows = new Map()));
    return rows;
  }

  private savedOf(key: string): Map<number, CachedSlot[]> {
    let rows = this.savedRows.get(key);
    if (!rows) this.savedRows.set(key, (rows = new Map()));
    return rows;
  }

  setEntry(entry: EntryState): void {
    this.entries.set(entry.key, entry);
    this.dirtyEntries.add(entry.key);
    this.deletedEntries.delete(entry.key);
  }

  /** The summary no longer has this entry: its open slots inside the window are gone. */
  deleteEntry(key: string): void {
    this.entries.delete(key);
    this.rows.delete(key);
    this.dirtyRows.delete(key);
    this.emptiedRows.delete(key);
    this.dirtyEntries.delete(key);
    this.deletedEntries.add(key);
  }

  /** `emptied`: the row is removed because the calendar no longer lists its day (its open slots are gone). */
  setRow(key: string, day: number, row: DateRow | null, emptied = false): void {
    if (row) this.rowsOf(key).set(day, row);
    else this.rowsOf(key).delete(day);
    let days = this.dirtyRows.get(key);
    if (!days) this.dirtyRows.set(key, (days = new Set()));
    days.add(day);
    let emptiedDays = this.emptiedRows.get(key);
    if (!row && emptied) {
      if (!emptiedDays) this.emptiedRows.set(key, (emptiedDays = new Set()));
      emptiedDays.add(day);
    } else emptiedDays?.delete(day);
  }

  /** slot_history statements for what changed since the rows were loaded or last saved. */
  private historyStatements(db: D1Database): D1PreparedStatement[] {
    const o = this.observation;
    if (!o) return [];
    /** [...HistoryKey, first_seen_at, baseline] */
    let seen: [...HistoryKey, number, number][] = [];
    let gone: HistoryKey[] = [];
    const keyOf = (entry: string, s: CachedSlot): HistoryKey | null => {
      const [org, service] = entry.split(":");
      const organizationId = Number(org);
      return Number.isFinite(organizationId) && service ? [organizationId, s.p ?? "", service, s.t] : null;
    };
    const open = (s: CachedSlot) => s.t > o.now && s.t >= o.left && s.t <= o.right;
    const addGone = (entry: string, slots: CachedSlot[]) => {
      for (const s of slots) {
        const k = open(s) ? keyOf(entry, s) : null;
        if (k) gone.push(k);
      }
    };

    for (const entry of this.deletedEntries) for (const slots of this.savedRows.get(entry)?.values() ?? []) addGone(entry, slots);
    for (const [entry, days] of this.dirtyRows) {
      for (const day of days) {
        const old = this.savedRows.get(entry)?.get(day);
        const row = this.rows.get(entry)?.get(day);
        if (!row) {
          if (old && this.emptiedRows.get(entry)?.has(day)) addGone(entry, old);
          continue;
        }
        const before = new Set(old?.map((s) => s.id));
        const after = new Set(row.slots.map((s) => s.id));
        for (const s of row.slots) {
          const k = before.has(s.id) ? null : keyOf(entry, s);
          if (!k) continue;
          const appeared = old !== undefined || s.n > 0;
          seen.push([...k, appeared && s.n > 0 ? s.n : row.fetchedAt, appeared ? 0 : 1]);
        }
        if (old) addGone(entry, old.filter((s) => !after.has(s.id)));
      }
    }

    // The same slot time gone under one id and seen under another in one save is still free: neither.
    const slotKey = (k: HistoryKey) => k.join("|");
    const seenKeys = new Set(seen.map((s) => slotKey(s.slice(0, 4) as HistoryKey)));
    const goneKeys = new Set(gone.map(slotKey));
    const both = new Set([...goneKeys].filter((k) => seenKeys.has(k)));
    if (both.size) {
      seen = seen.filter((s) => !both.has(slotKey(s.slice(0, 4) as HistoryKey)));
      gone = gone.filter((k) => !both.has(slotKey(k)));
    }

    // One statement each, whatever the number of slots: the slots travel as one JSON parameter. Gone first, so a
    // slot booked earlier and free again now gets a new row (the insert is ignored only while an open row exists).
    const statements: D1PreparedStatement[] = [];
    if (gone.length) {
      statements.push(
        db
          .prepare(
            `UPDATE slot_history SET gone_at = ?1
             WHERE gone_at IS NULL AND (organization_id, profession_code, practitioner_id, service_id, slot_at) IN (
               SELECT json_extract(value, '$[0]'), ?2, json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]')
               FROM json_each(?3))`,
          )
          .bind(o.now, o.professionCode, JSON.stringify(gone)),
      );
    }
    if (seen.length) {
      statements.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO slot_history (organization_id, profession_code, practitioner_id, service_id, slot_at, first_seen_at, baseline)
             SELECT json_extract(value, '$[0]'), ?1, json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]'),
               json_extract(value, '$[4]'), json_extract(value, '$[5]')
             FROM json_each(?2)`,
          )
          .bind(o.professionCode, JSON.stringify(seen)),
      );
    }
    return statements;
  }

  /** Adds `n` slots to an entry's uncached pool (negative: a day moved from the pool into the cache). */
  adjustPool(key: string, n: number): void {
    const entry = this.entries.get(key);
    if (!entry || entry.uncached === null || n === 0) return;
    this.setEntry({ ...entry, uncached: Math.max(0, entry.uncached + n) });
  }

  async save(db: D1Database): Promise<void> {
    const q = this.queryKey;
    const statements: D1PreparedStatement[] = [];
    for (const key of this.deletedEntries) {
      statements.push(db.prepare(`DELETE FROM search_entries WHERE query_key = ?1 AND entry_key = ?2`).bind(q, key));
      statements.push(db.prepare(`DELETE FROM search_dates WHERE query_key = ?1 AND entry_key = ?2`).bind(q, key));
    }
    for (const key of this.dirtyEntries) {
      const e = this.entries.get(key);
      if (!e) continue;
      statements.push(
        db
          .prepare(
            `INSERT INTO search_entries (query_key, entry_key, entry_json, earliest_time, slot_count, dates_json, dates_at, window_left, window_right, uncached)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT(query_key, entry_key) DO UPDATE SET entry_json = excluded.entry_json, earliest_time = excluded.earliest_time,
               slot_count = excluded.slot_count, dates_json = excluded.dates_json, dates_at = excluded.dates_at,
               window_left = excluded.window_left, window_right = excluded.window_right, uncached = excluded.uncached`,
          )
          .bind(q, key, JSON.stringify(e.group), e.earliest, e.count, e.dates ? JSON.stringify(e.dates) : null, e.datesAt, e.left, e.right, e.uncached),
      );
    }
    for (const [key, days] of this.dirtyRows) {
      for (const day of days) {
        const row = this.rows.get(key)?.get(day);
        statements.push(
          row
            ? db
                .prepare(
                  `INSERT INTO search_dates (query_key, entry_key, day, slots_json, slot_count, fetched_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                   ON CONFLICT(query_key, entry_key, day) DO UPDATE SET slots_json = excluded.slots_json, slot_count = excluded.slot_count, fetched_at = excluded.fetched_at`,
                )
                .bind(q, key, day, JSON.stringify(row.slots), row.slots.length, row.fetchedAt)
            : db.prepare(`DELETE FROM search_dates WHERE query_key = ?1 AND entry_key = ?2 AND day = ?3`).bind(q, key, day),
        );
      }
    }
    statements.push(...this.historyStatements(db));
    for (const key of this.deletedEntries) this.savedRows.delete(key);
    for (const [key, days] of this.dirtyRows) {
      for (const day of days) {
        const row = this.rows.get(key)?.get(day);
        if (row) this.savedOf(key).set(day, row.slots);
        else this.savedRows.get(key)?.delete(day);
      }
    }
    this.dirtyEntries.clear();
    this.deletedEntries.clear();
    this.dirtyRows.clear();
    this.emptiedRows.clear();
    if (statements.length) await db.batch(statements);
  }
}

export interface SearchContext {
  client: IprClient;
  budget: SubrequestBudget;
  /** Requests the search must leave in the budget (admin alerts, one digest per watch). */
  reserve: number;
  now: number;
  /** IPR requests this search may make. */
  cap?: number;
  /** Window of the group's previous successful summary, if any: entries new within it are newly published. */
  previous?: { left: number; right: number } | null;
}

export interface GroupSearchResult {
  /** Earliest time over the entries some watch takes; null when none. */
  earliest: number | null;
  /** Watches whose first look ran out of budget: they are looked at again next time. */
  incompleteFirstLook: Set<number>;
  requests: number;
}

interface Current {
  group: SummaryGroup;
  earliest: number;
  count: number;
}

class Search {
  used = 0;
  private readonly cap: number;
  /** Entries whose cache matched (or was fully reconciled with) this run's summary. */
  private readonly confirmed = new Set<string>();
  /** "key|day" fetched in this run. */
  private readonly fetchedNow = new Set<string>();
  private readonly criteria: WatchCriteria;
  private left = 0;
  private right = 0;

  constructor(
    private readonly ctx: SearchContext,
    private readonly cache: GroupCache,
    private readonly watches: CoverageWatch[],
  ) {
    this.cap = ctx.cap ?? MAX_GROUP_REQUESTS;
    this.criteria = watches[0]!.criteria;
  }

  private observe(): void {
    this.cache.observe({ now: this.ctx.now, left: this.left, right: this.right, professionCode: this.criteria.professionCode ?? 0 });
  }

  /** Requests affordable now, up to `want`. */
  affordable(want: number): number {
    return Math.max(0, Math.min(want, this.cap - this.used, this.ctx.budget.remaining - this.ctx.reserve));
  }

  private can(): boolean {
    return this.affordable(1) === 1;
  }

  async run(): Promise<GroupSearchResult> {
    const { left, right } = groupWindow(this.watches);
    this.left = left;
    this.right = right;
    this.observe();
    this.used++;
    const { body } = await this.ctx.client.searchSummary({ ...summaryQuery(this.criteria), leftBound: left, rightBound: right });

    const current = new Map<string, Current>();
    for (const g of body) {
      const key = entryKey(g);
      const c = current.get(key);
      if (c) {
        c.earliest = Math.min(c.earliest, g.earliestTime);
        c.count += g.periodTimesCount;
      } else current.set(key, { group: g, earliest: g.earliestTime, count: g.periodTimesCount });
    }
    for (const key of [...this.cache.entries.keys()]) if (!current.has(key)) this.cache.deleteEntry(key);

    const relevant: { key: string; cur: Current; hull: [number, number] }[] = [];
    let earliest: number | null = null;
    for (const [key, cur] of current) {
      if (this.watches.some((w) => wantsEntry(w, cur.group))) earliest = earliest === null ? cur.earliest : Math.min(earliest, cur.earliest);
      const hull = entryHull(this.watches, cur.group, cur.earliest);
      if (hull) {
        relevant.push({ key, cur, hull });
        continue;
      }
      this.forget(key, cur);
    }
    relevant.sort((a, b) => a.cur.earliest - b.cur.earliest);

    const looks = new Map(this.watches.filter((w) => w.firstLook && w.mode === "earlier").map((w) => [w.id, { opened: 0, times: [] as number[], incomplete: false }]));
    /** A first-look watch that already holds enough slots earlier than anything in an entry starting at `earliest`. */
    const satisfied = (w: CoverageWatch, earliest: number) => {
      const times = looks.get(w.id)?.times.sort((a, b) => a - b);
      return !!times && times.length >= FIRST_LOOK_SLOTS && times[FIRST_LOOK_SLOTS - 1]! <= earliest;
    };
    for (const { key, cur, hull } of relevant) {
      // Only first-look watches take this entry and none can use it: its first digest will set a frontier before it.
      const takers = this.watches.filter((w) => wantsEntry(w, cur.group) && (interest(w)?.[1] ?? -Infinity) >= cur.earliest);
      if (takers.every((w) => satisfied(w, cur.earliest))) {
        this.forget(key, cur);
        continue;
      }
      await this.reconcile(key, cur, hull);
      if (looks.size) await this.firstLook(key, cur, looks);
    }
    const incomplete = new Set([...looks].filter(([, s]) => s.incomplete).map(([id]) => id));
    return { earliest, incompleteFirstLook: incomplete, requests: this.used };
  }

  /**
   * Nobody can be notified from this entry now: keep its totals only. Its days are fetched again (as a new
   * baseline) if it ever matters, so nothing old is reported as new.
   */
  private forget(key: string, cur: Current): void {
    const prev = this.cache.entries.get(key);
    const rows = this.cache.rows.get(key);
    if (prev && prev.dates === null && prev.earliest === cur.earliest && prev.count === cur.count && !rows?.size) return;
    for (const day of [...(rows?.keys() ?? [])]) this.cache.setRow(key, day, null);
    this.cache.setEntry({ key, group: cur.group, earliest: cur.earliest, count: cur.count, dates: null, datesAt: 0, left: this.left, right: this.right, uncached: null });
  }

  /** What the cached rows + uncached pool say the summary should show now; NaN when unknown. */
  private expectedEarliest(prev: EntryState, rows: Map<number, DateRow>): number {
    if (prev.earliest >= this.left) return prev.earliest;
    for (const [day] of prev.dates ?? []) {
      if (dayEnd(day) < this.left) continue;
      const row = rows.get(day);
      if (!row) return NaN;
      const next = row.slots.filter((s) => s.t >= this.left && s.t <= this.right).reduce((m, s) => Math.min(m, s.t), Infinity);
      if (next !== Infinity) return next;
    }
    return NaN;
  }

  private sumRows(rows: Map<number, DateRow>): number {
    let n = 0;
    for (const row of rows.values()) n += expectedOf(row, this.left, this.right);
    return n;
  }

  private async reconcile(key: string, cur: Current, hull: [number, number]): Promise<void> {
    const { left, right } = this;
    const prev = this.cache.entries.get(key);
    const rows = this.cache.rowsOf(key);
    const sameWindow = !!prev && prev.dates !== null && prev.right === right && prev.left <= left;

    if (sameWindow && prev.uncached !== null && cur.count === this.sumRows(rows) + prev.uncached && cur.earliest === this.expectedEarliest(prev, rows)) {
      this.confirmed.add(key);
      const marks = new Map(prev.dates!);
      // Days published earlier that an earlier run could not afford yet.
      const pending = [...marks].filter(([day, nb]) => nb > 0 && !rows.has(day) && inHull(day, hull)).map(([day]) => day);
      const taken = await this.fetchDays(key, cur.group, pending.slice(0, this.affordable(pending.length)), marks);
      const dropped = this.dropOutsideHull(key, hull, marks);
      const entry = { ...prev, group: cur.group, earliest: cur.earliest, count: cur.count, dates: [...marks] as DateMark[] };
      entry.uncached = Math.max(0, prev.uncached! - taken + dropped);
      const changed = taken || dropped || prev.earliest !== cur.earliest || prev.count !== cur.count || pending.length;
      if (changed) this.cache.setEntry(entry);
      return;
    }

    // Changed, new, or its window moved: one calendar call for the whole window.
    if (!this.can()) {
      if (!prev) this.cache.setEntry({ key, group: cur.group, earliest: cur.earliest, count: cur.count, dates: null, datesAt: 0, left, right, uncached: null });
      else if (prev.uncached !== null) this.cache.setEntry({ ...prev, uncached: null });
      return;
    }
    this.used++;
    const { body } = await this.ctx.client.calendarDates(calendarQuery(this.criteria, cur.group, left, right));
    const firstDay = dayOf(left);
    const days = [...new Set(body.map((d) => dayOf(d.appointmentDate)))].filter((d) => d >= firstDay && d <= right).sort((a, b) => a - b);

    const prevMarks = new Map(prev?.dates ?? []);
    // The window a "not there before" can be judged in: this entry's last calendar, or for an entry that is new
    // in an already checked group, the group's previous summary (the entry had no slots in it then).
    const before = prev ? (prev.dates !== null ? { left: prev.left, right: prev.right } : null) : (this.ctx.previous ?? null);
    const marks = new Map<number, number>(
      days.map((day) => {
        if (prevMarks.has(day)) return [day, prevMarks.get(day)!];
        const published = before !== null && day >= dayOf(before.left) && day <= before.right;
        return [day, published ? day + DAY_MS : 0];
      }),
    );
    // A new earliest time on a day never fetched: its slots before the old earliest time cannot have been there.
    if (prev && prev.dates !== null && prev.left <= left && cur.earliest < prev.earliest) {
      const day = dayOf(cur.earliest);
      if (marks.has(day) && !rows.has(day)) marks.set(day, Math.max(marks.get(day)!, prev.earliest));
    }
    // Days the calendar no longer lists: inside the window they have no free slots left (emptied); slots of a
    // day that left the window are kept out of the history by its window check.
    for (const day of [...rows.keys()]) if (!marks.has(day)) this.cache.setRow(key, day, null, true);

    // New days and the day of a new earlier earliest time.
    const wanted = [...marks].filter(([day, nb]) => nb > 0 && !rows.has(day) && inHull(day, hull)).map(([day]) => day);
    if (prev) {
      const expected = this.expectedEarliest(prev, rows);
      const earliestDay = dayOf(cur.earliest);
      if (cur.earliest < (Number.isNaN(expected) ? prev.earliest : expected) && inHull(earliestDay, hull) && !wanted.includes(earliestDay)) wanted.push(earliestDay);
    }
    wanted.sort((a, b) => a - b);
    const affordable = wanted.slice(0, this.affordable(wanted.length));
    // Days that were in the previous calendar but had no row: their slots were in the uncached pool.
    const taken = await this.fetchDays(key, cur.group, affordable, marks, (day) => prevMarks.has(day));
    let complete = affordable.length === wanted.length;

    const pool = sameWindow && prev.uncached !== null ? prev.uncached - taken : null;
    if (complete && (pool === null || cur.count !== this.sumRows(rows) + pool)) complete = await this.halve(key, cur, [...marks.keys()], hull, marks);

    this.dropOutsideHull(key, hull, marks);
    const done = complete;
    if (done) this.confirmed.add(key);
    this.cache.setEntry({
      key,
      group: cur.group,
      earliest: cur.earliest,
      count: cur.count,
      dates: [...marks],
      datesAt: this.ctx.now,
      left,
      right,
      uncached: done ? Math.max(0, cur.count - this.sumRows(rows)) : null,
    });
  }

  /** Finds cached days whose count changed, run by run of consecutive cached days, and fetches them. */
  private async halve(key: string, cur: Current, days: number[], hull: [number, number], marks: Map<number, number>): Promise<boolean> {
    const rows = this.cache.rowsOf(key);
    const runs: number[][] = [];
    let run: number[] = [];
    for (const day of days) {
      if (rows.has(day) && inHull(day, hull)) run.push(day);
      else if (run.length) {
        runs.push(run);
        run = [];
      }
    }
    if (run.length) runs.push(run);
    const all = days.length > 0 && days.every((d) => rows.has(d));
    for (const r of runs) {
      let count: number;
      if (all && r.length === days.length) count = cur.count;
      else {
        if (!this.can()) return false;
        count = await this.rangeCount(key, cur.group, r[0]!, r[r.length - 1]!);
      }
      if (!(await this.locate(key, cur.group, r, count, marks))) return false;
    }
    return true;
  }

  private async locate(key: string, group: SummaryGroup, days: number[], count: number, marks: Map<number, number>): Promise<boolean> {
    const rows = this.cache.rowsOf(key);
    const expected = days.reduce((n, d) => n + expectedOf(rows.get(d), this.left, this.right), 0);
    if (count === expected) return true;
    if (days.length === 1) {
      if (!this.can()) return false;
      await this.fetchDays(key, group, days, marks);
      return true;
    }
    if (!this.can()) return false;
    const mid = Math.ceil(days.length / 2);
    const leftCount = await this.rangeCount(key, group, days[0]!, days[mid - 1]!);
    return (await this.locate(key, group, days.slice(0, mid), leftCount, marks)) && (await this.locate(key, group, days.slice(mid), count - leftCount, marks));
  }

  /** The entry's slot count from the first to the last given day (one summary call filtered by service and range). */
  private async rangeCount(key: string, group: SummaryGroup, first: number, last: number): Promise<number> {
    this.used++;
    const { body } = await this.ctx.client.searchSummary({
      ...summaryQuery(this.criteria),
      healthcareServiceId: group.healthcareServiceId,
      leftBound: Math.max(this.left, first),
      rightBound: Math.min(this.right, dayEnd(last)),
    });
    return body.filter((g) => entryKey(g) === key).reduce((n, g) => n + g.periodTimesCount, 0);
  }

  /**
   * Fetches days side by side and stores them, applying the baseline rule. Returns how many slots moved out
   * of the uncached pool: those of fetched days that had no row and for which `fromPool` says so.
   */
  async fetchDays(key: string, group: SummaryGroup, days: number[], marks: Map<number, number>, fromPool: (day: number) => boolean = () => true): Promise<number> {
    if (!days.length) return 0;
    this.used += days.length;
    const query = calendarQuery(this.criteria, group, this.left, this.right);
    const practitioner = practitionerOf(this.criteria, group);
    const results = await Promise.all(days.map((day) => this.ctx.client.daySlots({ ...query, date: day })));
    const rows = this.cache.rowsOf(key);
    let taken = 0;
    days.forEach((day, i) => {
      const prev = rows.get(day);
      const seen = prev ? new Map(prev.slots.map((s) => [s.id, s.n])) : null;
      const newBefore = marks.get(day) ?? 0;
      const slots: CachedSlot[] = [];
      for (const s of results[i]!.body) {
        if (s.date < this.left || s.date > this.right) continue;
        const id = String(s.id);
        const n = seen ? (seen.get(id) ?? this.ctx.now) : s.date < newBefore ? this.ctx.now : 0;
        const slot: CachedSlot = { id, t: s.date, p: toId(s.specialist?.id) ?? practitioner, d: typeof s.specialist?.fullName === "string" ? s.specialist.fullName : null, n };
        if (s.fundType) slot.f = s.fundType as Coded;
        if (s.referralNeed) slot.r = s.referralNeed as Coded;
        slots.push(slot);
      }
      slots.sort((a, b) => a.t - b.t);
      if (!prev && fromPool(day)) taken += slots.length;
      this.cache.setRow(key, day, { slots, fetchedAt: this.ctx.now });
      if (marks.has(day)) marks.set(day, 0);
      this.fetchedNow.add(`${key}|${day}`);
    });
    return taken;
  }

  /** Rows outside the hull are no longer kept up to date, so they are dropped; returns their slots (back into the pool). */
  private dropOutsideHull(key: string, hull: [number, number], marks: Map<number, number>): number {
    let dropped = 0;
    for (const [day, row] of [...this.cache.rowsOf(key)]) {
      if (inHull(day, hull)) continue;
      dropped += expectedOf(row, this.left, this.right);
      this.cache.setRow(key, day, null);
    }
    for (const [day, nb] of marks) if (nb > 0 && !inHull(day, hull)) marks.set(day, 0);
    return dropped;
  }

  /** A new watch's first digest: the first days of its window, entry by entry in earliest order. */
  private async firstLook(key: string, cur: Current, looks: Map<number, { opened: number; times: number[]; incomplete: boolean }>): Promise<void> {
    for (const w of this.watches) {
      const look = looks.get(w.id);
      if (!look || !wantsEntry(w, cur.group) || cur.earliest > w.end || look.opened >= MAX_CALENDAR_GROUPS) continue;
      look.times.sort((a, b) => a - b);
      // Already enough slots earlier than anything this entry has.
      if (look.times.length >= FIRST_LOOK_SLOTS && look.times[FIRST_LOOK_SLOTS - 1]! <= cur.earliest) continue;
      look.opened++;
      const entry = this.cache.entries.get(key);
      if (!entry?.dates) {
        look.incomplete = true;
        continue;
      }
      const marks = new Map(entry.dates);
      const days = entry.dates.map(([d]) => d).filter((d) => dayEnd(d) >= w.start && d <= w.end).slice(0, DAYS_WITH_SLOTS);
      const rows = this.cache.rowsOf(key);
      const need = days.filter((d) => !this.fetchedNow.has(`${key}|${d}`) && !(this.confirmed.has(key) && rows.has(d)));
      const affordable = need.slice(0, this.affordable(need.length));
      if (affordable.length < need.length) look.incomplete = true;
      const taken = await this.fetchDays(key, cur.group, affordable, marks);
      if (affordable.length) this.cache.setEntry({ ...this.cache.entries.get(key)!, dates: [...marks] });
      this.cache.adjustPool(key, -taken);
      for (const d of days) for (const s of rows.get(d)?.slots ?? []) if (s.t >= w.start && s.t <= w.end) look.times.push(s.t);
    }
  }

  /** Leftover budget: refresh cached days (and fill missing ones) nearest first. Returns the days fetched. */
  async rotate(max: number): Promise<number> {
    const { left, right } = groupWindow(this.watches);
    this.left = left;
    this.right = right;
    this.observe();
    const candidates: { key: string; day: number; rank: number }[] = [];
    for (const [key, entry] of this.cache.entries) {
      if (!entry.dates || entry.right !== right) continue;
      const hull = entryHull(this.watches, entry.group, entry.earliest);
      if (!hull) continue;
      const rows = this.cache.rowsOf(key);
      for (const [day] of entry.dates) {
        if (dayEnd(day) < left || !inHull(day, hull)) continue;
        const row = rows.get(day);
        if (!row) candidates.push({ key, day, rank: 0 });
        else if (this.ctx.now - row.fetchedAt >= ROTATION_MIN_AGE_MS) candidates.push({ key, day, rank: 1 });
      }
    }
    candidates.sort((a, b) => a.rank - b.rank || a.day - b.day);
    const chosen = candidates.slice(0, this.affordable(Math.min(max, candidates.length)));
    const byKey = new Map<string, number[]>();
    for (const c of chosen) byKey.set(c.key, [...(byKey.get(c.key) ?? []), c.day]);
    await Promise.all(
      [...byKey].map(async ([key, days]) => {
        const entry = this.cache.entries.get(key)!;
        const marks = new Map(entry.dates!);
        const taken = await this.fetchDays(key, entry.group, days, marks);
        this.cache.setEntry({ ...entry, dates: [...marks], uncached: entry.uncached === null ? null : Math.max(0, entry.uncached - taken) });
      }),
    );
    return chosen.length;
  }
}

/** One regular check of a query group: summary, then whatever the changes call for. */
export function searchGroup(ctx: SearchContext, cache: GroupCache, watches: CoverageWatch[]): Promise<GroupSearchResult> {
  return new Search(ctx, cache, watches).run();
}

/** Leftover-budget refresh of a group's cached days (no summary call). Returns the days fetched. */
export function rotateGroup(ctx: SearchContext, cache: GroupCache, watches: CoverageWatch[], max = ROTATION_PER_GROUP): Promise<number> {
  return new Search(ctx, cache, watches).rotate(max);
}
