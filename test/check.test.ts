import { beforeEach, describe, expect, it } from "vitest";
import { queryKey, type WatchCriteria } from "../src/check/criteria";
import { digestMessage, escapeHtml, lithuanianDay, shortOrganization, titleCaseName, type DigestSlot } from "../src/check/digest";
import { limitConcurrency } from "../src/budget";
import { runAdminCommand } from "../src/bot/admin";
import { ALERT_RESERVE, GROUP_START_COST, MAX_SLOTS_PER_DIGEST, runChecks, SUBREQUEST_BUDGET } from "../src/check/run";
import { rollupSlotHistory } from "../src/check/history";
import { DAY_MS, vilniusEndOfDay } from "../src/check/time";
import { createWatch, ensureUser, findDuplicateWatch, MAX_ACTIVE_WATCHES, pruneExpired, setNotifyAny, setWatchStatus, WatchLimitError } from "../src/db/watches";
import type { Env } from "../src/env";
import { forgetSlot } from "../src/dev/forget";
import { setSimulatedFailure } from "../src/dev/simulate";
import { createTestDb } from "./d1";

const NOW = Date.parse("2026-11-20T12:00:00+02:00");
const MIN = 60_000;
const ORG = 1000097423;
const ADMIN = 111;
const USER = 222;
const TOKEN = "123:test-token";

/** Epoch ms for a Europe/Vilnius wall-clock time in winter (UTC+2). */
const lt = (local: string) => Date.parse(local + ":00+02:00");

const CARDIO: WatchCriteria = { municipalityId: 6, organizationId: ORG, professionCode: 221221, paymentType: 0, referralNeedType: 0 };
const JONAITIS: WatchCriteria = { municipalityId: 6, organizationId: ORG, specialistId: 9000000001, paymentType: 0, referralNeedType: 0 };

interface Slot {
  id: number;
  date: number;
  doctorId?: number;
  doctor?: string;
  /** Slot-level names; IPR leaves `type` null there. */
  fundName?: string;
  referralName?: string;
}
interface Group {
  serviceId: number;
  name: string;
  slots: Slot[];
  practitionerId?: number | null;
  /** Summary fundType.type, default "N" (Ligonių kasos). */
  fund?: string;
  /** Summary referralNeed.type, default "T" (Su siuntimu). */
  referral?: string;
}

const vilniusDay = (ms: number) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Vilnius" }).format(ms);

/**
 * Programmable fake of IPR + Telegram, driven by one list of slots per summary group, so the summary
 * (whole window or a service × range), the calendar and the day lists always agree. Records every request.
 */
class FakeNet {
  calls: { url: URL; body?: any }[] = [];
  groups: Group[] = [];
  iprStatus = 200;
  telegramOk = true;

  private inBounds(q: URLSearchParams, t: number): boolean {
    const left = q.get("leftBound");
    const right = q.get("rightBound");
    return (left === null || t >= Number(left)) && (right === null || t <= Number(right));
  }

