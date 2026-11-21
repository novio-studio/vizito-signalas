import { describe, expect, it } from "vitest";
import { oldestGroupAge, runChecks, SUBREQUEST_BUDGET } from "../src/check/run";
import { CHECK_INTERVAL_MIN } from "../src/check/time";
import { createWatch, ensureUser } from "../src/db/watches";
import type { Env } from "../src/env";
import { createTestDb } from "./d1";

/**
 * Capacity simulation: N distinct query groups against a fake portal, cron every 5 minutes.
 * 60 % of the groups watch one institution (1–2 services), 40 % any institution in the
 * municipality (4–8 institution × service groups). Each time a query is fetched, with 30 %
 * probability one of its groups changes (slot count, or earliest time earlier/later); ~70 % of
 * checks therefore see an unchanged summary.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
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
  earliest: number;
  count: number;
}

class FakePortal {
  /** Groups per query (keyed by professionCode). */
  queries = new Map<number, Entry[]>();
  entries = new Map<string, Entry>();
  now = START;
  subrequests = 0;

  constructor(readonly random: () => number) {}

  add(profession: number, entries: Entry[]) {
    this.queries.set(profession, entries);
    for (const e of entries) this.entries.set(`${e.org}:${e.service}`, e);
  }

  private mutate(entries: Entry[]) {
    if (this.random() >= CHANGE_PROBABILITY) return;
    const e = entries[Math.floor(this.random() * entries.length)]!;
    const r = this.random();
    if (r < 0.5) e.count = Math.max(1, e.count + (this.random() < 0.5 ? -1 : 1));
    else if (r < 0.75) e.earliest = Math.max(this.now + HOUR, e.earliest - Math.ceil(this.random() * 48) * HOUR);
    else e.earliest += Math.ceil(this.random() * 48) * HOUR;
  }

  fetch: typeof fetch = async (input) => {
    this.subrequests++;
    const url = new URL(String(input));
    if (url.hostname === "api.telegram.org") return Response.json({ ok: true, result: {} });
    const q = url.searchParams;
    // Slots never in the past.
    for (const e of this.entries.values()) if (e.earliest < this.now + HOUR) e.earliest = this.now + HOUR + 24 * HOUR;
    switch (url.pathname) {
      case "/api/searches/appointments/times": {
        const entries = this.queries.get(Number(q.get("professionCode")))!;
        this.mutate(entries);
        return Response.json({
          data: entries.map((e) => ({
            practitionerId: null,
            healthcareServiceId: e.service,
            healthcareServiceName: "Konsultacija",
            fundType: { type: "N" },
            referralNeed: { type: "T" },
            organizationId: e.org,
            organizationName: "Klinika " + e.org,
            earliestTime: e.earliest,
            periodTimesCount: e.count,
            appointmentMethodId: 1,
          })),
        });
      }
      case "/api/appointments/dates/public": {
        const e = this.entries.get(`${q.get("organizationId")}:${q.get("healthCareServiceId")}`)!;
        const day = e.earliest - (e.earliest % (24 * HOUR));
        return Response.json([{ appointmentDate: day }, { appointmentDate: day + 24 * HOUR }]);
      }
      case "/api/appointments/public": {
        const e = this.entries.get(`${q.get("organizationId")}:${q.get("healthCareServiceId")}`)!;
        const date = Number(q.get("date"));
        const times = date <= e.earliest && e.earliest < date + 24 * HOUR ? [e.earliest, e.earliest + HOUR] : [date + 9 * HOUR, date + 10 * HOUR];
        return Response.json({ data: times.map((t) => ({ id: `${e.org}-${e.service}-${t}`, date: t, specialist: { id: 7, fullName: "Ona Onaitė" } })) });
      }
    }
    return new Response("not found", { status: 404 });
  };
}

interface Result {
  groups: number;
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
      earliest: START + Math.ceil(random() * 20 * 24) * HOUR,
      count: 1 + Math.floor(random() * 20),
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
  const measured: number[] = [];
  const totalRuns = (SIM_HOURS * HOUR) / RUN_EVERY;
  for (let r = 0; r < totalRuns; r++) {
    const now = START + r * RUN_EVERY;
    portal.now = now;
    const age = (await oldestGroupAge(db, now)) ?? 0;
    const report = await runChecks(env, { fetch: portal.fetch, now, log: () => {}, sleep: async () => {} });
    expect(report.subrequests).toBeLessThanOrEqual(SUBREQUEST_BUDGET + 1);
    if (!runsToCover) {
      const unchecked = await db
        .prepare(`SELECT COUNT(DISTINCT w.query_key) AS n FROM watches w LEFT JOIN search_runs s USING (query_key) WHERE w.status = 'active' AND s.last_run_at IS NULL`)
        .first<{ n: number }>();
      if (unchecked!.n === 0) runsToCover = r + 1;
    }
    if (now - START >= WARMUP_HOURS * HOUR) {
      worstAge = Math.max(worstAge, age);
      measured.push(report.subrequests);
    }
  }
  return {
    groups,
    runsToCover,
    worstAgeMin: Math.round(worstAge / MIN),
    avgSubrequests: Math.round((measured.reduce((a, b) => a + b, 0) / measured.length) * 10) / 10,
    maxSubrequests: Math.max(...measured),
  };
}

function table(results: Result[]): string {
  const rows = [
    ["groups", "runs to cover once", "worst age (min)", "avg subreq/run", "max subreq/run"],
    ...results.map((r) => [r.groups, r.runsToCover || `>${(SIM_HOURS * HOUR) / RUN_EVERY}`, r.worstAgeMin, r.avgSubrequests, r.maxSubrequests].map(String)),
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
