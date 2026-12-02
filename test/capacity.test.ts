import { describe, expect, it } from "vitest";
import { oldestGroupAge, runChecks, SUBREQUEST_BUDGET } from "../src/check/run";
import { CHECK_INTERVAL_MIN } from "../src/check/time";
import { createWatch, ensureUser } from "../src/db/watches";
import type { Env } from "../src/env";
import { createTestDb } from "./d1";

/**
 * Capacity simulation: N distinct query groups against a fake portal, cron every 5 minutes.
 * 60 % of the groups watch one institution (1–2 services), 40 % any institution in the
 * municipality (4–8 institution × service entries). Every entry has real slots over ~60 days, so summary
 * counts, ranges, calendars and day lists agree. Each time a query's summary is fetched, with 30 %
 * probability one of its entries changes: a slot is booked (50 %), a slot appears on an existing day (25 %)
 * or on a new day (25 %). Half of the watches are switched to "any" after their first digest.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const START = Date.parse("2026-11-20T06:00:00+02:00");
const RUN_EVERY = 5 * MIN;
const SIM_HOURS = 6;
/** Ages and request counts are measured after this warm-up. */
const WARMUP_HOURS = 2;
const CHANGE_PROBABILITY = 0.3;
const ADMIN = 1;

function prng(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Entry {
  org: number;
  service: number;
  slots: number[];
}

const dayStart = (t: number) => t - ((t + 2 * HOUR) % DAY);

class FakePortal {
  /** Entries per query (keyed by professionCode). */
  queries = new Map<number, Entry[]>();
  entries = new Map<string, Entry>();
  now = START;
  nextId = 1;
  /** IPR calls by kind, measured after the warm-up. */
  calls = { summary: 0, range: 0, calendar: 0, day: 0 };
  measuring = false;

  constructor(readonly random: () => number) {}

  add(profession: number, entries: Entry[]) {
    this.queries.set(profession, entries);
    for (const e of entries) this.entries.set(`${e.org}:${e.service}`, e);
  }

  private slotTime(day: number): number {
    return day + (8 + Math.floor(this.random() * 9)) * HOUR + (this.random() < 0.5 ? 30 * MIN : 0);
  }

  private mutate(entries: Entry[]) {
    if (this.random() >= CHANGE_PROBABILITY) return;
    const e = entries[Math.floor(this.random() * entries.length)]!;
    const live = e.slots.filter((t) => t > this.now);
    const r = this.random();
    if (r < 0.5 && live.length > 1) e.slots.splice(e.slots.indexOf(live[Math.floor(this.random() * live.length)]!), 1);
    else if (r < 0.75 && live.length) e.slots.push(this.slotTime(dayStart(live[Math.floor(this.random() * live.length)]!)));
    else e.slots.push(this.slotTime(dayStart(this.now) + (1 + Math.floor(this.random() * 60)) * DAY));
  }

  private visible(e: Entry, q: URLSearchParams): number[] {
    const left = Number(q.get("leftBound") ?? -Infinity);
    const right = Number(q.get("rightBound") ?? Infinity);
    return e.slots.filter((t) => t > this.now && t >= left && t <= right);
  }

  fetch: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "api.telegram.org") return Response.json({ ok: true, result: {} });
    const q = url.searchParams;
    const count = (kind: keyof FakePortal["calls"]) => this.measuring && this.calls[kind]++;
    switch (url.pathname) {
      case "/api/searches/appointments/times": {
        const service = q.get("healthcareServiceId");
        const entries = this.queries.get(Number(q.get("professionCode")))!;
        count(service === null ? "summary" : "range");
        if (service === null) this.mutate(entries);
        const data = entries
          .filter((e) => service === null || String(e.service) === service)
          .map((e) => ({ e, slots: this.visible(e, q) }))
          .filter(({ slots }) => slots.length)
          .map(({ e, slots }) => ({
            practitionerId: null,
            healthcareServiceId: e.service,
            healthcareServiceName: "Konsultacija",
            fundType: { type: "N" },
            referralNeed: { type: "T" },
            organizationId: e.org,
            organizationName: "Klinika " + e.org,
            earliestTime: Math.min(...slots),
            periodTimesCount: slots.length,
            appointmentMethodId: 1,
          }));
        return Response.json({ data });
      }
      case "/api/appointments/dates/public": {
        count("calendar");
        const e = this.entries.get(`${q.get("organizationId")}:${q.get("healthCareServiceId")}`)!;
        return Response.json([...new Set(this.visible(e, q).map(dayStart))].map((appointmentDate) => ({ appointmentDate })));
      }
      case "/api/appointments/public": {
        count("day");
        const e = this.entries.get(`${q.get("organizationId")}:${q.get("healthCareServiceId")}`)!;
        const day = Number(q.get("date"));
        const times = this.visible(e, q).filter((t) => dayStart(t) === day);
        return Response.json({ data: times.map((t) => ({ id: `${e.org}-${e.service}-${t}`, date: t, specialist: { id: 7, fullName: "Ona Onaitė" } })) });
      }
    }
    return new Response("not found", { status: 404 });
  };
}

interface Result {
  groups: number;
  /** IPR requests per regular group check (summary, calendar, ranges, days), and leftover refreshes per run. */
  perCheck: number;
  refreshPerRun: number;
  runsToCover: number;
  worstAgeMin: number;
  avgSubrequests: number;
  maxSubrequests: number;
}