  /** The group's slots the query can see: a doctor search only sees that doctor's slots. */
  private slotsOf(g: Group | undefined, q: URLSearchParams): Slot[] {
    const doctor = q.get("specialistId") ?? q.get("practitionerId");
    return (g?.slots ?? []).filter((s) => this.inBounds(q, s.date) && (doctor === null || String(s.doctorId ?? 9000000001) === doctor));
  }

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
      case "/api/searches/appointments/times": {
        const service = q.get("healthcareServiceId");
        const data = this.groups
          .filter((g) => service === null || String(g.serviceId) === service)
          .map((g) => ({ g, slots: this.slotsOf(g, q) }))
          .filter(({ slots }) => slots.length > 0)
          .map(({ g, slots }) => ({
            practitionerId: g.practitionerId ?? null,
            healthcareServiceId: g.serviceId,
            healthcareServiceName: g.name,
            fundType: { type: g.fund ?? "N", name: null },
            referralNeed: { type: g.referral ?? "T", name: null },
            organizationId: ORG,
            organizationName: "Kauno klinikos",
            earliestTime: Math.min(...slots.map((s) => s.date)),
            periodTimesCount: slots.length,
            appointmentMethodId: 1,
          }));
        return Response.json({ data, links: { next: "x" }, meta: {} });
      }
      case "/api/appointments/dates/public": {
        const g = this.groups.find((x) => String(x.serviceId) === q.get("healthCareServiceId"));
        const days = [...new Set(this.slotsOf(g, q).map((s) => vilniusDay(s.date)))];
        return Response.json(days.map((d) => ({ appointmentDate: lt(d + "T00:00") })));
      }
      case "/api/appointments/public": {
        const g = this.groups.find((x) => String(x.serviceId) === q.get("healthCareServiceId"));
        const day = vilniusDay(Number(q.get("date")));
        return Response.json({
          data: this.slotsOf(g, q)
            .filter((s) => vilniusDay(s.date) === day)
            .map((s) => ({
              id: s.id,
              date: s.date,
              specialist: { id: s.doctorId ?? 9000000001, fullName: s.doctor ?? "Jonas Jonaitis" },
              ...(s.fundName !== undefined && { fundType: { type: null, name: s.fundName, isEnabled: null } }),
              ...(s.referralName !== undefined && { referralNeed: { type: null, name: s.referralName, isEnabled: null } }),
            })),
        });
      }
    }
    return new Response("not found", { status: 404 });
  };

  count = (path: string) => this.calls.filter((c) => c.url.pathname === path).length;
  get summaryCalls() {
    return this.calls.filter((c) => c.url.pathname === "/api/searches/appointments/times");
  }
  get dayCalls() {
    return this.calls.filter((c) => c.url.pathname === "/api/appointments/public").map((c) => vilniusDay(Number(c.url.searchParams.get("date"))));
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

/** A single adult cardiology group with the given slots. */
function oneDay(_day: string, slots: Slot[], name = "Kardiologija (Bendroji) II lygis") {
  net.groups = [{ serviceId: 145, name, slots }];
}
/** One group "Kardio" with these slots. */
const kardio = (slots: Slot[], extra: Partial<Group> = {}) => (net.groups = [{ serviceId: 145, name: "Kardio", slots, ...extra }]);

describe("checking flow", () => {
  it("empty summary is a success with no messages", async () => {
    const id = await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: "2027-03-15" }, NOW);
    const report = await run();
    expect(report).toMatchObject({ groupsChecked: 1, notificationsSent: 0, subrequests: 1 });
    expect(net.messages).toHaveLength(0);
    expect(await row("SELECT last_status, earliest_time FROM search_runs")).toEqual({ last_status: "ok", earliest_time: null });
    expect(await row("SELECT last_status, last_checked_at FROM watches WHERE id = ?", id)).toEqual({ last_status: "ok", last_checked_at: NOW });
  });

  it("matching visit sends exactly one digest with a registration button", async () => {
    const id = await createWatch(db, { chatId: USER, criteria: { ...CARDIO, label: "Kardiologas" }, untilDate: "2027-03-15" }, NOW);
    oneDay("2026-12-01", [{ id: 9001, date: lt("2026-12-01T09:40"), doctorId: 555, doctor: "ONA ONAITĖ" }]);
    const report = await run();
    expect(report.notificationsSent).toBe(1);
    expect(net.messages).toHaveLength(1);
    const msg = net.messages[0];
    expect(msg.chat_id).toBe(USER);
    expect(msg.text).toBe(
      "🔔 Atsirado laisvų laikų\nKardiologas · Kauno klinikos\n\n🗓️ 2026 m. gruodžio 1 d., antradienis\n<b>09:40</b> – Ona Onaitė\n<i>Kardiologija (Bendroji) II lygis · reikia siuntimo</i>\n\nRegistracija vyksta e.sveikata.lt (reikės prisijungti).",
    );
    expect(msg.parse_mode).toBe("HTML");
    expect(msg.text).not.toMatch(/IPR/i);
    expect(msg.reply_markup.inline_keyboard).toEqual([
      [{ text: "Registruotis 09:40", url: "https://ipr.esveikata.lt/appointment/9001?healthCareService=145&practitionerId=555" }],
      [{ text: "Netinka – ieškoti toliau", callback_data: `m:${id}` }],
      [{ text: "✅ Užsiregistravau", callback_data: `b:${id}` }],
    ]);
    expect(await row("SELECT appointment_id FROM notified WHERE watch_id = ?", id)).toEqual({ appointment_id: "9001" });
    expect(await row("SELECT frontier_at FROM watches WHERE id = ?", id)).toEqual({ frontier_at: new Date(lt("2026-12-01T09:40")).toISOString() });
    // The calendar uses entry-derived filters and covers the whole window, from now.
    const cal = net.calls.find((c) => c.url.pathname === "/api/appointments/dates/public")!.url.searchParams;
    expect(Object.fromEntries(cal)).toMatchObject({ paymentType: "1", referralNeedType: "1", healthCareServiceId: "145", leftBound: String(NOW) });
  });

  it("ignores children's services unless the watch asks for them", async () => {
    await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    oneDay("2026-12-01", [{ id: 1, date: lt("2026-12-01T10:00") }], "Kardiologija (Vaikams)");
    await run();
    expect(net.messages).toHaveLength(0);
    expect(net.count("/api/appointments/dates/public")).toBe(0);

    await createWatch(db, { chatId: ADMIN, criteria: { ...CARDIO, includeChildren: true }, untilDate: null }, NOW);
    net.reset();
    await run({ now: NOW + 1 });
    expect(net.messages.map((m) => m.chat_id)).toEqual([ADMIN]);
  });

  it("treats 2027-03-15 as inclusive in Europe/Vilnius", async () => {
    await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: "2027-03-15" }, NOW);
    oneDay("2027-03-15", [
      { id: 1, date: lt("2027-03-15T23:30") },
      { id: 2, date: lt("2027-03-16T00:10") }, // 22:10 UTC on 03-15: the old UTC bound wrongly included it
    ]);
    await run();
    expect(net.messages).toHaveLength(1);
    expect(net.messages[0].text).toContain("kovo 15 d.");
    expect(net.messages[0].text).toContain("<b>23:30</b> – ");
    expect(net.messages[0].text).not.toContain("00:10");
    const cal = net.calls.find((c) => c.url.pathname === "/api/appointments/dates/public")!.url.searchParams;
    expect(Number(cal.get("rightBound"))).toBe(lt("2027-03-16T00:00") - 1);
    expect(vilniusEndOfDay("2027-03-15")).toBeLessThan(Date.parse("2027-03-15T23:59:59.999Z"));
    expect(vilniusEndOfDay("2026-07-15")).toBe(Date.parse("2026-07-16T00:00:00+03:00") - 1);
  });

  it("does not call the calendar when the earliest time is after every until date", async () => {
    await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: "2027-03-15" }, NOW);
    oneDay("2027-03-16", [{ id: 1, date: lt("2027-03-16T00:10") }]);
    await run();
    expect(net.count("/api/appointments/dates/public")).toBe(0);
    expect(net.messages).toHaveLength(0);
  });

  it("a new watch's first look fetches the earliest 2 days; later days are not fetched once the frontier is before them", async () => {
    await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    kardio(["2026-12-03", "2026-12-01", "2026-12-02"].map((d, i) => ({ id: i + 1, date: lt(d + "T09:00") })));
    const report = await run();
    expect(net.dayCalls).toEqual(["2026-12-01", "2026-12-02"]);
    expect(report.daysRefreshed).toBeUndefined();
    expect(net.messages[0].text).not.toContain("gruodžio 3 d.");
    // Open-ended watch: the window ends OPEN_END_DAYS (365) days ahead.
    const cal = net.calls.find((c) => c.url.pathname === "/api/appointments/dates/public")!.url.searchParams;
    expect(Number(cal.get("rightBound"))).toBe(vilniusEndOfDay("2027-11-20"));
  });

  it(`one digest per run with the ${MAX_SLOTS_PER_DIGEST} earliest slots, grouped by date`, async () => {
    const id = await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    kardio([
      ...[12, 9, 8, 11].map((h) => ({ id: h, date: lt(`2026-12-01T${String(h).padStart(2, "0")}:00`), doctor: "RŪTA ČEPAITĖ-ŠEŠKĖ" })),
      ...[10, 9].map((h) => ({ id: 100 + h, date: lt(`2026-12-02T${String(h).padStart(2, "0")}:00`), doctor: h === 9 ? "ĖGLĖ ŪSAITĖ" : "JONAS ŽUKAS" })),
    ]);
    const report = await run();
    expect(report.notificationsSent).toBe(1);
    expect(net.messages).toHaveLength(1);
    const { text, reply_markup } = net.messages[0];
    expect(text.match(/^<b>\d\d:\d\d<\/b> – /gm)).toEqual(["08:00", "09:00", "11:00", "12:00", "09:00"].map((t) => `<b>${t}</b> – `));
    expect(text.match(/🗓️ .*/g)).toEqual(["🗓️ 2026 m. gruodžio 1 d., antradienis", "🗓️ 2026 m. gruodžio 2 d., trečiadienis"]);
    expect(text).toContain("<b>08:00</b> – Rūta Čepaitė-Šeškė\n<i>Kardio · reikia siuntimo</i>\n\n<b>09:00</b>");
    expect(text).toContain("<b>12:00</b> – Rūta Čepaitė-Šeškė\n<i>Kardio · reikia siuntimo</i>\n\n🗓️ 2026 m. gruodžio 2 d.");
    expect(text).not.toContain("10:00");
    expect(reply_markup.inline_keyboard.map((r: any[]) => (expect(r).toHaveLength(1), r[0].text))).toEqual([
      // Two dates: every button names its date, so equal times on different days need no surname.
      "Registruotis gruod. 1 d. 08:00",
      "Registruotis gruod. 1 d. 09:00",
      "Registruotis gruod. 1 d. 11:00",
      "Registruotis gruod. 1 d. 12:00",
      "Registruotis gruod. 2 d. 09:00",
      "Netinka – ieškoti toliau",
      "✅ Užsiregistravau",
    ]);
    expect(reply_markup.inline_keyboard[4][0].url).toBe("https://ipr.esveikata.lt/appointment/109?healthCareService=145&practitionerId=9000000001");
    expect(await row("SELECT COUNT(*) AS n FROM notified WHERE watch_id = ?", id)).toEqual({ n: 5 });
    expect(await row("SELECT frontier_at FROM watches WHERE id = ?", id)).toEqual({ frontier_at: new Date(lt("2026-12-02T09:00")).toISOString() });

    // Same data again: the remaining 10:00 slot is later than the frontier.
    net.reset();
    expect((await run({ now: NOW + 15 * 60_000 })).notificationsSent).toBe(0);
    expect(net.messages).toHaveLength(0);
  });

  it("frontier: a new earlier slot sends one digest, a new later slot sends none", async () => {
    const id = await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    const base = [{ id: 1, date: lt("2026-12-10T10:00") }];
    oneDay("2026-12-10", base);
    await run();
    expect(net.messages).toHaveLength(1);

    // Later slot appears: nothing.
    net.reset();
    oneDay("2026-12-10", [...base, { id: 2, date: lt("2026-12-10T11:00") }]);
    expect((await run({ now: NOW + 15 * 60_000 })).notificationsSent).toBe(0);
    expect(net.messages).toHaveLength(0);

    // Cancellation frees an earlier slot: one digest with just that slot.
    net.reset();
    kardio([{ id: 3, date: lt("2026-12-03T08:30") }, ...base, { id: 2, date: lt("2026-12-10T11:00") }]);
    expect((await run({ now: NOW + 30 * 60_000 })).notificationsSent).toBe(1);
    expect(net.messages).toHaveLength(1);
    expect(net.messages[0].text).toContain("<b>08:30</b> – ");
    expect(net.messages[0].text).not.toContain("10:00");
    expect(net.messages[0].reply_markup.inline_keyboard).toHaveLength(3);
    expect(await row("SELECT frontier_at FROM watches WHERE id = ?", id)).toEqual({ frontier_at: new Date(lt("2026-12-03T08:30")).toISOString() });
  });

  it("notify_mode 'any': a slot appearing later on an existing day is sent, a sent slot never again", async () => {
    const id = await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    const base = [{ id: 1, date: lt("2026-12-10T10:00") }];
    oneDay("2026-12-10", base);
    await run();
    expect(net.messages).toHaveLength(1);

    // "Netinka – ieškoti toliau": a later slot that the frontier rule would hold back is now sent, alone.
    expect(await setNotifyAny(db, USER, id, NOW + MIN)).toBe("switched");
    net.reset();
    oneDay("2026-12-10", [...base, { id: 2, date: lt("2026-12-10T11:00") }]);
    expect((await run({ now: NOW + 15 * 60_000 })).notificationsSent).toBe(1);
    expect(net.messages[0].text).toContain("<b>11:00</b> – ");
    expect(net.messages[0].text).not.toContain("10:00");

    // Same data again: both slots were sent before, nothing new.
    net.reset();
    expect((await run({ now: NOW + 30 * 60_000 })).notificationsSent).toBe(0);
    expect(net.messages).toHaveLength(0);
  });

  it("escapes HTML in every dynamic field", async () => {
    await createWatch(db, { chatId: USER, criteria: { ...CARDIO, label: "A&B <test>" }, untilDate: null }, NOW);
    oneDay("2026-12-01", [{ id: 1, date: lt("2026-12-01T10:00"), doctor: "ONA <B> & CO" }], "Kardio <script>&amp;</script>");
    await run();
    const { text, parse_mode } = net.messages[0];
    expect(parse_mode).toBe("HTML");
    expect(text).toContain("A&amp;B &lt;test&gt; · Kauno klinikos\n");
    expect(text).toContain("<b>10:00</b> – Ona &lt;b&gt; &amp; Co\n");
    expect(text).toContain("<i>Kardio &lt;script&gt;&amp;amp;&lt;/script&gt; · reikia siuntimo</i>");
    expect(text.replace(/<\/?[bi]>/g, "")).not.toMatch(/[<>]/);
    expect(escapeHtml("a & <b> > c")).toBe("a &amp; &lt;b&gt; &gt; c");
  });

  it("tags: slot-level names win, summary type codes are the fallback", async () => {
    await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    kardio(
      [
        { id: 1, date: lt("2026-12-01T08:00") }, // summary codes: M + T
        { id: 2, date: lt("2026-12-01T09:00"), fundName: "Ligonių kasos", referralName: "Su siuntimu" },
        { id: 3, date: lt("2026-12-01T10:00"), fundName: "Pacientas", referralName: "Be siuntimo" },
        { id: 4, date: lt("2026-12-01T11:00"), fundName: "Ligonių kasos", referralName: "Be siuntimo" },
      ],
      { fund: "M", referral: "T" },
    );
    await run();
    expect(net.messages[0].text.match(/<i>.*<\/i>/g)).toEqual([
      "<i>Kardio · reikia siuntimo · mokamas</i>",
      "<i>Kardio · reikia siuntimo</i>",
      "<i>Kardio · mokamas</i>",
      "<i>Kardio</i>",
    ]);
  });

  it("until_date is still respected together with the frontier", async () => {
    await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: "2027-03-15" }, NOW);
    kardio([
      { id: 1, date: lt("2027-03-14T09:00") },
      { id: 2, date: lt("2027-03-16T09:00") },
    ]);
    await run();
    expect(net.messages).toHaveLength(1);
    expect(net.messages[0].text).toContain("kovo 14 d.");
    expect(net.messages[0].text).not.toContain("kovo 16 d.");
  });

  it("does not repeat the same visit on the next run", async () => {
    await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    oneDay("2026-12-01", [{ id: 77, date: lt("2026-12-01T10:00") }]);
    await run();
    net.reset();
    const report = await run({ now: NOW + 15 * 60_000 });
    expect(report.notificationsSent).toBe(0);
    expect(net.messages).toHaveLength(0);
  });

  it("IPR 500: no message, error recorded", async () => {
    const id = await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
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
    await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    net.iprStatus = 429;
    await run();
    net.reset();
    net.iprStatus = 200;
    expect(await run({ now: NOW + 15 * 60_000 })).toMatchObject({ groupsChecked: 0, groupsDeferred: 1, subrequests: 0 });
    expect(await run({ now: NOW + 31 * 60_000 })).toMatchObject({ groupsChecked: 1 });
  });

  it("alerts the admin once after 4 consecutive failures, again only after recovery", async () => {
    await createWatch(db, { chatId: USER, criteria: { ...CARDIO, label: "Kardiologas", organizationName: "VšĮ „Kauno klinikos“" }, untilDate: null }, NOW);
    const admin = () => net.messages.filter((m) => m.chat_id === String(ADMIN)).map((m) => m.text as string);
    net.iprStatus = 500;
    for (let i = 0; i < 6; i++) await run({ now: NOW + i * 15 * MIN });
    expect(net.messages.every((m) => m.chat_id === String(ADMIN))).toBe(true);
    expect(admin()).toEqual(["⚠️ e.sveikata neatsako jau ~30 min. Paskutinė klaida: http_status 500.", expect.stringContaining("4 kartus")]);

    net.iprStatus = 200;
    await run({ now: NOW + 7 * 15 * MIN });
    expect(admin().slice(2)).toEqual(["✅ Vėl sėkmingai tikrinama: Kardiologas · Kauno klinikos", "✅ e.sveikata vėl atsako (neveikė ~105 min.)."]);
    await run({ now: NOW + 8 * 15 * MIN });
    expect(admin()).toHaveLength(4);

    net.iprStatus = 500;
    for (let i = 9; i < 13; i++) await run({ now: NOW + i * 15 * MIN });
    expect(admin().slice(4)).toEqual([expect.stringContaining("neatsako jau ~30 min."), expect.stringContaining("4 kartus")]);
  });

  it("outage alert: needs 3 runs in a row where every attempted search failed; runs that attempt nothing do not count", async () => {
    await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    await createWatch(db, { chatId: USER, criteria: JONAITIS, untilDate: null }, NOW);
    // Only the outage messages (the per-group alert fires here too).
    const admin = () => net.messages.map((m) => m.text as string).filter((t) => t.includes("e.sveikata"));
    // One group fails, the other answers: not an outage.
    const failCardio: typeof fetch = (input, init) =>
      new URL(String(input)).searchParams.get("professionCode") ? Promise.resolve(new Response("x", { status: 502 })) : net.fetch(input, init);
    for (let i = 0; i < 3; i++) await runChecks(env, { fetch: failCardio, now: NOW + i * 15 * MIN, log: () => {} });
    expect(admin()).toEqual([]);

    net.iprStatus = 503; // backs off 30 min: runs inside the backoff attempt nothing and leave the count alone
    const t0 = NOW + 3 * 15 * MIN;
    await run({ now: t0 });
    await run({ now: t0 + 5 * MIN });
    await run({ now: t0 + 31 * MIN });
    expect(admin()).toEqual([]);
    await run({ now: t0 + 62 * MIN });
    expect(admin()).toEqual(["⚠️ e.sveikata neatsako jau ~62 min. Paskutinė klaida: http_status 503."]);
    // Persisted in the database: later failing runs do not repeat it.
    await run({ now: t0 + 93 * MIN });
    expect(admin().filter((t) => t.startsWith("⚠️"))).toHaveLength(1);
  });

  it("outage alert names a failure without HTTP status by its type only", async () => {
    await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    const down: typeof fetch = (input, init) =>
      new URL(String(input)).hostname === "api.telegram.org" ? net.fetch(input, init) : Promise.reject(new TypeError("connection refused"));
    for (let i = 0; i < 3; i++) await runChecks(env, { fetch: down, now: NOW + i * 15 * MIN, log: () => {} });
    expect(net.messages.map((m) => m.text)).toEqual(["⚠️ e.sveikata neatsako jau ~30 min. Paskutinė klaida: network."]);
  });

  it("DEV_MODE failure simulation: no network call, every group every run, alerts and recovers at once", async () => {
    const id = await createWatch(db, { chatId: USER, criteria: { ...CARDIO, label: "Kardiologas", organizationName: "VšĮ „Kauno klinikos“" }, untilDate: null }, NOW);
    env.DEV_MODE = "1";
    await setSimulatedFailure(db, true);
    const admin = () => net.messages.filter((m) => m.chat_id === String(ADMIN)).map((m) => m.text as string);
    // Manual runs a minute apart: neither the 15-minute due rule nor the 503 backoff holds the group back.
    for (let i = 0; i < 4; i++) expect(await run({ now: NOW + i * MIN })).toMatchObject({ groupsChecked: 1, groupsDeferred: 0 });
    expect(net.calls.filter((c) => c.url.hostname !== "api.telegram.org")).toHaveLength(0);
    expect(await row("SELECT last_status, last_error FROM watches WHERE id = ?", id)).toEqual({ last_status: "ipr_http", last_error: "IPR returned HTTP 503" });
    expect(await row("SELECT consecutive_failures FROM search_runs")).toEqual({ consecutive_failures: 4 });
    expect(admin()).toEqual(["⚠️ e.sveikata neatsako jau ~2 min. Paskutinė klaida: http_status 503.", expect.stringContaining("4 kartus")]);

    await setSimulatedFailure(db, false);
    expect(await run({ now: NOW + 4 * MIN })).toMatchObject({ groupsChecked: 1 });
    expect(net.calls.some((c) => c.url.hostname !== "api.telegram.org")).toBe(true);
    expect(await row("SELECT consecutive_failures, alert_sent FROM search_runs")).toEqual({ consecutive_failures: 0, alert_sent: 0 });
    expect(admin().slice(2)).toEqual(["✅ Vėl sėkmingai tikrinama: Kardiologas · Kauno klinikos", "✅ e.sveikata vėl atsako (neveikė ~4 min.)."]);
    // Only once: the next run follows the due rule again.
    expect(await run({ now: NOW + 5 * MIN })).toMatchObject({ groupsChecked: 0 });
  });

  it("the failure simulation flag does nothing without DEV_MODE", async () => {
    const id = await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    await setSimulatedFailure(db, true);
    await run();
    expect(net.calls.some((c) => c.url.hostname !== "api.telegram.org")).toBe(true);
    expect(await row("SELECT last_status FROM watches WHERE id = ?", id)).toEqual({ last_status: "ok" });
  });

  it("/health shows the simulated outage only while it is on", async () => {
    expect(await runAdminCommand(db, "health", NOW, true)).toContain("⚠️ imituojamas gedimas");
    expect(await runAdminCommand(db, "health", NOW)).not.toContain("imituojamas");
  });

  it("Telegram failure: not marked notified, frontier unchanged, retried next run", async () => {
    const id = await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    oneDay("2026-12-01", [{ id: 5, date: lt("2026-12-01T10:00") }]);
    net.telegramOk = false;
    expect((await run()).notificationsSent).toBe(0);
    expect(await row("SELECT COUNT(*) AS n FROM notified")).toEqual({ n: 0 });
    expect(await row("SELECT last_status, frontier_at FROM watches WHERE id = ?", id)).toEqual({ last_status: "telegram_failed", frontier_at: null });

    net.telegramOk = true;
    net.reset();
    expect((await run({ now: NOW + 15 * 60_000 })).notificationsSent).toBe(1);
    expect(await row("SELECT appointment_id FROM notified WHERE watch_id = ?", id)).toEqual({ appointment_id: "5" });
    expect(await row("SELECT last_status, frontier_at FROM watches WHERE id = ?", id)).toEqual({
      last_status: "ok",
      frontier_at: new Date(lt("2026-12-01T10:00")).toISOString(),
    });
  });

  it("two watches with the same query share one IPR summary call", async () => {
    await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: "2027-03-15" }, NOW);
    await createWatch(db, { chatId: ADMIN, criteria: { ...CARDIO }, untilDate: null }, NOW);
    oneDay("2027-03-20", [{ id: 3, date: lt("2027-03-20T10:00") }]);
    await run();
    expect(net.summaryCalls).toHaveLength(1);
    // until_date is applied after the shared search: only the open-ended watch gets 03-20.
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
    expect(net.messages[0].text).toContain("Jonas Jonaitis · Kauno klinikos\n");
  });

  it("never uses more than 40 requests per run, admin alerts included; deferred groups go first next run", async () => {
    expect(SUBREQUEST_BUDGET).toBe(40);
    for (let i = 0; i < 12; i++) await createWatch(db, { chatId: ADMIN, criteria: { ...JONAITIS, specialistId: 1000 + i }, untilDate: null }, NOW);
    // Each group costs 4: summary + calendar + 1 day + 1 Telegram message.
    kardio(Array.from({ length: 12 }, (_, i) => ({ id: i + 1, date: lt("2026-12-01T10:00"), doctorId: 1000 + i })));

    // First run 31 min after the watches were made: the stale-check alert is due as well.
    const first = await run({ now: NOW + 31 * MIN });
    expect(GROUP_START_COST).toBe(4);
    expect(ALERT_RESERVE).toBe(2);
    // 9 groups × 4 = 36; a 10th would leave less than the 2 kept for alerts. Then the alert itself.
    expect(first).toMatchObject({ groupsChecked: 9, groupsDeferred: 3, notificationsSent: 9, subrequests: 37 });
    expect(net.calls.length).toBe(first.subrequests);
    expect(net.messages.at(-1).text).toContain("tikrinimas vėluoja");
    expect(net.summaryCalls.map((c) => c.url.searchParams.get("specialistId"))).toEqual(Array.from({ length: 9 }, (_, i) => String(1000 + i)));

    net.reset();
    const second = await run({ now: NOW + 36 * MIN });
    expect(second.subrequests).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
    expect(net.summaryCalls.slice(0, 3).map((c) => c.url.searchParams.get("specialistId"))).toEqual(["1009", "1010", "1011"]);
    expect(await row("SELECT COUNT(*) AS n FROM search_runs WHERE last_run_at IS NOT NULL")).toEqual({ n: 12 });
  });

  it("does nothing when checks_paused = '1'", async () => {
    await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    await db.prepare("INSERT INTO settings (key, value) VALUES ('checks_paused', '1')").run();
    expect(await run()).toMatchObject({ skipped: "paused", subrequests: 0 });
    expect(net.calls).toHaveLength(0);
  });

  it("does not overlap with a run still holding the lock", async () => {
    await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    await db.prepare("INSERT INTO settings (key, value) VALUES ('check_lock', ?)").bind(String(NOW - 60_000)).run();
    expect(await run()).toMatchObject({ skipped: "locked" });
    expect((await run({ now: NOW + 11 * 60_000 })).skipped).toBeUndefined();
  });
});

