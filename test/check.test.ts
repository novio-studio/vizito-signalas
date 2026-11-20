import { beforeEach, describe, expect, it } from "vitest";
import { queryKey, type WatchCriteria } from "../src/check/criteria";
import { GROUP_START_COST, MAX_NOTIFICATIONS_PER_WATCH, runChecks, SUBREQUEST_BUDGET } from "../src/check/run";
import { vilniusEndOfDay } from "../src/check/time";
import { createWatch, ensureUser, MAX_ACTIVE_WATCHES, setWatchStatus, WatchLimitError } from "../src/db/watches";
import type { Env } from "../src/env";
import { createTestDb } from "./d1";

const NOW = Date.parse("2026-11-20T12:00:00+02:00");
const ORG = 1000097423;
const ADMIN = 111;
const USER = 222;
const TOKEN = "123:test-token";

/** Epoch ms for a Europe/Vilnius wall-clock time in winter (UTC+2). */
const lt = (local: string) => Date.parse(local + ":00+02:00");

const DERMA: WatchCriteria = { municipalityId: 6, organizationId: ORG, professionCode: 221210, paymentType: 0, referralNeedType: 0 };
const JONAITIS: WatchCriteria = { municipalityId: 6, organizationId: ORG, specialistId: 9000000001, paymentType: 0, referralNeedType: 0 };

interface Group {
  serviceId: number;
  name: string;
  earliest: number;
  practitionerId?: number | null;
}
interface Slot {
  id: number;
  date: number;
  doctorId?: number;
  doctor?: string;
}

/** Programmable fake of IPR + Telegram. Records every request. */
class FakeNet {
  calls: { url: URL; body?: any }[] = [];
  summary: (q: URLSearchParams) => Group[] = () => [];
  calendar: (q: URLSearchParams) => number[] = () => [];
  slots: (q: URLSearchParams) => Slot[] = () => [];
  iprStatus = 200;
  telegramOk = true;

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    this.calls.push({ url, body });
    if (url.hostname === "api.telegram.org") {
      return this.telegramOk
        ? Response.json({ ok: true, result: {} })
        : Response.json({ ok: false, description: "Bad Gateway" }, { status: 502 });
    }
    if (this.iprStatus !== 200) return new Response("err", { status: this.iprStatus });
    const q = url.searchParams;
    switch (url.pathname) {
      case "/api/searches/appointments/times":
        return Response.json({
          data: this.summary(q).map((g) => ({
            practitionerId: g.practitionerId ?? null,
            healthcareServiceId: g.serviceId,
            healthcareServiceName: g.name,
            fundType: { type: "N" },
            referralNeed: { type: "T" },
            organizationId: ORG,
            organizationName: "Kauno klinikos",
            earliestTime: g.earliest,
            periodTimesCount: 3,
            appointmentMethodId: 1,
          })),
          links: { next: "x" },
          meta: {},
        });
      case "/api/appointments/dates/public":
        return Response.json(this.calendar(q).map((appointmentDate) => ({ appointmentDate })));
      case "/api/appointments/public":
        return Response.json({
          data: this.slots(q).map((s) => ({
            id: s.id,
            date: s.date,
            specialist: { id: s.doctorId ?? 9000000001, fullName: s.doctor ?? "Jonas Jonaitis" },
          })),
        });
    }
    return new Response("not found", { status: 404 });
  };

  count = (path: string) => this.calls.filter((c) => c.url.pathname === path).length;
  get summaryCalls() {
    return this.calls.filter((c) => c.url.pathname === "/api/searches/appointments/times");
  }
  get messages() {
    return this.calls.filter((c) => c.url.hostname === "api.telegram.org").map((c) => c.body);
  }
  reset() {
    this.calls = [];
  }
}

let db: D1Database;
let env: Env;
let net: FakeNet;
const run = (opts: { now?: number; budget?: number } = {}) =>
  runChecks(env, { fetch: net.fetch, now: opts.now ?? NOW, budget: opts.budget, log: () => {} });
