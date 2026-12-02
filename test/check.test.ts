import { beforeEach, describe, expect, it } from "vitest";
import { queryKey, type WatchCriteria } from "../src/check/criteria";
import { digestMessage, escapeHtml, lithuanianDay, shortOrganization, titleCaseName, type DigestSlot } from "../src/check/digest";
import { limitConcurrency } from "../src/budget";
import { runAdminCommand } from "../src/bot/admin";
import { GROUP_START_COST, MAX_SLOTS_PER_DIGEST, runChecks, SUBREQUEST_BUDGET } from "../src/check/run";
import { vilniusEndOfDay } from "../src/check/time";
import { createWatch, ensureUser, MAX_ACTIVE_WATCHES, setNotifyAny, setWatchStatus, WatchLimitError } from "../src/db/watches";
import type { Env } from "../src/env";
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

interface Group {
  serviceId: number;
  name: string;
  earliest: number;
  practitionerId?: number | null;
  /** Summary fundType.type, default "N" (Ligonių kasos). */
  fund?: string;
  /** Summary referralNeed.type, default "T" (Su siuntimu). */
  referral?: string;
}
interface Slot {
  id: number;
  date: number;
  doctorId?: number;
  doctor?: string;
  service?: string;
  /** Slot-level names; IPR leaves `type` null there. */
  fundName?: string;
  referralName?: string;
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
            fundType: { type: g.fund ?? "N", name: null },
            referralNeed: { type: g.referral ?? "T", name: null },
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
            ...(s.fundName !== undefined && { fundType: { type: null, name: s.fundName, isEnabled: null } }),
            ...(s.referralName !== undefined && { referralNeed: { type: null, name: s.referralName, isEnabled: null } }),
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

/** A single adult cardiology group whose calendar has one day with the given slots. */
function oneDay(day: string, slots: Slot[], name = "Kardiologija (Bendroji) II lygis") {
  net.summary = () => [{ serviceId: 145, name, earliest: slots[0]?.date ?? lt(day + "T08:00") }];
  net.calendar = () => [lt(day + "T00:00")];
  net.slots = () => slots;
}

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
    ]);
    expect(await row("SELECT appointment_id FROM notified WHERE watch_id = ?", id)).toEqual({ appointment_id: "9001" });
    expect(await row("SELECT frontier_at FROM watches WHERE id = ?", id)).toEqual({ frontier_at: new Date(lt("2026-12-01T09:40")).toISOString() });
    // Calendar uses group-derived filters and starts at the group's earliest time.
    const cal = net.calls.find((c) => c.url.pathname === "/api/appointments/dates/public")!.url.searchParams;
    expect(Object.fromEntries(cal)).toMatchObject({ paymentType: "1", referralNeedType: "1", healthCareServiceId: "145", leftBound: String(lt("2026-12-01T09:40")) });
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

  it("fetches slots only for the earliest 2 calendar dates", async () => {
    await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    net.summary = () => [{ serviceId: 145, name: "Kardio", earliest: lt("2026-12-01T08:00") }];
    net.calendar = () => [lt("2026-12-03T00:00"), lt("2026-12-01T00:00"), lt("2026-12-02T00:00")];
    net.slots = (q) => [{ id: Number(q.get("date")), date: Number(q.get("date")) + 9 * 3600_000 }];
    await run();
    const days = net.calls.filter((c) => c.url.pathname === "/api/appointments/public").map((c) => Number(c.url.searchParams.get("date")));
    expect(days).toEqual([lt("2026-12-01T00:00"), lt("2026-12-02T00:00")]);
    const cal = net.calls.find((c) => c.url.pathname === "/api/appointments/dates/public")!.url.searchParams;
    expect(Number(cal.get("rightBound"))).toBe(lt("2026-12-01T08:00") + 31 * 86_400_000 - 1);
  });

  it(`one digest per run with the ${MAX_SLOTS_PER_DIGEST} earliest slots, grouped by date`, async () => {
    const id = await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    net.summary = () => [{ serviceId: 145, name: "Kardio", earliest: lt("2026-12-01T08:00") }];
    net.calendar = () => [lt("2026-12-01T00:00"), lt("2026-12-02T00:00")];
    net.slots = (q) =>
      Number(q.get("date")) === lt("2026-12-01T00:00")
        ? [12, 9, 8, 11].map((h) => ({ id: h, date: lt(`2026-12-01T${String(h).padStart(2, "0")}:00`), doctor: "RŪTA ČEPAITĖ-ŠEŠKĖ" }))
        : [10, 9].map((h) => ({ id: 100 + h, date: lt(`2026-12-02T${String(h).padStart(2, "0")}:00`), doctor: h === 9 ? "ĖGLĖ ŪSAITĖ" : "JONAS ŽUKAS" }));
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
    net.summary = () => [{ serviceId: 145, name: "Kardio", earliest: lt("2026-12-03T08:30") }];
    net.calendar = () => [lt("2026-12-03T00:00"), lt("2026-12-10T00:00")];
    net.slots = (q) =>
      Number(q.get("date")) === lt("2026-12-03T00:00") ? [{ id: 3, date: lt("2026-12-03T08:30") }] : [...base, { id: 2, date: lt("2026-12-10T11:00") }];
    expect((await run({ now: NOW + 30 * 60_000 })).notificationsSent).toBe(1);
    expect(net.messages).toHaveLength(1);
    expect(net.messages[0].text).toContain("<b>08:30</b> – ");
    expect(net.messages[0].text).not.toContain("10:00");
    expect(net.messages[0].reply_markup.inline_keyboard).toHaveLength(2);
    expect(await row("SELECT frontier_at FROM watches WHERE id = ?", id)).toEqual({ frontier_at: new Date(lt("2026-12-03T08:30")).toISOString() });
  });

  it("notify_mode 'any': later never-sent slots are sent, a sent slot never again", async () => {
    const id = await createWatch(db, { chatId: USER, criteria: CARDIO, untilDate: null }, NOW);
    const base = [{ id: 1, date: lt("2026-12-10T10:00") }];
    oneDay("2026-12-10", base);
    await run();
    expect(net.messages).toHaveLength(1);

    // "Netinka – ieškoti toliau": the later slot that the frontier rule would hold back is now sent, alone.
    expect(await setNotifyAny(db, USER, id)).toBe("switched");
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
    net.summary = () => [{ serviceId: 145, name: "Kardio", earliest: lt("2026-12-01T08:00"), fund: "M", referral: "T" }];
    net.calendar = () => [lt("2026-12-01T00:00")];
    net.slots = () => [
      { id: 1, date: lt("2026-12-01T08:00") }, // summary codes: M + T
      { id: 2, date: lt("2026-12-01T09:00"), fundName: "Ligonių kasos", referralName: "Su siuntimu" },
      { id: 3, date: lt("2026-12-01T10:00"), fundName: "Pacientas", referralName: "Be siuntimo" },
      { id: 4, date: lt("2026-12-01T11:00"), fundName: "Ligonių kasos", referralName: "Be siuntimo" },
    ];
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
    oneDay("2027-03-16", [{ id: 1, date: lt("2027-03-16T09:00") }]);
    net.summary = () => [{ serviceId: 145, name: "Kardio", earliest: lt("2027-03-14T09:00") }];
    net.calendar = () => [lt("2027-03-14T00:00"), lt("2027-03-16T00:00")];
    net.slots = (q) => [{ id: Number(q.get("date")), date: Number(q.get("date")) + 9 * 3600_000 }];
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
    // The summary is unchanged, but the new watch has never seen the details: they are fetched.
    expect(detailCalls()).toBe(2);
    expect(net.messages.map((m) => m.chat_id)).toEqual([ADMIN]);
  });

  // Another doctor's slot: the specialist watch gets nothing, so no frontier cuts the search short.
  const otherDoctor = { id: 1, date: lt(DAY + "T10:00"), doctorId: 42, doctor: "Kitas" };

  it("skips calendar/slot calls while the summary group is unchanged, for up to 60 min", async () => {
    await createWatch(db, { chatId: USER, criteria: JONAITIS, untilDate: null }, NOW);
    oneDay(DAY, [otherDoctor]);
    await run();
    expect(detailCalls()).toBe(2);

    for (const minutes of [15, 30, 45]) {
      net.reset();
      const report = await run({ now: NOW + minutes * MIN });
      expect(report).toMatchObject({ groupsChecked: 1, subrequests: 1, detailsSkipped: 1 });
    }
    // 60 min after the last detail fetch: fetched again even though nothing changed.
    net.reset();
    expect(await run({ now: NOW + 60 * MIN })).toMatchObject({ subrequests: 3 });
    expect(detailCalls()).toBe(2);
  });

  it("a changed earliest time or slot count fetches the details again", async () => {
    await createWatch(db, { chatId: USER, criteria: JONAITIS, untilDate: null }, NOW);
    oneDay(DAY, [otherDoctor]);
    await run();

    // Same earliest time, different count.
    net.reset();
    const fetchJson = net.fetch;
    net.fetch = async (input, init) => {
      const res = await fetchJson(input, init);
      if (!String(input).includes("/searches/appointments/times")) return res;
      const body = (await res.json()) as any;
      body.data = body.data.map((g: any) => ({ ...g, periodTimesCount: 4 }));
      return Response.json(body);
    };
    await run({ now: NOW + 15 * MIN });
    expect(detailCalls()).toBe(2);
    net.fetch = fetchJson;

    // An earlier slot appears: earliest time changed, details fetched, one digest.
    net.reset();
    oneDay(DAY, [{ id: 2, date: lt(DAY + "T08:00") }, otherDoctor]);
    expect(await run({ now: NOW + 30 * MIN })).toMatchObject({ notificationsSent: 1 });
    expect(detailCalls()).toBe(2);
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
    // Summary only (no slots): each group costs 1 request; a group starts while 4 remain, so 8 fits 5 groups.
    expect(await run({ budget: 8 })).toMatchObject({ groupsChecked: 5, groupsDeferred: 7 });
    expect(await run({ now: NOW + 5 * MIN, budget: 8 })).toMatchObject({ groupsChecked: 5, groupsDeferred: 2 });
    expect(await run({ now: NOW + 10 * MIN, budget: 8 })).toMatchObject({ groupsChecked: 2, groupsDeferred: 0 });
    // The first five are due again at +15 min.
    net.reset();
    expect(await run({ now: NOW + 15 * MIN, budget: 8 })).toMatchObject({ groupsChecked: 5 });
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
    // One group per run (budget 4, a group starts only while 4 remain): every group gets older than 30 min.
    for (let t = 0; t <= 60; t += 5) await run({ now: NOW + t * MIN, budget: 4 });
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