describe("spreading and skipping", () => {
  const DAY = "2026-12-01";
  const detailCalls = () => net.count("/api/appointments/dates/public") + net.count("/api/appointments/public");

  it("a group is checked again only once its last check is ~15 min old, cron jitter included", async () => {
    await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    await run({ now: NOW + 3_000 });
    expect(net.summaryCalls).toHaveLength(1);
    expect(await run({ now: NOW + 5 * MIN })).toMatchObject({ groupsChecked: 0, groupsDeferred: 0, subrequests: 0 });
    expect(await run({ now: NOW + 10 * MIN })).toMatchObject({ groupsChecked: 0 });
    expect(await run({ now: NOW + 15 * MIN + 1_000 })).toMatchObject({ groupsChecked: 1 });
  });

  it("a new watch makes its already-checked group due at once", async () => {
    await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    oneDay(DAY, [{ id: 1, date: lt(DAY + "T10:00") }]);
    await run();
    await createWatch(db, { chatId: ADMIN, criteria: CARDIO, untilDate: null }, NOW + MIN);
    net.reset();
    await run({ now: NOW + 5 * MIN });
    // The summary is unchanged, so the cached day is confirmed: the new watch's first digest needs no extra request.
    expect(net.summaryCalls).toHaveLength(1);
    expect(detailCalls()).toBe(0);
    expect(net.messages.map((m) => m.chat_id)).toEqual([ADMIN]);
  });

  it("an unchanged summary costs one request; cached days are refreshed only from the leftover budget, after an hour", async () => {
    const id = await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    oneDay(DAY, [{ id: 1, date: lt(DAY + "T10:00") }]);
    await run();
    expect(detailCalls()).toBe(2);
    // An 'any' watch keeps the whole window cached (an 'earlier' one only what is before its frontier).
    await setNotifyAny(db, USER, id, NOW + MIN);

    for (const minutes of [15, 30, 45]) {
      net.reset();
      expect(await run({ now: NOW + minutes * MIN })).toMatchObject({ groupsChecked: 1, subrequests: 1 });
    }
    net.reset();
    expect(await run({ now: NOW + 60 * MIN })).toMatchObject({ subrequests: 2, daysRefreshed: 1 });
    expect(net.dayCalls).toEqual([DAY]);
  });

  it("'any' watch: a slot appearing on an existing later day is located by halving, only that day is fetched, and only it is sent", async () => {
    const id = await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    const days = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"];
    kardio(days.map((d, i) => ({ id: i + 1, date: lt(d + "T10:00") })));
    await run();
    // First digest: the first look's 2 days. Then "Netinka – ieškoti toliau".
    expect(net.messages).toHaveLength(1);
    await setNotifyAny(db, USER, id, NOW + MIN);
    // The leftover budget fills the other days as a baseline: nothing is sent for them.
    net.reset();
    await run({ now: NOW + 15 * MIN });
    expect(await row("SELECT COUNT(*) AS n FROM search_dates")).toEqual({ n: 4 });
    expect(net.messages).toHaveLength(0);

    net.groups[0]!.slots.push({ id: 9, date: lt("2026-12-03T15:00") });
    net.reset();
    expect(await run({ now: NOW + 30 * MIN })).toMatchObject({ notificationsSent: 1 });
    // summary, calendar, range 12-01…12-02 (equal), range 12-03 (changed), then only 12-03 is fetched.
    expect(net.calls.filter((c) => c.url.hostname !== "api.telegram.org").map((c) => c.url.pathname.split("/").slice(-2).join("/"))).toEqual([
      "appointments/times",
      "dates/public",
      "appointments/times",
      "appointments/times",
      "appointments/public",
    ]);
    expect(net.dayCalls).toEqual(["2026-12-03"]);
    expect(net.messages[0].text).toContain("<b>15:00</b>");
    expect(net.messages[0].text).not.toContain("10:00");
  });

  it("a Telegram failure is retried on the next check instead of being skipped", async () => {
    await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    oneDay(DAY, [{ id: 5, date: lt(DAY + "T10:00") }]);
    net.telegramOk = false;
    await run();
    net.telegramOk = true;
    net.reset();
    expect(await run({ now: NOW + 15 * MIN })).toMatchObject({ notificationsSent: 1 });
  });

  it("takes due groups oldest first until the budget is used", async () => {
    for (let i = 0; i < 12; i++) await createWatch(db, { chatId: ADMIN, criteria: { ...JONAITIS, specialistId: 2000 + i }, untilDate: null }, NOW);
    // Summary only (no slots): each group costs 1 request; a group starts while 4 + 2 (alerts) remain, so 10 fits 5 groups.
    expect(await run({ budget: 10 })).toMatchObject({ groupsChecked: 5, groupsDeferred: 7 });
    expect(await run({ now: NOW + 5 * MIN, budget: 10 })).toMatchObject({ groupsChecked: 5, groupsDeferred: 2 });
    expect(await run({ now: NOW + 10 * MIN, budget: 10 })).toMatchObject({ groupsChecked: 2, groupsDeferred: 0 });
    // The first five are due again at +15 min.
    net.reset();
    expect(await run({ now: NOW + 15 * MIN, budget: 10 })).toMatchObject({ groupsChecked: 5 });
    expect(net.summaryCalls.map((c) => c.url.searchParams.get("specialistId"))).toEqual(["2000", "2001", "2002", "2003", "2004"]);
  });

  it("never has more than 4 requests in flight", async () => {
    let active = 0;
    let peak = 0;
    const slow: typeof fetch = async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 2));
      active--;
      return new Response("ok");
    };
    const limited = limitConcurrency(slow, 4);
    await Promise.all(Array.from({ length: 20 }, () => limited("https://x.test/")));
    expect(peak).toBe(4);
  });

  it("alerts the admin once when the oldest check is over 30 min old, once on recovery; /health shows the age", async () => {
    // 8 groups, one per 5-min run: each waits 40 min.
    for (let i = 0; i < 8; i++) await createWatch(db, { chatId: ADMIN, criteria: { ...JONAITIS, specialistId: 3000 + i }, untilDate: null }, NOW);
    const alerts = () => net.messages.filter((m) => m.chat_id === String(ADMIN)).map((m) => m.text);
    // One group per run (budget 6, a group starts only while 4 + 2 remain): every group gets older than 30 min.
    for (let t = 0; t <= 60; t += 5) await run({ now: NOW + t * MIN, budget: 6 });
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]).toMatch(/seniausias patikrinimas prieš \d+ min\./);

    const health = await runAdminCommand(db, "health", NOW + 61 * MIN);
    expect(health).toMatch(/Seniausias patikrinimas prieš \d+ min\./);
    expect(health).toContain("⚠️");
    expect(health).toMatch(/atidėta [1-7]\b/);

    for (let t = 65; t <= 90; t += 5) await run({ now: NOW + t * MIN });
    expect(alerts()).toHaveLength(2);
    expect(alerts()[1]).toContain("vėl spėja");
    expect(await runAdminCommand(db, "health", NOW + 91 * MIN)).not.toContain("⚠️");
  });
});

