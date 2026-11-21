import { BudgetExceededError, SubrequestBudget } from "../budget";
import type { Env } from "../env";
import { IPR_ORIGIN, IprClient, IprError, type AppointmentSlot, type CalendarQuery, type SummaryGroup } from "../ipr/client";
import { isChildrenService, summaryQuery, wantsService, type WatchCriteria } from "./criteria";
import { criteriaTitle, digestMessage, titleCaseName, type DigestSlot } from "./digest";
import { expireWatches, pruneExpired, type WatchView } from "../db/watches";
import { expiryNotice } from "../bot/texts";
import { Notifier } from "./notifier";
import { messageBody, type Sleep } from "./telegram";
import { DAY_MS, vilniusDate, vilniusEndOfDay } from "./time";

/** Outgoing requests per invocation. The Workers free plan allows ~50. */
export const SUBREQUEST_BUDGET = 40;
/** A query group is started only if this many requests remain (summary + calendar + 2 days). */
export const GROUP_START_COST = 4;
/** Slots per digest message; one digest per watch per run. */
export const MAX_SLOTS_PER_DIGEST = 5;
export const CALENDAR_WINDOW_DAYS = 31;
export const DAYS_WITH_SLOTS = 2;
/** Summary groups (institution × service) whose calendars one search may open. */
export const MAX_CALENDAR_GROUPS = 6;
export const BACKOFF_MS = 30 * 60 * 1000;
export const ALERT_AFTER_FAILURES = 4;
const LOCK_TTL_MS = 10 * 60 * 1000;
/** Rows kept in the runs table. */
export const RUNS_KEPT = 200;
/** "Watch ended" messages per run; the rest wait for the next run. */
export const MAX_EXPIRY_NOTICES = 10;

export type CheckErrorType = "ipr_network" | "ipr_timeout" | "ipr_http" | "ipr_bad_shape" | "telegram_failed";

export interface RunOptions {
  fetch?: typeof fetch;
  now?: number;
  budget?: number;
  log?: (line: string) => void;
  /** Waits out Telegram's retry_after; injectable for tests. */
  sleep?: Sleep;
}

export interface RunReport {
  skipped?: "paused" | "locked";
  groupsChecked: number;
  groupsDeferred: number;
  subrequests: number;
  notificationsSent: number;
  /** Watches that expired in this run (omitted when 0). */
  expired?: number;
  /** Users removed because their chat is gone (omitted when 0). */
  usersRemoved?: number;
  /** Telegram asked to wait longer than we do: the rest of the run's notifications were skipped. */
  floodStopped?: boolean;
  durationMs: number;
}

interface WatchRow {
  id: number;
  chat_id: number;
  criteria: WatchCriteria;
  query_key: string;
  until_date: string | null;
  /** Epoch ms of watches.frontier_at (stored as ISO), or null. */
  frontier: number | null;
}

interface RunRow {
  query_key: string;
  last_run_at: number | null;
  consecutive_failures: number;
  alert_sent: number;
  backoff_until: number | null;
}

interface FoundSlot {
  slot: AppointmentSlot;
  group: SummaryGroup;
  practitionerId: string | null;
}

