import type { WatchCriteria } from "../check/criteria";
import { escapeHtml } from "../check/digest";
import { ALERT_RESERVE, GROUP_START_COST, oldestGroupAge, STALE_ALERT_MS, SUBREQUEST_BUDGET } from "../check/run";
import { CHECK_INTERVAL_MIN, DAY_MS, vilniusDate, vilniusTime } from "../check/time";
import { vilniusDateTime } from "./texts";

/** Admin-only commands with their one-line descriptions (also used for the admin command menu). */
export const ADMIN_COMMAND_LIST = [
  { command: "admin", description: "Administratoriaus komandų sąrašas" },
  { command: "stats", description: "Naudotojai, stebėjimai ir pranešimai per 24 val." },
  { command: "health", description: "Paskutinis tikrinimas ir nepavykstančios grupės" },
  { command: "queue", description: "Užklausų grupių tikrinimo eilė" },
  { command: "pause", description: "Sustabdyti visą tikrinimą" },
  { command: "resume", description: "Vėl įjungti tikrinimą" },
] as const;
export const ADMIN_COMMANDS = ADMIN_COMMAND_LIST.map((c) => c.command);
export type AdminCommand = (typeof ADMIN_COMMAND_LIST)[number]["command"];

export function isAdminCommand(command: string): command is AdminCommand {
  return (ADMIN_COMMANDS as readonly string[]).includes(command);
}

const QUEUE_SHOWN = 15;

const shortKey = (key: string) => key.slice(0, 8);
/** Admin texts never mention the upstream system by name either. */
const scrub = (text: string) => text.replace(/\bIPR\b/gi, "portalas").replace(/^ipr_/i, "");

function ago(ms: number, now: number): string {
  const minutes = Math.max(0, Math.round((now - ms) / 60_000));
  return minutes < 60 ? `prieš ${minutes} min.` : `prieš ${Math.floor(minutes / 60)} val. ${minutes % 60} min.`;
}

async function checksPaused(db: D1Database): Promise<boolean> {
  const row = await db.prepare(`SELECT value FROM settings WHERE key = 'checks_paused'`).first<{ value: string }>();
  return row?.value === "1";
}

/** `simulating`: the DEV_MODE portal outage simulation is on (shown by /health). */
export async function runAdminCommand(db: D1Database, command: AdminCommand, now: number, simulating = false): Promise<string> {
  switch (command) {
    case "admin":
      return ["<b>🛠 Administratoriaus komandos</b>", ...ADMIN_COMMAND_LIST.map((c) => `/${c.command} – ${c.description}`)].join("\n");
    case "stats":
      return stats(db, now);
    case "health":
      return health(db, now, simulating);
    case "queue":
      return queue(db, now);
    case "pause":
      await db.prepare(`INSERT INTO settings (key, value) VALUES ('checks_paused', '1') ON CONFLICT(key) DO UPDATE SET value = '1'`).run();
      return "⏸ Tikrinimas sustabdytas. Tęsti: /resume";
    case "resume":
      await db.prepare(`DELETE FROM settings WHERE key = 'checks_paused'`).run();
      return "▶️ Tikrinimas vėl įjungtas.";
  }
}