describe("coverage rules", () => {
  it("baseline: slots on days first fetched later are never sent to an 'any' watch; a newly published day is", async () => {
    const id = await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    kardio(["2026-12-01", "2026-12-02", "2026-12-08", "2026-12-09"].map((d, i) => ({ id: i + 1, date: lt(d + "T10:00") })));
    await run();
    expect(net.messages).toHaveLength(1);
    await setNotifyAny(db, USER, id, NOW + MIN);

    // 12-08 and 12-09 existed all along: filled from the leftover budget, never sent.
    net.reset();
    await run({ now: NOW + 15 * MIN });
    expect(net.dayCalls).toEqual(["2026-12-08", "2026-12-09"]);
    expect(net.messages).toHaveLength(0);

    // A day that was not in the calendar before is published: its slots are new.
    net.groups[0]!.slots.push({ id: 7, date: lt("2026-12-05T11:00") }, { id: 8, date: lt("2026-12-05T12:00") });
    net.reset();
    expect(await run({ now: NOW + 30 * MIN })).toMatchObject({ notificationsSent: 1 });
    expect(net.dayCalls).toEqual(["2026-12-05"]);
    expect(net.messages[0].text.match(/<b>\d\d:\d\d<\/b>/g)).toEqual(["<b>11:00</b>", "<b>12:00</b>"]);
  });

  it("'any' watch: existing slots are never sent, also not right after the switch", async () => {
    const id = await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    // Six slots on one day: the first digest takes 5, the 6th stays unsent.
    kardio([8, 9, 10, 11, 12, 13].map((h) => ({ id: h, date: lt(`2026-12-01T${String(h).padStart(2, "0")}:00`) })));
    await run();
    expect(net.messages[0].text).not.toContain("13:00");
    await setNotifyAny(db, USER, id, NOW + MIN);
    net.reset();
    for (const m of [15, 30, 75]) await run({ now: NOW + m * MIN });
    expect(net.messages).toHaveLength(0);
  });

  it("/dev/forget-slot: the next check sees that slot appear on an existing later day", async () => {
    const id = await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    kardio(["2026-12-01", "2026-12-02", "2026-12-08"].map((d, i) => ({ id: i + 1, date: lt(d + "T10:00") })));
    await run();
    await setNotifyAny(db, USER, id, NOW + MIN);
    await run({ now: NOW + 15 * MIN }); // fills 12-08
    expect(await forgetSlot(db, id)).toEqual({ watchId: id, day: "2026-12-08", slotId: "3", time: "10:00" });
    net.reset();
    expect(await run({ now: NOW + 20 * MIN })).toMatchObject({ groupsChecked: 1, notificationsSent: 1 });
    expect(net.dayCalls).toEqual(["2026-12-08"]);
  });

  it("start date: the window, the calendar and the first look begin on it; earlier slots are never sent", async () => {
    const id = await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: "2026-12-20", startDate: "2026-12-05" }, NOW);
    kardio([
      { id: 1, date: lt("2026-12-01T09:00") },
      { id: 2, date: lt("2026-12-04T23:30") },
      { id: 3, date: lt("2026-12-05T08:00") },
      { id: 4, date: lt("2026-12-21T08:00") },
    ]);
    await run();
    const summary = net.summaryCalls[0]!.url.searchParams;
    expect(Number(summary.get("leftBound"))).toBe(lt("2026-12-05T00:00"));
    expect(Number(summary.get("rightBound"))).toBe(vilniusEndOfDay("2026-12-20"));
    expect(net.dayCalls).toEqual(["2026-12-05"]);
    expect(net.messages).toHaveLength(1);
    expect(net.messages[0].text).toContain("gruodžio 5 d.");
    expect(net.messages[0].text).not.toMatch(/gruodžio (1|4|21) d\./);
    expect(await row("SELECT start_date FROM watches WHERE id = ?", id)).toEqual({ start_date: "2026-12-05" });

    // A cancellation before the start date: not for this watch, even though it is earlier than the frontier.
    net.groups[0]!.slots.push({ id: 5, date: lt("2026-12-03T09:00") });
    net.reset();
    expect(await run({ now: NOW + 15 * MIN })).toMatchObject({ notificationsSent: 0 });
    expect(net.count("/api/appointments/dates/public")).toBe(0);
  });

  it("the start date is part of what makes two watches the same, and is not part of query_key", async () => {
    const a = await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null, startDate: "2026-12-05" }, NOW);
    expect((await findDuplicateWatch(db, USER, CARDIO, null, "2026-12-05"))?.id).toBe(a);
    expect(await findDuplicateWatch(db, USER, CARDIO, null, null)).toBeNull();
    const b = await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    const keys = await db.prepare("SELECT DISTINCT query_key FROM watches WHERE id IN (?, ?)").bind(a, b).all();
    expect(keys.results).toHaveLength(1);
    await expect(createWatch(db, { chatId: ADMIN, criteria: CARDIO, untilDate: "2026-12-01", startDate: "2026-12-05" }, NOW)).rejects.toBeInstanceOf(RangeError);
  });
});