export async function runChecks(env: Env, options: RunOptions = {}): Promise<RunReport> {
  const started = Date.now();
  const now = options.now ?? started;
  const budget = new SubrequestBudget(options.budget ?? SUBREQUEST_BUDGET, options.fetch ?? ((i, init) => fetch(i, init)));
  const log = options.log ?? ((line) => console.log(line));
  const report: RunReport = { groupsChecked: 0, groupsDeferred: 0, subrequests: 0, notificationsSent: 0, durationMs: 0 };
  const db = env.DB;
  const notifier = new Notifier(db, budget.fetch, env.TELEGRAM_BOT_TOKEN, now, log, options.sleep);
  const finish = async () => {
    if (notifier.removed.size) report.usersRemoved = notifier.removed.size;
    if (notifier.stopped) report.floodStopped = true;
    report.subrequests = budget.used;
    report.durationMs = Date.now() - started;
    log(JSON.stringify({ event: "check_run", ...report }));
    await recordRun(db, now, report, log);
    return report;
  };

  const paused = await db.prepare(`SELECT value FROM settings WHERE key = 'checks_paused'`).first<{ value: string }>();
  if (paused?.value === "1") {
    report.skipped = "paused";
    return finish();
  }
  if (!(await acquireLock(db, now))) {
    report.skipped = "locked";
    return finish();
  }

  try {
    // Expire first so expired watches are neither checked nor counted; then tell their owners.
    const expired = await expireWatches(db, vilniusDate(now), now);
    if (expired) report.expired = expired;
    await pruneExpired(db, now);
    await sendExpiryNotices(db, notifier);

    const groups = await loadGroups(db);
    const client = new IprClient({ fetch: budget.fetch });
    let stopped = notifier.stopped;

    for (const { key, watches, run } of groups) {
      if (stopped || notifier.stopped) {
        report.groupsDeferred++;
        continue;
      }
      if (run?.backoff_until != null && run.backoff_until > now) {
        report.groupsDeferred++;
        continue;
      }
      if (budget.remaining < GROUP_START_COST) {
        stopped = true;
        report.groupsDeferred++;
        continue;
      }

      let found: { slots: FoundSlot[]; earliest: number | null };
      try {
        found = await searchGroup(client, budget, watches, now);
      } catch (error) {
        if (error instanceof BudgetExceededError) {
          // Leave last_run_at untouched so this group goes first next run.
          stopped = true;
          report.groupsDeferred++;
          continue;
        }
        if (!(error instanceof IprError)) throw error;
        report.groupsChecked++;
        await recordIprFailure(db, env, notifier, key, watches, run, error, now);
        continue;
      }

      report.groupsChecked++;
      await db
        .prepare(
          `INSERT INTO search_runs (query_key, last_run_at, last_status, last_error, earliest_time, consecutive_failures, alert_sent, backoff_until)
           VALUES (?1, ?2, 'ok', NULL, ?3, 0, 0, NULL)
           ON CONFLICT(query_key) DO UPDATE SET last_run_at = excluded.last_run_at, last_status = 'ok', last_error = NULL,
             earliest_time = excluded.earliest_time, consecutive_failures = 0, alert_sent = 0, backoff_until = NULL`,
        )
        .bind(key, now, found.earliest)
        .run();

      for (const watch of watches) {
        const outcome = await notifyWatch(db, notifier, watch, found.slots, now);
        report.notificationsSent += outcome.sent;
        if (notifier.removed.has(watch.chat_id)) continue; // user and watch are gone
        await updateWatch(db, watch.id, now, outcome.error ? "telegram_failed" : "ok", outcome.error);
        if (outcome.budgetExhausted) stopped = true;
      }
    }
  } finally {
    await releaseLock(db, now);
  }
  return finish();
}

/** Persists the run summary for /health and /stats and prunes old rows. Never fails the run. */
async function recordRun(db: D1Database, now: number, report: RunReport, log: (line: string) => void): Promise<void> {
  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO runs (started_at, skipped, groups_checked, groups_deferred, subrequests, notifications_sent, duration_ms)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
        )
        .bind(now, report.skipped ?? null, report.groupsChecked, report.groupsDeferred, report.subrequests, report.notificationsSent, report.durationMs),
      db.prepare(`DELETE FROM runs WHERE id <= (SELECT id FROM runs ORDER BY id DESC LIMIT 1 OFFSET ?1)`).bind(RUNS_KEPT),
    ]);
  } catch (error) {
    log(JSON.stringify({ event: "run_record_failed", error: String((error as Error)?.message ?? error) }));
  }
}