async function simulate(groups: number, seed = groups): Promise<Result> {
  const random = prng(seed);
  const portal = new FakePortal(random);
  const db = createTestDb();
  const env: Env = { DB: db, TELEGRAM_BOT_TOKEN: "1:t", ADMIN_CHAT_ID: String(ADMIN) };
  await ensureUser(db, ADMIN, true, START);

  for (let i = 0; i < groups; i++) {
    const profession = 100_000 + i;
    const single = random() < 0.6;
    const n = single ? 1 + Math.floor(random() * 2) : 4 + Math.floor(random() * 5);
    const baseOrg = 5_000_000 + i * 10;
    const entries: Entry[] = Array.from({ length: n }, (_, j) => ({
      org: single ? baseOrg : baseOrg + j,
      service: 100 + j,
      // 2–4 slots on ~25 working days of the next 60.
      slots: Array.from({ length: 60 }, (_, d) => dayStart(START) + (1 + d) * DAY)
        .filter(() => random() < 0.4)
        .flatMap((day) => Array.from({ length: 2 + Math.floor(random() * 3) }, (_, k) => day + (8 + k * 2) * HOUR)),
    }));
    portal.add(profession, entries);
    const chatId = 10_000 + i;
    await ensureUser(db, chatId, false, START);
    await createWatch(
      db,
      {
        chatId,
        criteria: { municipalityId: 6, professionCode: profession, paymentType: 0, referralNeedType: 0, ...(single && { organizationId: baseOrg }) },
        untilDate: null,
      },
      START,
    );
  }

  let runsToCover = 0;
  let worstAge = 0;
  let checks = 0;
  let refreshed = 0;
  const measured: number[] = [];
  const totalRuns = (SIM_HOURS * HOUR) / RUN_EVERY;
  for (let r = 0; r < totalRuns; r++) {
    const now = START + r * RUN_EVERY;
    portal.now = now;
    portal.measuring = now - START >= WARMUP_HOURS * HOUR;
    const age = (await oldestGroupAge(db, now)) ?? 0;
    const report = await runChecks(env, { fetch: portal.fetch, now, log: () => {}, sleep: async () => {} });
    expect(report.subrequests).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
    // After its first digest, every second watch presses "Netinka – ieškoti toliau".
    await db.prepare(`UPDATE watches SET notify_mode = 'any', any_since = ?1 WHERE notify_mode = 'earlier' AND frontier_at IS NOT NULL AND id % 2 = 0`).bind(now).run();
    if (!runsToCover) {
      const unchecked = await db
        .prepare(`SELECT COUNT(DISTINCT w.query_key) AS n FROM watches w LEFT JOIN search_runs s USING (query_key) WHERE w.status = 'active' AND s.last_run_at IS NULL`)
        .first<{ n: number }>();
      if (unchecked!.n === 0) runsToCover = r + 1;
    }
    if (portal.measuring) {
      worstAge = Math.max(worstAge, age);
      measured.push(report.subrequests);
      checks += report.groupsChecked;
      refreshed += report.daysRefreshed ?? 0;
    }
  }
  const { summary, range, calendar, day } = portal.calls;
  return {
    groups,
    perCheck: Math.round(((summary + range + calendar + day - refreshed) / Math.max(1, checks)) * 10) / 10,
    refreshPerRun: Math.round((refreshed / measured.length) * 10) / 10,
    runsToCover,
    worstAgeMin: Math.round(worstAge / MIN),
    avgSubrequests: Math.round((measured.reduce((a, b) => a + b, 0) / measured.length) * 10) / 10,
    maxSubrequests: Math.max(...measured),
  };
}

function table(results: Result[]): string {
  const rows = [
    ["groups", "runs to cover once", "worst age (min)", "avg subreq/run", "max subreq/run", "IPR req/check", "refreshes/run"],
    ...results.map((r) =>
      [r.groups, r.runsToCover || `>${(SIM_HOURS * HOUR) / RUN_EVERY}`, r.worstAgeMin, r.avgSubrequests, r.maxSubrequests, r.perCheck, r.refreshPerRun].map(String),
    ),
  ];
  const widths = rows[0]!.map((_, c) => Math.max(...rows.map((row) => String(row[c]).length)));
  return rows.map((row) => row.map((cell, c) => String(cell).padStart(widths[c]!)).join(" | ")).join("\n");
}

describe("capacity", () => {
  it("simulates 50, 200 and 500 query groups and finds the 15-minute limit", { timeout: 300_000 }, async () => {
    const results = [];
    for (const n of [50, 200, 500]) results.push(await simulate(n));

    // Largest group count that still keeps every group's check ≤ 15 min old.
    let lo = 10;
    let hi = 200;
    const probes: Result[] = [];
    while (hi - lo > 2) {
      const mid = Math.floor((lo + hi) / 2);
      const r = await simulate(mid);
      probes.push(r);
      if (r.worstAgeMin <= CHECK_INTERVAL_MIN) lo = mid;
      else hi = mid;
    }
    // 2 watches per user, 30 % of queries shared: distinct groups = users × 2 × 0.7.
    const users = Math.floor(lo / (2 * 0.7));

    console.log(
      [
        `\nCapacity (cron every 5 min, budget ${SUBREQUEST_BUDGET}, ${SIM_HOURS} h simulated, measured after ${WARMUP_HOURS} h):`,
        table(results),
        "\nLimit search:",
        table(probes.sort((a, b) => a.groups - b.groups)),
        `\nMax groups with worst-case age ≤ ${CHECK_INTERVAL_MIN} min: ~${lo} → ~${users} active users (2 watches each, 30 % shared).`,
      ].join("\n"),
    );

    expect(results[0]!.worstAgeMin).toBeLessThanOrEqual(results[2]!.worstAgeMin);
    expect(lo).toBeGreaterThan(10);
  });
});