describe("slot history", () => {
  const history = async () =>
    (await db.prepare("SELECT practitioner_id, service_id, slot_at, first_seen_at, baseline, gone_at FROM slot_history ORDER BY slot_at").all()).results;
  const slotRow = (slotAt: number, firstSeen: number, baseline: number, goneAt: number | null) => ({
    practitioner_id: "9000000001",
    service_id: "145",
    slot_at: slotAt,
    first_seen_at: firstSeen,
    baseline,
    gone_at: goneAt,
  });

  it("baseline on a day's first fetch, appeared on a later one; no personal columns", async () => {
    await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    kardio([
      { id: 1, date: lt("2026-12-01T10:00") },
      { id: 2, date: lt("2026-12-02T10:00") },
    ]);
    await run();
    expect(await history()).toEqual([slotRow(lt("2026-12-01T10:00"), NOW, 1, null), slotRow(lt("2026-12-02T10:00"), NOW, 1, null)]);
    expect(await row("SELECT organization_id, profession_code FROM slot_history LIMIT 1")).toEqual({ organization_id: ORG, profession_code: 221221 });

    // An earlier slot on an already fetched day appeared.
    net.groups[0]!.slots.push({ id: 3, date: lt("2026-12-01T09:00") });
    await run({ now: NOW + 15 * MIN });
    expect((await history())[0]).toEqual(slotRow(lt("2026-12-01T09:00"), NOW + 15 * MIN, 0, null));
    expect(await history()).toHaveLength(3);

    const columns = (await db.prepare("SELECT name FROM pragma_table_info('slot_history') UNION ALL SELECT name FROM pragma_table_info('slot_history_daily')").all<{ name: string }>()).results;
    expect(columns.map((c) => c.name).filter((n) => /chat|user|watch|email/i.test(n))).toEqual([]);
  });

  it("gone: a slot missing from its day's new fetch, and every slot of a day the calendar no longer lists", async () => {
    const id = await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    kardio([
      { id: 1, date: lt("2026-12-01T09:00") },
      { id: 2, date: lt("2026-12-01T10:00") },
      { id: 3, date: lt("2026-12-02T10:00") },
    ]);
    await run();
    // An 'any' watch keeps the whole window cached (an 'earlier' one forgets entries past its frontier: not "gone").
    await setNotifyAny(db, USER, id, NOW + MIN);

    net.groups[0]!.slots.shift();
    await run({ now: NOW + 15 * MIN });
    expect((await history()).map((r) => r.gone_at)).toEqual([NOW + 15 * MIN, null, null]);

    net.groups[0]!.slots.shift();
    await run({ now: NOW + 30 * MIN });
    expect((await history()).map((r) => r.gone_at)).toEqual([NOW + 15 * MIN, NOW + 30 * MIN, null]);
  });

  it("not gone: a slot whose time passed, or a group cache dropped because nobody watches it", async () => {
    const id = await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    kardio([
      { id: 1, date: lt("2026-11-20T12:30") },
      { id: 2, date: lt("2026-12-01T10:00") },
    ]);
    await run();
    expect(await history()).toHaveLength(2);

    // 12:30 has passed: the portal no longer lists it, and the day leaves the calendar.
    await run({ now: NOW + 45 * MIN });
    await setWatchStatus(db, USER, id, "paused");
    net.groups[0]!.slots = [];
    await run({ now: NOW + 60 * MIN });
    expect(await row("SELECT COUNT(*) AS n FROM search_dates")).toEqual({ n: 0 });
    expect((await history()).map((r) => r.gone_at)).toEqual([null, null]);
  });

  it("rolls yesterday up once, on the first run after Vilnius midnight, and can redo it", async () => {
    const insert = (org: number, slotAt: string, firstSeen: string, baseline: number, gone: string | null) =>
      db
        .prepare("INSERT INTO slot_history (organization_id, profession_code, service_id, slot_at, first_seen_at, baseline, gone_at) VALUES (?, 221221, '145', ?, ?, ?, ?)")
        .bind(org, lt(slotAt), lt(firstSeen), baseline, gone === null ? null : lt(gone))
        .run();
    await insert(ORG, "2026-12-01T09:00", "2026-11-20T10:00", 0, "2026-11-20T10:30"); // appeared and went: 30 min
    await insert(ORG, "2026-11-28T10:00", "2026-11-20T11:00", 0, "2026-11-20T12:30"); // 90 min
    await insert(ORG, "2026-11-25T08:00", "2026-11-20T08:00", 1, null); // baseline: not new, but seen free
    await insert(ORG, "2026-12-05T08:00", "2026-11-19T08:00", 0, "2026-11-20T09:00"); // gone only
    await insert(7, "2026-11-23T08:00", "2026-11-21T00:01", 0, null); // today: not yet

    const afterMidnight = lt("2026-11-21T00:05");
    await run({ now: afterMidnight });
    const expected = [{ day: "2026-11-20", organization_id: ORG, profession_code: 221221, new_slots: 2, gone_slots: 3, median_free_minutes: 60, earliest_slot_day: "2026-11-25" }];
    const daily = async () => (await db.prepare("SELECT * FROM slot_history_daily").all()).results;
    expect(await daily()).toEqual(expected);

    // Later runs that day do nothing; with the mark gone, the same rows are written again.
    expect(await rollupSlotHistory(db, afterMidnight + 15 * MIN)).toBeNull();
    await db.prepare("DELETE FROM settings WHERE key = 'slot_history_rollup'").run();
    expect(await rollupSlotHistory(db, afterMidnight + 30 * MIN)).toBe("2026-11-20");
    expect(await daily()).toEqual(expected);
  });

  it("a slot booked and free again gets a second row; gone closes only the open row", async () => {
    const id = await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    kardio([
      { id: 1, date: lt("2026-12-01T09:00") },
      { id: 2, date: lt("2026-12-01T10:00") },
    ]);
    await run();
    await setNotifyAny(db, USER, id, NOW + MIN);
    const nine = async () =>
      (await db.prepare("SELECT first_seen_at, baseline, gone_at FROM slot_history WHERE slot_at = ? ORDER BY first_seen_at").bind(lt("2026-12-01T09:00")).all()).results;

    net.groups[0]!.slots.shift(); // booked
    await run({ now: NOW + 15 * MIN });
    net.groups[0]!.slots.unshift({ id: 1, date: lt("2026-12-01T09:00") }); // cancelled: free again
    await run({ now: NOW + 30 * MIN });
    expect(await nine()).toEqual([
      { first_seen_at: NOW, baseline: 1, gone_at: NOW + 15 * MIN },
      { first_seen_at: NOW + 30 * MIN, baseline: 0, gone_at: null },
    ]);

    net.groups[0]!.slots.shift(); // booked again: the first row keeps its gone_at
    await run({ now: NOW + 45 * MIN });
    expect((await nine()).map((r) => r.gone_at)).toEqual([NOW + 15 * MIN, NOW + 45 * MIN]);
  });

  it("rollup catches up missed days, at most 30 per run", async () => {
    await db
      .prepare("INSERT INTO slot_history (organization_id, profession_code, service_id, slot_at, first_seen_at, baseline, gone_at) VALUES (?1, 221221, '145', ?2, ?3, 0, ?4), (?1, 221221, '145', ?2, ?5, 0, NULL)")
      .bind(ORG, lt("2026-12-01T09:00"), lt("2026-11-18T10:00"), lt("2026-11-18T11:00"), lt("2026-11-19T10:00"))
      .run();
    await db.prepare("INSERT INTO settings (key, value) VALUES ('slot_history_rollup', '2026-11-17')").run();

    expect(await rollupSlotHistory(db, NOW)).toBe("2026-11-19");
    expect((await db.prepare("SELECT day, new_slots, gone_slots, median_free_minutes FROM slot_history_daily ORDER BY day").all()).results).toEqual([
      { day: "2026-11-18", new_slots: 1, gone_slots: 1, median_free_minutes: 60 },
      { day: "2026-11-19", new_slots: 1, gone_slots: 0, median_free_minutes: null },
    ]);
    expect(await rollupSlotHistory(db, NOW + 15 * MIN)).toBeNull();

    // 40 days behind: the 30 oldest now, the rest on the next run.
    await db.prepare("UPDATE settings SET value = '2026-10-10' WHERE key = 'slot_history_rollup'").run();
    expect(await rollupSlotHistory(db, NOW)).toBe("2026-11-09");
    expect(await rollupSlotHistory(db, NOW + 15 * MIN)).toBe("2026-11-19");
  });

  it("retention: raw rows ~90 days after first seen, daily rollups ~2 years", async () => {
    for (const daysAgo of [91, 89]) {
      await db
        .prepare("INSERT INTO slot_history (organization_id, service_id, slot_at, first_seen_at) VALUES (?, '145', ?, ?)")
        .bind(ORG, NOW + daysAgo, NOW - daysAgo * DAY_MS)
        .run();
    }
    for (const day of ["2024-11-19", "2024-11-21"]) {
      await db.prepare("INSERT INTO slot_history_daily (day, organization_id, profession_code, new_slots, gone_slots) VALUES (?, ?, 0, 1, 0)").bind(day, ORG).run();
    }
    await pruneExpired(db, NOW);
    expect(await row("SELECT GROUP_CONCAT(first_seen_at) AS kept FROM slot_history")).toEqual({ kept: String(NOW - 89 * DAY_MS) });
    expect(await row("SELECT GROUP_CONCAT(day) AS kept FROM slot_history_daily")).toEqual({ kept: "2024-11-21" });
  });
});