/** One "watch ended" message per expired watch, oldest first. Unsent ones are retried next run. */
async function sendExpiryNotices(db: D1Database, notifier: Notifier): Promise<void> {
  const rows = await db
    .prepare(
      `SELECT id, chat_id, criteria_json, until_date, (SELECT COUNT(*) FROM notified n WHERE n.watch_id = watches.id) AS notified_count
       FROM watches WHERE status = 'expired' AND expiry_notice_sent = 0 AND until_date IS NOT NULL ORDER BY expired_at, id LIMIT ?1`,
    )
    .bind(MAX_EXPIRY_NOTICES)
    .all<Pick<WatchView, "id" | "criteria_json" | "until_date"> & { chat_id: number; notified_count: number }>();
  for (const watch of rows.results) {
    const { text, markup } = expiryNotice(watch, watch.notified_count);
    const outcome = await notifier.send(watch.chat_id, { ...messageBody(watch.chat_id, text, [], "HTML"), reply_markup: markup });
    if (outcome.kind === "stopped" || outcome.kind === "budget") return;
    // A 4xx other than the gone/flood cases will not get better: give up rather than retry for 30 days.
    const giveUp = outcome.kind === "failed" && (outcome.error.status ?? 500) < 500;
    if (outcome.kind === "sent" || giveUp) await db.prepare(`UPDATE watches SET expiry_notice_sent = 1 WHERE id = ?1`).bind(watch.id).run();
  }
}