const row = <T>(sql: string, ...args: unknown[]) => db.prepare(sql).bind(...args).first<T>();

beforeEach(async () => {
  db = createTestDb();
  env = { DB: db, TELEGRAM_BOT_TOKEN: TOKEN, ADMIN_CHAT_ID: String(ADMIN) };
  net = new FakeNet();
  await ensureUser(db, ADMIN, true, NOW);
  await ensureUser(db, USER, false, NOW);
});

/** A single adult derma group whose calendar has one day with the given slots. */
function oneDay(day: string, slots: Slot[], name = "Dermatovenerologija (Bendroji) II lygis") {
  net.summary = () => [{ serviceId: 145, name, earliest: slots[0]?.date ?? lt(day + "T08:00") }];
  net.calendar = () => [lt(day + "T00:00")];
  net.slots = () => slots;
}

describe("checking flow", () => {
  it("empty summary is a success with no messages", async () => {
    const id = await createWatch(db, { chatId: USER, criteria: DERMA, untilDate: "2027-03-15" }, NOW);
    const report = await run();
    expect(report).toMatchObject({ groupsChecked: 1, notificationsSent: 0, subrequests: 1 });
    expect(net.messages).toHaveLength(0);
    expect(await row("SELECT last_status, earliest_time FROM search_runs")).toEqual({ last_status: "ok", earliest_time: null });
    expect(await row("SELECT last_status, last_checked_at FROM watches WHERE id = ?", id)).toEqual({ last_status: "ok", last_checked_at: NOW });
  });

  it("matching visit sends exactly one message with the IPR button", async () => {
    const id = await createWatch(db, { chatId: USER, criteria: DERMA, untilDate: "2027-03-15" }, NOW);
    oneDay("2026-12-01", [{ id: 9001, date: lt("2026-12-01T09:40"), doctorId: 555, doctor: "Ona Onaitė" }]);
    const report = await run();
    expect(report.notificationsSent).toBe(1);
    expect(net.messages).toHaveLength(1);
    const msg = net.messages[0];
    expect(msg.chat_id).toBe(USER);
    expect(msg.text).toBe("Atsirado laisvas laikas\n2026-12-01 09:40\nOna Onaitė\nDermatovenerologija (Bendroji) II lygis\nKauno klinikos");
    expect(msg.reply_markup.inline_keyboard[0][0]).toEqual({
      text: "Atidaryti IPR",
      url: "https://ipr.esveikata.lt/appointment/9001?healthCareService=145&practitionerId=555",
    });
    expect(await row("SELECT appointment_id FROM notified WHERE watch_id = ?", id)).toEqual({ appointment_id: "9001" });
    // Calendar uses group-derived filters and starts at the group's earliest time.
    const cal = net.calls.find((c) => c.url.pathname === "/api/appointments/dates/public")!.url.searchParams;
    expect(Object.fromEntries(cal)).toMatchObject({ paymentType: "1", referralNeedType: "1", healthCareServiceId: "145", leftBound: String(lt("2026-12-01T09:40")) });
  });

  it("ignores children's services unless the watch asks for them", async () => {
    await createWatch(db, { chatId: USER, criteria: DERMA, untilDate: null }, NOW);
    oneDay("2026-12-01", [{ id: 1, date: lt("2026-12-01T10:00") }], "Dermatovenerologija (Vaikams)");
    await run();
    expect(net.messages).toHaveLength(0);
    expect(net.count("/api/appointments/dates/public")).toBe(0);

    await createWatch(db, { chatId: ADMIN, criteria: { ...DERMA, includeChildren: true }, untilDate: null }, NOW);
    net.reset();
    await run({ now: NOW + 1 });
    expect(net.messages.map((m) => m.chat_id)).toEqual([ADMIN]);
  });

  it("treats 2027-03-15 as inclusive in Europe/Vilnius", async () => {
    await createWatch(db, { chatId: USER, criteria: DERMA, untilDate: "2027-03-15" }, NOW);
    oneDay("2027-03-15", [
      { id: 1, date: lt("2027-03-15T23:30") },
      { id: 2, date: lt("2026-12-16T00:10") }, // 22:10 UTC on 12-15: the old UTC bound wrongly included it
    ]);
    await run();
    expect(net.messages).toHaveLength(1);
    expect(net.messages[0].text).toContain("2027-03-15 23:30");
    const cal = net.calls.find((c) => c.url.pathname === "/api/appointments/dates/public")!.url.searchParams;
    expect(Number(cal.get("rightBound"))).toBe(lt("2026-12-16T00:00") - 1);
    expect(vilniusEndOfDay("2027-03-15")).toBeLessThan(Date.parse("2027-03-15T23:59:59.999Z"));
    expect(vilniusEndOfDay("2026-07-15")).toBe(Date.parse("2026-07-16T00:00:00+03:00") - 1);
  });

  it("does not call the calendar when the earliest time is after every until date", async () => {
    await createWatch(db, { chatId: USER, criteria: DERMA, untilDate: "2027-03-15" }, NOW);
    oneDay("2026-12-16", [{ id: 1, date: lt("2026-12-16T00:10") }]);
    await run();
    expect(net.count("/api/appointments/dates/public")).toBe(0);
    expect(net.messages).toHaveLength(0);
  });

  it("fetches slots only for the earliest 2 calendar dates", async () => {
    await createWatch(db, { chatId: USER, criteria: DERMA, untilDate: null }, NOW);
    net.summary = () => [{ serviceId: 145, name: "Derma", earliest: lt("2026-12-01T08:00") }];
    net.calendar = () => [lt("2026-12-03T00:00"), lt("2026-12-01T00:00"), lt("2026-12-02T00:00")];
    net.slots = (q) => [{ id: Number(q.get("date")), date: Number(q.get("date")) + 9 * 3600_000 }];
    await run();
    const days = net.calls.filter((c) => c.url.pathname === "/api/appointments/public").map((c) => Number(c.url.searchParams.get("date")));
    expect(days).toEqual([lt("2026-12-01T00:00"), lt("2026-12-02T00:00")]);
    const cal = net.calls.find((c) => c.url.pathname === "/api/appointments/dates/public")!.url.searchParams;
    expect(Number(cal.get("rightBound"))).toBe(lt("2026-12-01T08:00") + 31 * 86_400_000 - 1);
  });

  it(`sends at most ${MAX_NOTIFICATIONS_PER_WATCH} earliest new appointments per run`, async () => {
    await createWatch(db, { chatId: USER, criteria: DERMA, untilDate: null }, NOW);
    oneDay("2026-12-01", [8, 9, 10, 11, 12, 13, 14].reverse().map((h) => ({ id: h, date: lt(`2026-12-01T${String(h).padStart(2, "0")}:00`) })));
    await run();
    expect(net.messages.map((m) => m.text.split("\n")[1])).toEqual(["08", "09", "10", "11", "12"].map((h) => `2026-12-01 ${h}:00`));
    net.reset();
    await run({ now: NOW + 1 });
    expect(net.messages).toHaveLength(2);
  });

  it("does not repeat the same visit on the next run", async () => {
    await createWatch(db, { chatId: USER, criteria: DERMA, untilDate: null }, NOW);
    oneDay("2026-12-01", [{ id: 77, date: lt("2026-12-01T10:00") }]);
    await run();
    net.reset();
    const report = await run({ now: NOW + 15 * 60_000 });
    expect(report.notificationsSent).toBe(0);
    expect(net.messages).toHaveLength(0);
  });

  it("IPR 500: no message, error recorded", async () => {
    const id = await createWatch(db, { chatId: USER, criteria: DERMA, untilDate: null }, NOW);
    net.iprStatus = 500;
    await run();
    expect(net.messages).toHaveLength(0);
    expect(await row("SELECT last_status, consecutive_failures, backoff_until FROM search_runs")).toEqual({
      last_status: "ipr_http",
      consecutive_failures: 1,
      backoff_until: null,
    });
    expect(await row("SELECT last_status, last_error FROM watches WHERE id = ?", id)).toEqual({ last_status: "ipr_http", last_error: "IPR returned HTTP 500" });
  });

  it("IPR 429 backs off the query for 30 minutes", async () => {
    await createWatch(db, { chatId: USER, criteria: DERMA, untilDate: null }, NOW);
    net.iprStatus = 429;
    await run();
    net.reset();
    net.iprStatus = 200;
    expect(await run({ now: NOW + 15 * 60_000 })).toMatchObject({ groupsChecked: 0, groupsDeferred: 1, subrequests: 0 });
    expect(await run({ now: NOW + 31 * 60_000 })).toMatchObject({ groupsChecked: 1 });
  });

  it("alerts the admin once after 4 consecutive failures, again only after recovery", async () => {
    await createWatch(db, { chatId: USER, criteria: DERMA, untilDate: null }, NOW);
    net.iprStatus = 500;
    for (let i = 0; i < 6; i++) await run({ now: NOW + i * 15 * 60_000 });
    expect(net.messages.map((m) => m.chat_id)).toEqual([String(ADMIN)]);
    expect(net.messages[0].text).toContain("4 kartus");
    net.iprStatus = 200;
    await run({ now: NOW + 7 * 15 * 60_000 });
    net.iprStatus = 500;
    for (let i = 8; i < 12; i++) await run({ now: NOW + i * 15 * 60_000 });
    expect(net.messages).toHaveLength(2);
  });

  it("Telegram failure: not marked notified, retried next run", async () => {
    const id = await createWatch(db, { chatId: USER, criteria: DERMA, untilDate: null }, NOW);
    oneDay("2026-12-01", [{ id: 5, date: lt("2026-12-01T10:00") }]);
    net.telegramOk = false;
    expect((await run()).notificationsSent).toBe(0);
    expect(await row("SELECT COUNT(*) AS n FROM notified")).toEqual({ n: 0 });
    expect(await row("SELECT last_status FROM watches WHERE id = ?", id)).toEqual({ last_status: "telegram_failed" });

    net.telegramOk = true;
    net.reset();
    expect((await run({ now: NOW + 15 * 60_000 })).notificationsSent).toBe(1);
    expect(await row("SELECT appointment_id FROM notified WHERE watch_id = ?", id)).toEqual({ appointment_id: "5" });
    expect(await row("SELECT last_status FROM watches WHERE id = ?", id)).toEqual({ last_status: "ok" });
  });

  it("two watches with the same query share one IPR summary call", async () => {
    await createWatch(db, { chatId: USER, criteria: DERMA, untilDate: "2027-03-15" }, NOW);
    await createWatch(db, { chatId: ADMIN, criteria: { ...DERMA }, untilDate: null }, NOW);
    oneDay("2026-12-20", [{ id: 3, date: lt("2026-12-20T10:00") }]);
    await run();
    expect(net.summaryCalls).toHaveLength(1);
    // until_date is applied after the shared search: only the open-ended watch gets 12-20.
    expect(net.messages.map((m) => m.chat_id)).toEqual([ADMIN]);
  });

  it("specialist watch keeps only that practitioner's slots", async () => {
    await createWatch(db, { chatId: USER, criteria: JONAITIS, untilDate: null }, NOW);
    oneDay("2026-12-01", [
      { id: 1, date: lt("2026-12-01T10:00"), doctorId: 9000000001 },
      { id: 2, date: lt("2026-12-01T11:00"), doctorId: 42, doctor: "Kitas" },
    ]);
    await run();
    expect(net.summaryCalls[0]!.url.searchParams.get("specialistId")).toBe("9000000001");
    expect(net.calls.find((c) => c.url.pathname === "/api/appointments/dates/public")!.url.searchParams.get("practitionerId")).toBe("9000000001");
    expect(net.messages).toHaveLength(1);
    expect(net.messages[0].text).toContain("Jonas Jonaitis");
  });

  it("stops starting groups at the subrequest budget; deferred groups go first next run", async () => {
    expect(SUBREQUEST_BUDGET).toBe(40);
    const keys: string[] = [];
    for (let i = 0; i < 12; i++) {
      const criteria = { ...JONAITIS, specialistId: 1000 + i };
      await createWatch(db, { chatId: ADMIN, criteria, untilDate: null }, NOW);
      keys.push(await queryKey(criteria));
    }
    // Each group costs 4: summary + calendar + 1 day + 1 Telegram message.
    net.summary = () => [{ serviceId: 1, name: "Konsultacija", earliest: lt("2026-12-01T10:00") }];
    net.calendar = () => [lt("2026-12-01T00:00")];
    net.slots = (q) => [{ id: Number(q.get("practitionerId")), date: lt("2026-12-01T10:00"), doctorId: Number(q.get("practitionerId")) }];

    const first = await run();
    expect(first).toMatchObject({ groupsChecked: 10, groupsDeferred: 2, subrequests: 40, notificationsSent: 10 });
    expect(GROUP_START_COST).toBe(4);
    const started = net.summaryCalls.map((c) => c.url.searchParams.get("specialistId"));
    expect(started).toEqual(Array.from({ length: 10 }, (_, i) => String(1000 + i)));

    net.reset();
    await run({ now: NOW + 15 * 60_000 });
    expect(net.summaryCalls.slice(0, 2).map((c) => c.url.searchParams.get("specialistId"))).toEqual(["1010", "1011"]);
    expect(await row("SELECT COUNT(*) AS n FROM search_runs WHERE last_run_at IS NOT NULL")).toEqual({ n: 12 });
  });

  it("does nothing when checks_paused = '1'", async () => {
    await createWatch(db, { chatId: USER, criteria: DERMA, untilDate: null }, NOW);
    await db.prepare("INSERT INTO settings (key, value) VALUES ('checks_paused', '1')").run();
    expect(await run()).toMatchObject({ skipped: "paused", subrequests: 0 });
    expect(net.calls).toHaveLength(0);
  });

  it("does not overlap with a run still holding the lock", async () => {
    await createWatch(db, { chatId: USER, criteria: DERMA, untilDate: null }, NOW);
    await db.prepare("INSERT INTO settings (key, value) VALUES ('check_lock', ?)").bind(String(NOW - 60_000)).run();
    expect(await run()).toMatchObject({ skipped: "locked" });
    expect((await run({ now: NOW + 11 * 60_000 })).skipped).toBeUndefined();
  });
});