describe("digest formatting", () => {
  it("title-cases uppercase Lithuanian names", () => {
    expect(titleCaseName("JONAS JONAITIS")).toBe("Jonas Jonaitis");
    expect(titleCaseName("ĖGLĖ ČEPAITĖ-ŠIMKŪNIENĖ")).toBe("Ėglė Čepaitė-Šimkūnienė");
    expect(titleCaseName("  ŪLA   ŽEMAITYTĖ ")).toBe("Ūla Žemaitytė");
    expect(titleCaseName("Ona Onaitė")).toBe("Ona Onaitė");
  });

  it("formats Lithuanian dates and short organization names", () => {
    expect(lithuanianDay(Date.parse("2027-01-22T10:00:00+02:00"))).toBe("2027 m. sausio 22 d., penktadienis");
    expect(lithuanianDay(Date.parse("2027-03-15T23:30:00+02:00"))).toBe("2027 m. kovo 15 d., pirmadienis");
    expect(shortOrganization("VšĮ Lietuvos sveikatos mokslų universiteto ligoninė Kauno klinikos")).toBe("Kauno klinikos");
    expect(shortOrganization("UAB „Medicina practica“")).toBe("Medicina practica");
    expect(shortOrganization("Lietuvos sveikatos mokslų universiteto Kauno ligoninė")).toBe("LSMU Kauno ligoninė");
    expect(shortOrganization("Aušros medicinos centras, UAB")).toBe("Aušros medicinos centras");
    expect(shortOrganization("iDerma MB")).toBe("iDerma");
    expect(shortOrganization('UAB „Medicinos namai"  (Kauno klinika Unomeda)')).toBe("Medicinos namai (Kauno klinika Unomeda)");
    expect(shortOrganization('UAB "Affidea Lietuva"')).toBe("Affidea Lietuva");
    expect(shortOrganization("Aklinika, UAB Diagnostinis centras")).toBe("Aklinika, Diagnostinis centras");
    expect(shortOrganization("Viešoji įstaiga Kauno miesto poliklinika")).toBe("Kauno miesto poliklinika");
    expect(shortOrganization("\tMB \"Dadenta\"")).toBe("Dadenta");
    expect(shortOrganization("VšĮ Vilniaus universiteto ligoninė Santaros klinikos")).toBe("Santaros klinikos");
  });
});