async function stats(db: D1Database, now: number): Promise<string> {
  const r = (await db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM users) AS users,
              (SELECT COUNT(*) FROM watches WHERE status = 'active') AS active,
              (SELECT COUNT(*) FROM watches WHERE status = 'paused') AS paused,
              (SELECT COUNT(*) FROM watches WHERE status = 'expired') AS expired,
              (SELECT COUNT(*) FROM removed_users WHERE removed_at > ?2) AS removed,
              (SELECT COUNT(DISTINCT query_key) FROM watches WHERE status = 'active') AS groups,
              (SELECT COALESCE(SUM(notifications_sent), 0) FROM runs WHERE started_at > ?1) AS digests,
              (SELECT COUNT(*) FROM runs WHERE started_at > ?1) AS runs`,
    )
    .bind(now - DAY_MS, now - 7 * DAY_MS)
    .first<{ users: number; active: number; paused: number; expired: number; removed: number; groups: number; digests: number; runs: number }>())!;
  // Last 30 Vilnius calendar days, today included.
  const since30 = new Date(Date.parse(vilniusDate(now) + "T00:00:00Z") - 29 * DAY_MS).toISOString().slice(0, 10);
  const totals = (await db
    .prepare(
      `SELECT MIN(day) AS first_day,
              COALESCE(SUM(new_users), 0) AS users, COALESCE(SUM(watches_created), 0) AS watches, COALESCE(SUM(notifications_sent), 0) AS sent,
              COALESCE(SUM(bookings_reported), 0) AS booked,
              COALESCE(SUM(CASE WHEN day >= ?1 THEN new_users END), 0) AS users30,
              COALESCE(SUM(CASE WHEN day >= ?1 THEN watches_created END), 0) AS watches30,
              COALESCE(SUM(CASE WHEN day >= ?1 THEN notifications_sent END), 0) AS sent30,
              COALESCE(SUM(CASE WHEN day >= ?1 THEN bookings_reported END), 0) AS booked30
       FROM daily_stats`,
    )
    .bind(since30)
    .first<{ first_day: string | null; users: number; watches: number; sent: number; booked: number; users30: number; watches30: number; sent30: number; booked30: number }>())!;
  const block = (users: number, watches: number, sent: number, booked: number) => [
    `  nauji naudotojai: ${users}`,
    `  sukurti stebėjimai: ${watches}`,
    `  išsiųsti pranešimai: ${sent}`,
    `  pranešta apie užsiregistravimą: ${booked}`,
  ];
  return [
    "<b>📊 Statistika</b>",
    `Naudotojai: ${r.users}`,
    `Stebėjimai: aktyvūs ${r.active}, pristabdyti ${r.paused}, pasibaigę ${r.expired}`,
    `Pašalinti naudotojai (užblokavo botą) per 7 d.: ${r.removed}`,
    `Užklausų grupės (aktyvios): ${r.groups}`,
    `Pranešimai per 24 val.: ${r.digests} (paleidimų: ${r.runs})`,
    "Per 30 d.:",
    ...block(totals.users30, totals.watches30, totals.sent30, totals.booked30),
    totals.first_day ? `Iš viso nuo ${totals.first_day}:` : "Iš viso: dar nėra duomenų",
    ...(totals.first_day ? block(totals.users, totals.watches, totals.sent, totals.booked) : []),
  ].join("\n");
}

async function health(db: D1Database, now: number, simulating: boolean): Promise<string> {
  const lines = ["<b>🩺 Būklė</b>"];
  lines.push((await checksPaused(db)) ? "Tikrinimas: ⏸ sustabdytas (/resume)" : "Tikrinimas: ✅ įjungtas");
  if (simulating) lines.push("⚠️ imituojamas gedimas");

  const last = await db
    .prepare(
      `SELECT started_at, skipped, groups_checked, groups_deferred, subrequests, notifications_sent, duration_ms
       FROM runs ORDER BY id DESC LIMIT 1`,
    )
    .first<{
      started_at: number;
      skipped: string | null;
      groups_checked: number;
      groups_deferred: number;
      subrequests: number;
      notifications_sent: number;
      duration_ms: number;
    }>();
  if (!last) {
    lines.push("Paskutinis paleidimas: dar nebuvo");
  } else {
    lines.push(`Paskutinis paleidimas: ${vilniusDateTime(last.started_at)} (${ago(last.started_at, now)})`);
    if (last.skipped) lines.push(`  praleistas: ${last.skipped === "paused" ? "sustabdyta" : "užrakinta (vyko kitas)"}`);
    lines.push(`  grupės: patikrinta ${last.groups_checked}, atidėta ${last.groups_deferred}`);
    lines.push(`  užklausos: ${last.subrequests}, pranešimai: ${last.notifications_sent}, trukmė: ${(last.duration_ms / 1000).toFixed(1)} s`);
  }

  const oldest = await oldestGroupAge(db, now);
  if (oldest !== null) {
    const late = oldest > STALE_ALERT_MS ? ` ⚠️ (daugiau nei ${STALE_ALERT_MS / 60_000} min.)` : "";
    lines.push(`Seniausias patikrinimas ${ago(now - oldest, now)} (tikslas – kas ${CHECK_INTERVAL_MIN} min.)${late}`);
  }

  const failing = await db
    .prepare(
      `SELECT query_key, consecutive_failures, last_status, last_error, backoff_until FROM search_runs
       WHERE consecutive_failures > 0 ORDER BY consecutive_failures DESC, query_key LIMIT 10`,
    )
    .all<{ query_key: string; consecutive_failures: number; last_status: string | null; last_error: string | null; backoff_until: number | null }>();
  if (failing.results.length === 0) {
    lines.push("Nepavykstančios grupės: nėra");
  } else {
    lines.push("Nepavykstančios grupės:");
    for (const f of failing.results) {
      const error = scrub(`${f.last_status ?? "?"}: ${(f.last_error ?? "").slice(0, 150)}`);
      const backoff = f.backoff_until && f.backoff_until > now ? ` (atidėta iki ${vilniusTime(f.backoff_until)})` : "";
      lines.push(`• <code>${shortKey(f.query_key)}</code> – ${f.consecutive_failures} k. iš eilės${backoff}\n  ${escapeHtml(error)}`);
    }
  }
  return lines.join("\n");
}

async function queue(db: D1Database, now: number): Promise<string> {
  const rows = await db
    .prepare(
      `SELECT w.query_key AS query_key, COUNT(*) AS watches, MIN(w.criteria_json) AS sample,
              s.last_run_at AS last_run_at, s.backoff_until AS backoff_until
       FROM watches w LEFT JOIN search_runs s ON s.query_key = w.query_key
       WHERE w.status = 'active'
       GROUP BY w.query_key
       ORDER BY COALESCE(s.last_run_at, -1), MIN(w.id)`,
    )
    .all<{ query_key: string; watches: number; sample: string; last_run_at: number | null; backoff_until: number | null }>();
  if (rows.results.length === 0) return "<b>🗂 Eilė</b>\nAktyvių užklausų grupių nėra.";

  const perRun = Math.floor((SUBREQUEST_BUDGET - ALERT_RESERVE) / GROUP_START_COST);
  const lines = [
    `<b>🗂 Eilė</b> (${rows.results.length} gr.; viršuje – kitos tikrinamos; paleidimas kas 5 min., jame telpa iki ~${perRun} gr.; grupė tikrinama kas ${CHECK_INTERVAL_MIN} min.)`,
  ];
  rows.results.slice(0, QUEUE_SHOWN).forEach((r, i) => {
    let label = "";
    try {
      label = (JSON.parse(r.sample) as WatchCriteria).label ?? "";
    } catch {
      // ignore
    }
    const when = r.last_run_at ? `${vilniusDateTime(r.last_run_at)}` : "dar netikrinta";
    const backoff = r.backoff_until && r.backoff_until > now ? `, atidėta iki ${vilniusTime(r.backoff_until)}` : "";
    lines.push(`${i + 1}. <code>${shortKey(r.query_key)}</code> ${escapeHtml(label)} – ${r.watches} steb., ${when}${backoff}`);
  });
  if (rows.results.length > QUEUE_SHOWN) lines.push(`… ir dar ${rows.results.length - QUEUE_SHOWN}`);
  return lines.join("\n");
}