describe("watch service", () => {
  it(`limits non-admins to ${MAX_ACTIVE_WATCHES} active watches`, async () => {
    const ids = [];
    for (let i = 0; i < MAX_ACTIVE_WATCHES; i++) ids.push(await createWatch(db, { chatId: USER, criteria: DERMA, untilDate: null }, NOW));
    await expect(createWatch(db, { chatId: USER, criteria: DERMA, untilDate: null }, NOW)).rejects.toBeInstanceOf(WatchLimitError);
    await setWatchStatus(db, USER, ids[0]!, "paused");
    const extra = await createWatch(db, { chatId: USER, criteria: DERMA, untilDate: null }, NOW);
    await expect(setWatchStatus(db, USER, ids[0]!, "active")).rejects.toBeInstanceOf(WatchLimitError);
    expect(extra).toBeGreaterThan(0);
    for (let i = 0; i < 5; i++) await createWatch(db, { chatId: ADMIN, criteria: DERMA, untilDate: null }, NOW);
  });

  it("query_key ignores non-query fields and is order-independent", async () => {
    const a = await queryKey(DERMA);
    expect(await queryKey({ referralNeedType: 0, paymentType: 0, professionCode: 221210, organizationId: ORG, municipalityId: 6 })).toBe(a);
    expect(await queryKey({ ...DERMA, includeChildren: true })).toBe(a);
    expect(await queryKey({ municipalityId: 6, organizationId: ORG, professionCode: 221210 })).toBe(a);
    expect(await queryKey(JONAITIS)).not.toBe(a);
  });
});