describe("watch service", () => {
  it(`limits non-admins to ${MAX_ACTIVE_WATCHES} active watches`, async () => {
    const ids = [];
    for (let i = 0; i < MAX_ACTIVE_WATCHES; i++) ids.push(await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW));
    await expect(createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW)).rejects.toBeInstanceOf(WatchLimitError);
    await setWatchStatus(db, USER, ids[0]!, "paused");
    const extra = await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    await expect(setWatchStatus(db, USER, ids[0]!, "active")).rejects.toBeInstanceOf(WatchLimitError);
    expect(extra).toBeGreaterThan(0);
    for (let i = 0; i < 5; i++) await createWatch(db, { chatId: ADMIN, criteria: CARDIO, untilDate: null }, NOW);
  });

  it("query_key ignores non-query fields and is order-independent", async () => {
    const a = await queryKey(CARDIO);
    expect(await queryKey({ referralNeedType: 0, paymentType: 0, professionCode: 221221, organizationId: ORG, municipalityId: 6 })).toBe(a);
    expect(await queryKey({ ...CARDIO, includeChildren: true })).toBe(a);
    expect(await queryKey({ municipalityId: 6, organizationId: ORG, professionCode: 221221 })).toBe(a);
    expect(await queryKey(JONAITIS)).not.toBe(a);
  });
});