async function acquireLock(db: D1Database, now: number): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO settings (key, value) VALUES ('check_lock', ?1)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE CAST(settings.value AS INTEGER) < ?2`,
    )
    .bind(String(now), now - LOCK_TTL_MS)
    .run();
  return result.meta.changes > 0;
}

async function releaseLock(db: D1Database, now: number): Promise<void> {
  await db.prepare(`DELETE FROM settings WHERE key = 'check_lock' AND value = ?1`).bind(String(now)).run();
}

async function loadGroups(db: D1Database): Promise<{ key: string; watches: WatchRow[]; run: RunRow | null }[]> {
  const watchRows = await db
    .prepare(`SELECT id, chat_id, criteria_json, query_key, until_date, frontier_at FROM watches WHERE status = 'active' ORDER BY id`)
    .all<{ id: number; chat_id: number; criteria_json: string; query_key: string; until_date: string | null; frontier_at: string | null }>();
  const runRows = await db
    .prepare(`SELECT query_key, last_run_at, consecutive_failures, alert_sent, backoff_until FROM search_runs`)
    .all<RunRow>();
  const runs = new Map(runRows.results.map((r) => [r.query_key, r]));
  const byKey = new Map<string, WatchRow[]>();
  for (const row of watchRows.results) {
    let criteria: WatchCriteria;
    try {
      criteria = JSON.parse(row.criteria_json) as WatchCriteria;
    } catch {
      continue;
    }
    const list = byKey.get(row.query_key) ?? [];
    const frontier = row.frontier_at === null ? null : Date.parse(row.frontier_at);
    list.push({
      id: row.id,
      chat_id: row.chat_id,
      criteria,
      query_key: row.query_key,
      until_date: row.until_date,
      frontier: frontier !== null && Number.isFinite(frontier) ? frontier : null,
    });
    byKey.set(row.query_key, list);
  }
  return [...byKey.entries()]
    .map(([key, watches]) => ({ key, watches, run: runs.get(key) ?? null }))
    .sort((a, b) => (a.run?.last_run_at ?? -1) - (b.run?.last_run_at ?? -1));
}

const PAYMENT_TYPES: Record<string, number> = { N: 1, M: 2 };
const REFERRAL_TYPES: Record<string, number> = { T: 1, N: 2 };

function toId(value: unknown): string | null {
  return (typeof value === "number" && Number.isFinite(value)) || (typeof value === "string" && value !== "") ? String(value) : null;
}

/** One summary call, then calendar + first days only for summary groups that can still match. */
async function searchGroup(
  client: IprClient,
  budget: SubrequestBudget,
  watches: WatchRow[],
  now: number,
): Promise<{ slots: FoundSlot[]; earliest: number | null }> {
  const criteria = watches[0]!.criteria;
  const { body: summary } = await client.searchSummary(summaryQuery(criteria));

  const wantChildren = watches.some((w) => w.criteria.includeChildren === true);
  const furthestUntil = watches.some((w) => w.until_date === null)
    ? null
    : watches.map((w) => w.until_date!).reduce((a, b) => (a > b ? a : b));

  const relevant = summary
    .filter((g) => criteria.organizationId == null || Number(g.organizationId) === criteria.organizationId)
    .filter((g) => wantChildren || !isChildrenService(g.healthcareServiceName))
    // Watches sharing this summary may each want other services: keep the groups at least one of them takes.
    .filter((g) => watches.some((w) => wantsService(w.criteria, g.healthcareServiceId)))
    .sort((a, b) => a.earliestTime - b.earliestTime);
  const earliest = relevant.length ? relevant[0]!.earliestTime : null;

  // A watch without organizationId gets every institution's groups in the municipality, so the
  // number of calendar lookups is bounded: by the remaining budget (keeping one request per watch
  // for its digest), by MAX_CALENDAR_GROUPS, and by stopping once later groups cannot matter.
  const reserve = watches.length;
  const frontierCutoff = watches.every((w) => w.frontier !== null) ? Math.max(...watches.map((w) => w.frontier!)) : null;
  const firstDigestOnly = watches.every((w) => w.frontier === null);
  const found: number[] = [];
  let groupsLooked = 0;

  const slots: FoundSlot[] = [];
  for (const group of relevant) {
    if (furthestUntil !== null && vilniusDate(group.earliestTime) > furthestUntil) continue;
    // Nothing from here on can be earlier than every watch's frontier.
    if (frontierCutoff !== null && group.earliestTime >= frontierCutoff) break;
    // No watch has been notified yet and we already hold enough slots earlier than anything later groups offer.
    if (firstDigestOnly && found.length >= MAX_SLOTS_PER_DIGEST && found.sort((a, b) => a - b)[MAX_SLOTS_PER_DIGEST - 1]! <= group.earliestTime) break;
    if (groupsLooked >= MAX_CALENDAR_GROUPS || budget.remaining - reserve < 2) break;
    groupsLooked++;
    const leftBound = group.earliestTime;
    const windowEnd = leftBound + CALENDAR_WINDOW_DAYS * DAY_MS - 1;
    const rightBound = furthestUntil === null ? windowEnd : Math.min(windowEnd, vilniusEndOfDay(furthestUntil));
    const practitionerId = criteria.specialistId != null ? String(criteria.specialistId) : toId(group.practitionerId);
    const query: CalendarQuery = {
      organizationId: Number(group.organizationId),
      healthCareServiceId: group.healthcareServiceId,
      appointmentMethodId: group.appointmentMethodId,
      paymentType: PAYMENT_TYPES[group.fundType?.type ?? ""] ?? 0,
      referralNeedType: REFERRAL_TYPES[group.referralNeed?.type ?? ""] ?? 0,
      leftBound,
      rightBound,
    };
    if (practitionerId !== null) query.practitionerId = Number(practitionerId);

    const lastDate = vilniusDate(rightBound);
    const { body: dates } = await client.calendarDates(query);
    const days = [...new Set(dates.map((d) => d.appointmentDate))]
      .filter((d) => vilniusDate(d) <= lastDate)
      .sort((a, b) => a - b)
      .slice(0, DAYS_WITH_SLOTS);
    for (const date of days) {
      if (budget.remaining - reserve < 1) break;
      const { body } = await client.daySlots({ ...query, date });
      for (const slot of body) {
        if (slot.date < now || slot.date > rightBound) continue;
        slots.push({ slot, group, practitionerId: toId(slot.specialist?.id) ?? practitionerId });
        found.push(slot.date);
      }
    }
  }
  return { slots, earliest };
}

function matches(watch: WatchRow, found: FoundSlot): boolean {
  if (isChildrenService(found.group.healthcareServiceName) && watch.criteria.includeChildren !== true) return false;
  if (!wantsService(watch.criteria, found.group.healthcareServiceId)) return false;
  if (watch.until_date !== null && found.slot.date > vilniusEndOfDay(watch.until_date)) return false;
  if (watch.frontier !== null && found.slot.date >= watch.frontier) return false;
  if (watch.criteria.specialistId != null && found.practitionerId !== String(watch.criteria.specialistId)) return false;
  return true;
}

export function appointmentUrl(found: FoundSlot): string {
  const url = new URL("/appointment/" + encodeURIComponent(String(found.slot.id)), IPR_ORIGIN);
  url.searchParams.set("healthCareService", String(found.group.healthcareServiceId));
  if (found.practitionerId !== null) url.searchParams.set("practitionerId", found.practitionerId);
  return url.href;
}

type Coded = { type?: string | null; name?: string | null } | null | undefined;

/** Slot-level value first (IPR fills only `name` there), then the summary group's coded value. */
function codedField(found: FoundSlot, key: "fundType" | "referralNeed"): Coded[] {
  return [found.slot[key] as Coded, found.group[key]];
}

/** referralNeed: type "T" / name "Su siuntimu" means a referral is required. */
export function needsReferral(found: FoundSlot): boolean {
  for (const v of codedField(found, "referralNeed")) {
    if (v?.type) return v.type === "T";
    if (v?.name) return /^su siuntimu/iu.test(v.name.trim());
  }
  return false;
}

/** fundType: type "M" / name like "Pacientas" or "Mokamas" means the patient pays; "N" / "Ligonių kasos" is PSDF. */
export function isPaid(found: FoundSlot): boolean {
  for (const v of codedField(found, "fundType")) {
    if (v?.type) return v.type === "M";
    if (v?.name) return /pacient|mokam/iu.test(v.name);
  }
  return false;
}

function doctorName(found: FoundSlot): string | null {
  const name = found.slot.specialist?.fullName;
  return typeof name === "string" && name.trim() !== "" ? titleCaseName(name) : null;
}

/** Watch label for the digest header: explicit label, else the specialist, else the single service name. */
function watchLabel(watch: WatchRow, slots: FoundSlot[]): string {
  if (watch.criteria.label) return watch.criteria.label;
  if (watch.criteria.specialistId != null) {
    const name = slots.map(doctorName).find((n) => n !== null);
    if (name) return name;
  }
  const services = new Set(slots.map((s) => s.group.healthcareServiceName));
  return services.size === 1 ? [...services][0]! : "";
}

function digestFor(watch: WatchRow, slots: FoundSlot[]): ReturnType<typeof digestMessage> {
  const items: DigestSlot[] = slots.map((found) => ({
    date: found.slot.date,
    doctor: doctorName(found),
    service: found.group.healthcareServiceName,
    organization: found.group.organizationName ?? null,
    url: appointmentUrl(found),
    referralRequired: needsReferral(found),
    paid: isPaid(found),
  }));
  const anyInstitution = watch.criteria.organizationId == null && watch.criteria.specialistId == null;
  const oneService = !!watch.criteria.healthcareServiceIds?.length;
  return digestMessage(items, watchLabel(watch, slots), {
    anyInstitution: anyInstitution ? { place: watch.criteria.municipalityName ?? null } : undefined,
    header: oneService && watch.criteria.serviceLabel ? criteriaTitle(watch.criteria) : undefined,
    oneService,
  });
}

async function notifyWatch(
  db: D1Database,
  notifier: Notifier,
  watch: WatchRow,
  slots: FoundSlot[],
  now: number,
): Promise<{ sent: number; error: string | null; budgetExhausted: boolean }> {
  const candidates = new Map<string, FoundSlot>();
  for (const found of slots) {
    const id = String(found.slot.id);
    if (!candidates.has(id) && matches(watch, found)) candidates.set(id, found);
  }
  if (candidates.size === 0) return { sent: 0, error: null, budgetExhausted: false };

  const already = await db.prepare(`SELECT appointment_id FROM notified WHERE watch_id = ?1`).bind(watch.id).all<{ appointment_id: string }>();
  const seen = new Set(already.results.map((r) => r.appointment_id));
  const fresh = [...candidates.entries()]
    .filter(([id]) => !seen.has(id))
    .sort(([, a], [, b]) => a.slot.date - b.slot.date)
    .slice(0, MAX_SLOTS_PER_DIGEST);
  if (fresh.length === 0) return { sent: 0, error: null, budgetExhausted: false };

  const { text, buttons } = digestFor(
    watch,
    fresh.map(([, found]) => found),
  );
  const outcome = await notifier.send(watch.chat_id, messageBody(watch.chat_id, text, buttons, "HTML"));
  switch (outcome.kind) {
    case "budget":
      return { sent: 0, error: null, budgetExhausted: true };
    case "gone":
      return { sent: 0, error: null, budgetExhausted: false };
    case "stopped":
      return { sent: 0, error: "Telegram rate limited", budgetExhausted: false };
    case "failed":
      return { sent: 0, error: outcome.error.message, budgetExhausted: false };
  }

  // Only after Telegram answered ok: remember the slots and move the frontier to the latest one shown.
  const frontier = new Date(fresh[fresh.length - 1]![1].slot.date).toISOString();
  await db.batch([
    ...fresh.map(([id]) =>
      db.prepare(`INSERT OR IGNORE INTO notified (watch_id, appointment_id, notified_at) VALUES (?1, ?2, ?3)`).bind(watch.id, id, now),
    ),
    db.prepare(`UPDATE watches SET frontier_at = ?1 WHERE id = ?2`).bind(frontier, watch.id),
  ]);
  return { sent: 1, error: null, budgetExhausted: false };
}

async function updateWatch(db: D1Database, id: number, now: number, status: "ok" | CheckErrorType, error: string | null): Promise<void> {
  await db.prepare(`UPDATE watches SET last_checked_at = ?1, last_status = ?2, last_error = ?3 WHERE id = ?4`).bind(now, status, error, id).run();
}

function iprErrorType(error: IprError): CheckErrorType {
  switch (error.type) {
    case "network":
      return "ipr_network";
    case "timeout":
      return "ipr_timeout";
    case "http_status":
      return "ipr_http";
    case "bad_shape":
      return "ipr_bad_shape";
  }
}

async function recordIprFailure(
  db: D1Database,
  env: Env,
  notifier: Notifier,
  key: string,
  watches: WatchRow[],
  run: RunRow | null,
  error: IprError,
  now: number,
): Promise<void> {
  const type = iprErrorType(error);
  const failures = (run?.consecutive_failures ?? 0) + 1;
  const backoffUntil = error.httpStatus === 429 || error.httpStatus === 503 ? now + BACKOFF_MS : null;
  let alertSent = run?.alert_sent ?? 0;

  if (failures >= ALERT_AFTER_FAILURES && !alertSent && env.ADMIN_CHAT_ID) {
    const detail = error.message.replace(/\bIPR\b/g, "portalas");
    const text = `Vizito signalas: vizitų paieška nepavyksta ${failures} kartus iš eilės.\nquery_key: ${key}\nKlaida: ${error.type}: ${detail}`;
    // Retried on the next failing run unless sent.
    if ((await notifier.send(env.ADMIN_CHAT_ID, messageBody(env.ADMIN_CHAT_ID, text))).kind === "sent") alertSent = 1;
  }

  await db
    .prepare(
      `INSERT INTO search_runs (query_key, last_run_at, last_status, last_error, earliest_time, consecutive_failures, alert_sent, backoff_until)
       VALUES (?1, ?2, ?3, ?4, NULL, ?5, ?6, ?7)
       ON CONFLICT(query_key) DO UPDATE SET last_run_at = excluded.last_run_at, last_status = excluded.last_status,
         last_error = excluded.last_error, consecutive_failures = excluded.consecutive_failures,
         alert_sent = excluded.alert_sent, backoff_until = excluded.backoff_until`,
    )
    .bind(key, now, type, error.message, failures, alertSent, backoffUntil)
    .run();
  for (const watch of watches) await updateWatch(db, watch.id, now, type, error.message);
}