describe("digest buttons", () => {
  const slot = (date: number, doctor: string): DigestSlot => ({ date, doctor, service: "Konsultacija", organization: "UAB Klinika", url: "https://x.test/" + date + doctor, referralRequired: false, paid: false });
  const texts = (slots: DigestSlot[]) => digestMessage(slots, "Kardiologas").buttons.map((b) => b.text);

  it("one date: time only; surname only for equal times", () => {
    expect(texts([slot(lt("2026-12-02T14:00"), "Ona Onaitė"), slot(lt("2026-12-02T14:00"), "Rūta Rūtaitė"), slot(lt("2026-12-02T15:00"), "Ona Onaitė")])).toEqual([
      "Registruotis 14:00 Onaitė",
      "Registruotis 14:00 Rūtaitė",
      "Registruotis 15:00",
    ]);
  });

  it("several dates: every button has the short date; surname only when date + time collide", () => {
    expect(texts([slot(lt("2026-12-02T14:00"), "Ona Onaitė"), slot(lt("2026-12-02T14:00"), "Rūta Rūtaitė"), slot(lt("2027-01-05T14:00"), "Ona Onaitė")])).toEqual([
      "Registruotis gruod. 2 d. 14:00 Onaitė",
      "Registruotis gruod. 2 d. 14:00 Rūtaitė",
      "Registruotis saus. 5 d. 14:00",
    ]);
  });

  it("titles and digests use the same short institution name", () => {
    const { text } = digestMessage([{ ...slot(lt("2026-12-02T14:00"), "Ona Onaitė"), organization: "Aušros medicinos centras, UAB" }], "Kardiologas");
    expect(text).toContain("Kardiologas · Aušros medicinos centras\n");
  });
});
