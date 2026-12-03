import { beforeEach, describe, expect, it } from "vitest";
import { handleUpdate, type Update } from "../src/bot/handler";
import { RATE_LIMIT } from "../src/bot/limits";
import * as texts from "../src/bot/texts";
import worker from "../src/index";
import type { WatchCriteria } from "../src/check/criteria";
import { runChecks } from "../src/check/run";
import { createWatch, ensureUser, EXPIRED_KEPT_MS, MAX_ACTIVE_WATCHES, recordConsent } from "../src/db/watches";
import type { Env } from "../src/env";
import { createTestDb } from "./d1";

const ORG = 1000097423;
const ADMIN = 111;
const ALICE = 222;
const BOB = 333;
/** Epoch ms for a Europe/Vilnius wall-clock time in winter (UTC+2). */
const lt = (local: string) => Date.parse(local + ":00+02:00");
const NOW = lt("2026-12-10T12:00");

const CARDIO: WatchCriteria = {
  municipalityId: 6,
  organizationId: ORG,
  professionCode: 221221,
  paymentType: 0,
  referralNeedType: 0,
  label: "Kardiologas",
  organizationName: "VšĮ „Kauno klinikos“",
};
const other = (i: number): WatchCriteria => ({ ...CARDIO, professionCode: 300000 + i });

interface Call {
  url: URL;
  body: any;
}

/** IPR with one slot per run (or none) and a Telegram whose answer per chat can be programmed. */
class FakeNet {
  calls: Call[] = [];
  slotAt: number | null = null;
  /** Telegram answer for a chat; default ok. */
  telegram: (chatId: number, call: number) => Response | null = () => null;
  private telegramCalls = 0;

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    this.calls.push({ url, body });
    if (url.hostname === "api.telegram.org") {
      return this.telegram(Number(body?.chat_id), this.telegramCalls++) ?? Response.json({ ok: true, result: { message_id: 77 } });
    }
    const slot = this.slotAt;
    switch (url.pathname) {
      case "/api/searches/appointments/times":
        return Response.json({
          data:
            slot === null
              ? []
              : [
                  {
                    practitionerId: null,
                    healthcareServiceId: 145,
                    healthcareServiceName: "Kardiologija (Bendroji) II lygis",
                    fundType: { type: "N", name: null },
                    referralNeed: { type: "T", name: null },
                    organizationId: ORG,
                    organizationName: "Kauno klinikos",
                    earliestTime: slot,
                    periodTimesCount: 1,
                    appointmentMethodId: 1,
                  },
                ],
          links: {},
          meta: {},
        });
      case "/api/appointments/dates/public":
        return Response.json(slot === null ? [] : [{ appointmentDate: slot }]);
      case "/api/appointments/public":
        return Response.json({ data: slot === null ? [] : [{ id: 5, date: slot, specialist: { id: 9000000001, fullName: "Jonas Jonaitis" } }] });
    }
    return new Response("not found", { status: 404 });
  };

  get messages() {
    return this.calls.filter((c) => c.url.hostname === "api.telegram.org" && c.url.pathname.endsWith("/sendMessage")).map((c) => c.body);
  }
  method = (name: string) => this.calls.filter((c) => c.url.hostname === "api.telegram.org" && c.url.pathname.endsWith("/" + name)).map((c) => c.body);
  get summaryCalls() {
    return this.calls.filter((c) => c.url.pathname === "/api/searches/appointments/times").length;
  }
  reset() {
    this.calls = [];
  }
}

const tgError = (status: number, description: string, retryAfter?: number) =>
  Response.json({ ok: false, error_code: status, description, ...(retryAfter !== undefined && { parameters: { retry_after: retryAfter } }) }, { status });

let db: D1Database;
let env: Env;
let net: FakeNet;
let sleeps: number[];
let logs: string[];
let updateId = 0;

const run = (now: number) => runChecks(env, { fetch: net.fetch, now, log: (l) => logs.push(l), sleep: async (ms) => void sleeps.push(ms) });
const row = <T>(sql: string, ...args: unknown[]) => db.prepare(sql).bind(...args).first<T>();
const count = async (sql: string, ...args: unknown[]) => (await row<{ n: number }>(sql, ...args))!.n;
const statusOf = async (id: number) => (await row<{ status: string }>("SELECT status FROM watches WHERE id = ?", id))?.status;
const handle = (update: Update, now: number) => handleUpdate(env, update, { fetch: net.fetch, now, log: (l) => logs.push(l), sleep: async (ms) => void sleeps.push(ms) });
const message = (chatId: number, text: string): Update => ({ update_id: ++updateId, message: { message_id: ++updateId, chat: { id: chatId, type: "private" }, text } });
const callback = (chatId: number, data: string, messageId = 50): Update => ({
  update_id: ++updateId,
  callback_query: { id: "cb" + ++updateId, from: { id: chatId }, message: { message_id: messageId, chat: { id: chatId, type: "private" } }, data },
});

beforeEach(async () => {
  db = createTestDb();
  env = { DB: db, TELEGRAM_BOT_TOKEN: "123:test-token", ADMIN_CHAT_ID: String(ADMIN) };
  net = new FakeNet();
  sleeps = [];
  logs = [];
  await ensureUser(db, ADMIN, true, NOW);
  await ensureUser(db, ALICE, false, NOW);
  await ensureUser(db, BOB, false, NOW);
  await recordConsent(db, ALICE, NOW);
});

describe("watch expiry", () => {
  it("expires after the end of the until date in Vilnius, not UTC, and sends one notice", async () => {
    const id = await createWatch(db, { chatId: ALICE, criteria: CARDIO, untilDate: "2027-03-15" }, NOW);

    // 23:59 on 15 December in Vilnius: still the last day.
    await run(lt("2027-03-15T23:59"));
    expect(await statusOf(id)).toBe("active");
    expect(net.summaryCalls).toBe(1);
    expect(net.messages).toHaveLength(0);

    // 00:30 Vilnius on 16 December is still 15 December in UTC (22:30Z): expired anyway.
    net.reset();
    const at = Date.parse("2027-03-15T22:30:00Z");
    const report = await run(at);
    expect(report.expired).toBe(1);
    expect(await row("SELECT status, expired_at, expiry_notice_sent FROM watches WHERE id = ?", id)).toEqual({ status: "expired", expired_at: at, expiry_notice_sent: 1 });
    expect(net.summaryCalls).toBe(0); // expired watches are not checked
    expect(net.messages).toHaveLength(1);
    const notice = net.messages[0];
    expect(notice.chat_id).toBe(ALICE);
    expect(notice.text).toBe("⌛ Stebėjimas baigėsi\nKardiologas · Kauno klinikos\nIki 2027 m. kovo 15 d. laisvo laiko neradau.");
    expect(notice.reply_markup.inline_keyboard).toEqual([
      [{ text: "🔁 Stebėti dar mėnesį", callback_data: `x:${id}` }],
      [{ text: "➕ Naujas stebėjimas", callback_data: "nw" }],
    ]);
    expect(notice.text).not.toMatch(/\bIPR\b/i);

    // Only one notice, ever.
    net.reset();
    await run(at + 15 * 60_000);
    expect(net.messages).toHaveLength(0);
  });

  it("paused watches expire too; watches without an until date never do", async () => {
    const paused = await createWatch(db, { chatId: ALICE, criteria: CARDIO, untilDate: "2026-12-01" }, NOW);
    await db.prepare("UPDATE watches SET status = 'paused' WHERE id = ?").bind(paused).run();
    const forever = await createWatch(db, { chatId: ALICE, criteria: other(1), untilDate: null }, NOW);
    await run(NOW);
    expect(await statusOf(paused)).toBe("expired");
    expect(await statusOf(forever)).toBe("active");
  });

  it("expired watches do not count toward the limit, show as ended with only delete, and cannot be resumed", async () => {
    const ids: number[] = [];
    for (let i = 0; i < MAX_ACTIVE_WATCHES; i++) ids.push(await createWatch(db, { chatId: ALICE, criteria: other(i), untilDate: "2026-12-05" }, NOW - 9 * 86_400_000));
    await run(NOW);
    for (const id of ids) expect(await statusOf(id)).toBe("expired");
    for (let i = 0; i < MAX_ACTIVE_WATCHES; i++) await createWatch(db, { chatId: ALICE, criteria: other(10 + i), untilDate: null }, NOW);

    net.reset();
    await handle(message(ALICE, texts.BTN_LIST), NOW);
    const card = net.messages.find((m) => m.text.includes("Iki 2026 m. gruodžio 5 d."));
    expect(card.text).toContain("⌛ Baigėsi");
    expect(card.text).not.toContain("Tikrinta");
    // Expired watches come last, after every active one.
    const cards = net.messages.filter((m) => m.text.startsWith("<b>📌"));
    expect(cards.map((m) => m.text.includes("⌛ Baigėsi"))).toEqual([...Array(MAX_ACTIVE_WATCHES).fill(false), ...Array(MAX_ACTIVE_WATCHES).fill(true)]);
    expect(card.reply_markup.inline_keyboard).toEqual([[{ text: "🗑 Ištrinti", callback_data: `d:${ids[0]}` }]]);

    await handle(callback(ALICE, `r:${ids[0]}`), NOW);
    expect(await statusOf(ids[0]!)).toBe("expired");
    expect(net.method("answerCallbackQuery").at(-1).text).toBe(texts.WATCH_EXPIRED);
  });

  it("deletes expired watches 30 days after expiry", async () => {
    const id = await createWatch(db, { chatId: ALICE, criteria: CARDIO, untilDate: "2026-12-05" }, NOW);
    await db.prepare("INSERT INTO notified (watch_id, appointment_id, notified_at) VALUES (?, '9', ?)").bind(id, NOW).run();
    await run(NOW);
    await run(NOW + EXPIRED_KEPT_MS - 60_000);
    expect(await statusOf(id)).toBe("expired");
    await run(NOW + EXPIRED_KEPT_MS);
    expect(await statusOf(id)).toBeUndefined();
    expect(await count("SELECT COUNT(*) AS n FROM notified")).toBe(0);
  });
});

describe("extend button", () => {
  let id: number;
  const today = lt("2027-03-16T09:00");
  beforeEach(async () => {
    id = await createWatch(db, { chatId: ALICE, criteria: CARDIO, untilDate: "2027-03-15" }, NOW);
    await db.prepare("UPDATE watches SET frontier_at = '2027-03-12T08:00:00.000Z' WHERE id = ?").bind(id).run();
    await run(today);
    net.reset();
  });

  it("reactivates the watch until today + 1 month with the same criteria", async () => {
    await handle(callback(ALICE, `x:${id}`), today);
    expect(await row("SELECT status, until_date, expired_at, frontier_at, criteria_json FROM watches WHERE id = ?", id)).toEqual({
      status: "active",
      until_date: "2027-04-16",
      expired_at: null,
      frontier_at: null,
      criteria_json: JSON.stringify(CARDIO),
    });
    expect(net.method("answerCallbackQuery")[0].text).toBe("Stebėsiu iki 2027 m. balandžio 16 d.");
    expect(net.method("editMessageText")[0].text).toContain("✅ Stebima");

    // Checked again on the next run.
    net.reset();
    await run(today + 15 * 60_000);
    expect(net.summaryCalls).toBe(1);
  });

  it("respects MAX_ACTIVE_WATCHES", async () => {
    for (let i = 0; i < MAX_ACTIVE_WATCHES; i++) await createWatch(db, { chatId: ALICE, criteria: other(i), untilDate: null }, NOW);
    await handle(callback(ALICE, `x:${id}`), today);
    expect(await statusOf(id)).toBe("expired");
    expect(net.method("answerCallbackQuery")[0]).toMatchObject({ text: texts.LIMIT_REACHED, show_alert: true });
  });

  it("respects the duplicate rule", async () => {
    const twin = await createWatch(db, { chatId: ALICE, criteria: CARDIO, untilDate: "2027-04-16" }, NOW);
    await handle(callback(ALICE, `x:${id}`), today);
    expect(await statusOf(id)).toBe("expired");
    expect(net.method("editMessageText")[0].text).toBe("Toks stebėjimas jau yra.");
    expect(net.messages[0].reply_markup.inline_keyboard[0][0].callback_data).toBe(`p:${twin}`);
  });

  it("an existing user without consent is asked first; accepting extends the watch", async () => {
    await db.prepare("UPDATE users SET consented_at = NULL WHERE chat_id = ?").bind(ALICE).run();
    await handle(callback(ALICE, `x:${id}`), today);
    expect(await statusOf(id)).toBe("expired");
    expect(net.messages.at(-1)).toMatchObject({ text: texts.CONSENT_TEXT, reply_markup: texts.consentButtons(id) });

    await handle(callback(ALICE, `c:y:${id}`, 60), today);
    expect(await row("SELECT consented_at FROM users WHERE chat_id = ?", ALICE)).toEqual({ consented_at: today });
    expect(await statusOf(id)).toBe("active");
    expect(net.method("editMessageText").at(-1)).toMatchObject({ message_id: 60, text: expect.stringContaining("✅ Stebima") });
  });

  it("another chat cannot extend someone else's watch", async () => {
    await handle(callback(BOB, `x:${id}`), today);
    expect(await statusOf(id)).toBe("expired");
  });

  it("“new watch” starts the wizard", async () => {
    await handle(callback(ALICE, "nw"), today);
    expect(net.messages.at(-1).text).toContain("Kam ieškote vizito?");
  });
});

describe("gone chats", () => {
  beforeEach(() => {
    net.slotAt = lt("2026-12-12T10:00");
  });

  it.each([
    [403, "Forbidden: bot was blocked by the user"],
    [403, "Forbidden: user is deactivated"],
    [400, "Bad Request: chat not found"],
  ])("%i %s: deletes the user and all their data, never retries, and the run goes on", async (status, description) => {
    const aliceWatch = await createWatch(db, { chatId: ALICE, criteria: CARDIO, untilDate: null }, NOW);
    await createWatch(db, { chatId: ALICE, criteria: { ...CARDIO, includeChildren: true }, untilDate: null }, NOW);
    await createWatch(db, { chatId: BOB, criteria: CARDIO, untilDate: null }, NOW);
    await db.prepare("INSERT INTO wizard_state (chat_id, step, data_json, updated_at) VALUES (?, 'who', '{}', ?)").bind(ALICE, NOW).run();
    net.telegram = (chatId) => (chatId === ALICE ? tgError(status, description) : null);

    const report = await run(NOW);
    expect(report.usersRemoved).toBe(1);
    expect(report.notificationsSent).toBe(1); // Bob still notified
    expect(net.messages.filter((m) => m.chat_id === ALICE)).toHaveLength(1); // one attempt, no retry for her second watch
    expect(net.messages.filter((m) => m.chat_id === BOB)).toHaveLength(1);
    expect(sleeps).toEqual([]);
    expect(await row("SELECT 1 AS x FROM users WHERE chat_id = ?", ALICE)).toBeNull();
    expect(await count("SELECT COUNT(*) AS n FROM watches WHERE chat_id = ?", ALICE)).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM notified WHERE watch_id = ?", aliceWatch)).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM wizard_state")).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM removed_users")).toBe(1);
    const removedLog = logs.find((l) => l.includes('"event":"user_removed"'));
    expect(removedLog).toBeDefined();
    // Privacy: only Telegram's reason is logged, never the chat id.
    expect(JSON.parse(removedLog!)).toEqual({ event: "user_removed", reason: expect.stringContaining(description) });
    expect(removedLog).not.toContain(String(ALICE));
  });

  it("other 400 errors keep the user", async () => {
    await createWatch(db, { chatId: ALICE, criteria: CARDIO, untilDate: null }, NOW);
    net.telegram = () => tgError(400, "Bad Request: can't parse entities");
    await run(NOW);
    expect(await row("SELECT 1 AS x FROM users WHERE chat_id = ?", ALICE)).toEqual({ x: 1 });
  });

  it("also when the expiry notice or a bot reply hits a gone chat", async () => {
    await createWatch(db, { chatId: ALICE, criteria: CARDIO, untilDate: "2026-12-01" }, NOW);
    net.telegram = (chatId) => (chatId === ALICE ? tgError(403, "Forbidden: bot was blocked by the user") : null);
    await run(NOW);
    expect(await row("SELECT 1 AS x FROM users WHERE chat_id = ?", ALICE)).toBeNull();

    net.telegram = (chatId) => (chatId === BOB ? tgError(403, "Forbidden: user is deactivated") : null);
    await handle(message(BOB, "/start"), NOW);
    expect(await row("SELECT 1 AS x FROM users WHERE chat_id = ?", BOB)).toBeNull();
    expect(await count("SELECT COUNT(*) AS n FROM removed_users")).toBe(2);
  });

  it("/stats shows expired watches and users removed in the last 7 days", async () => {
    await createWatch(db, { chatId: BOB, criteria: CARDIO, untilDate: "2026-12-01" }, NOW);
    await db.prepare("INSERT INTO removed_users (removed_at, reason) VALUES (?, 'old')").bind(NOW - 8 * 86_400_000).run();
    await createWatch(db, { chatId: ALICE, criteria: CARDIO, untilDate: null }, NOW);
    net.telegram = (chatId) => (chatId === ALICE ? tgError(403, "Forbidden: bot was blocked by the user") : null);
    await run(NOW);
    net.reset();
    await handle(message(ADMIN, "/stats"), NOW);
    expect(net.messages[0].text).toContain("pasibaigę 1");
    expect(net.messages[0].text).toContain("Pašalinti naudotojai (užblokavo botą) per 7 d.: 1");
  });

  it("counts new users, created watches and delivered notifications per Vilnius day", async () => {
    const DAVE = 444;
    const today = async () => row("SELECT * FROM daily_stats WHERE day = '2026-12-10'");
    await ensureUser(db, DAVE, false, NOW);
    await ensureUser(db, DAVE, false, NOW); // an existing user is not counted again
    expect(await today()).toEqual({ day: "2026-12-10", new_users: 4, watches_created: 0, notifications_sent: 0, bookings_reported: 0 });

    await createWatch(db, { chatId: DAVE, criteria: CARDIO, untilDate: null }, NOW);
    net.slotAt = lt("2026-12-12T10:00");
    await run(NOW);
    expect(net.messages).toHaveLength(1);
    expect(await today()).toEqual({ day: "2026-12-10", new_users: 4, watches_created: 1, notifications_sent: 1, bookings_reported: 0 });
    expect(await count("SELECT COUNT(*) AS n FROM daily_stats")).toBe(1);

    await handle(message(ADMIN, "/stats"), NOW);
    expect(net.messages.at(-1).text).toContain("Per 30 d.:\n  nauji naudotojai: 4\n  sukurti stebėjimai: 1\n  išsiųsti pranešimai: 1");
    expect(net.messages.at(-1).text).toContain("Iš viso nuo 2026-12-10:");
  });
});

describe("Telegram 429", () => {
  beforeEach(() => {
    net.slotAt = lt("2026-12-12T10:00");
  });

  it("waits a short retry_after once and then sends", async () => {
    const id = await createWatch(db, { chatId: ALICE, criteria: CARDIO, untilDate: null }, NOW);
    net.telegram = (_chat, n) => (n === 0 ? tgError(429, "Too Many Requests: retry after 3", 3) : null);
    const report = await run(NOW);
    expect(sleeps).toEqual([3000]);
    expect(report.notificationsSent).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM notified WHERE watch_id = ?", id)).toBe(1);
  });

  it("over 10 s: skips the rest of the run's notifications and marks nothing", async () => {
    const a = await createWatch(db, { chatId: ALICE, criteria: CARDIO, untilDate: null }, NOW);
    const b = await createWatch(db, { chatId: BOB, criteria: { ...CARDIO, includeChildren: true }, untilDate: null }, NOW);
    const expiring = await createWatch(db, { chatId: BOB, criteria: other(1), untilDate: "2026-12-01" }, NOW);
    net.telegram = () => tgError(429, "Too Many Requests: retry after 30", 30);

    const report = await run(NOW);
    expect(report.floodStopped).toBe(true);
    expect(report.notificationsSent).toBe(0);
    expect(sleeps).toEqual([]);
    expect(net.messages).toHaveLength(1); // the first attempt only
    expect(net.summaryCalls).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM notified")).toBe(0);
    expect(await row("SELECT frontier_at FROM watches WHERE id = ?", a)).toEqual({ frontier_at: null });
    expect(await row("SELECT expiry_notice_sent FROM watches WHERE id = ?", expiring)).toEqual({ expiry_notice_sent: 0 });
    expect(await row("SELECT 1 AS x FROM users WHERE chat_id = ?", BOB)).toEqual({ x: 1 });

    net.telegram = () => null;
    net.reset();
    const next = await run(NOW + 15 * 60_000);
    expect(next.notificationsSent).toBe(2);
    expect(await row("SELECT expiry_notice_sent FROM watches WHERE id = ?", expiring)).toEqual({ expiry_notice_sent: 1 });
    expect(await count("SELECT COUNT(*) AS n FROM notified WHERE watch_id IN (?, ?)", a, b)).toBe(2);
  });

  it("a second 429 after waiting also stops the run", async () => {
    await createWatch(db, { chatId: ALICE, criteria: CARDIO, untilDate: null }, NOW);
    net.telegram = () => tgError(429, "Too Many Requests: retry after 2", 2);
    const report = await run(NOW);
    expect(sleeps).toEqual([2000]);
    expect(report.floodStopped).toBe(true);
    expect(await count("SELECT COUNT(*) AS n FROM notified")).toBe(0);
  });
});

describe("abuse protection", () => {
  it(`at most ${RATE_LIMIT} updates per minute per chat, one warning per minute`, async () => {
    for (let i = 0; i < RATE_LIMIT; i++) await handle(message(ALICE, "/pagalba"), NOW + i * 100);
    expect(net.messages).toHaveLength(RATE_LIMIT);
    expect(net.messages.every((m) => m.text === texts.HELP_TEXT)).toBe(true);

    for (let i = 0; i < 10; i++) await handle(message(ALICE, "/pagalba"), NOW + 5_000 + i * 100);
    expect(net.messages).toHaveLength(RATE_LIMIT + 1);
    expect(net.messages.at(-1)).toMatchObject({ chat_id: ALICE, text: "Per daug paspaudimų – palaukite minutę." });

    // Other chats are not affected.
    await handle(message(BOB, "/pagalba"), NOW + 6_000);
    expect(net.messages.at(-1)).toMatchObject({ chat_id: BOB, text: texts.HELP_TEXT });

    // Next minute: works again.
    net.reset();
    await handle(message(ALICE, "/pagalba"), NOW + 60_000);
    expect(net.messages).toEqual([expect.objectContaining({ text: texts.HELP_TEXT })]);
  });

  it("limited callbacks are still answered", async () => {
    for (let i = 0; i < RATE_LIMIT; i++) await handle(callback(ALICE, "ua:n", i), NOW + i);
    net.reset();
    await handle(callback(ALICE, "ua:n", 999), NOW + 100);
    await handle(callback(ALICE, "ua:n", 998), NOW + 200);
    expect(net.method("editMessageText")).toHaveLength(0);
    expect(net.method("answerCallbackQuery").map((a) => a.text)).toEqual([texts.RATE_LIMITED, undefined]);
  });

  it("ignores an identical callback on the same message within 2 s, but always answers", async () => {
    const id = await createWatch(db, { chatId: ALICE, criteria: CARDIO, untilDate: null }, NOW);
    await handle(callback(ALICE, `p:${id}`), NOW);
    await handle(callback(ALICE, `p:${id}`), NOW + 1_500);
    expect(net.method("editMessageText")).toHaveLength(1);
    expect(net.method("answerCallbackQuery")).toHaveLength(2);

    // A different button, or another message, is not a double tap.
    await handle(callback(ALICE, `r:${id}`), NOW + 1_600);
    expect(await statusOf(id)).toBe("active");
    await handle(callback(ALICE, `p:${id}`, 51), NOW + 1_700);
    expect(await statusOf(id)).toBe("paused");
    expect(net.method("editMessageText")).toHaveLength(3);

    // The same button again after 2 s counts.
    await handle(callback(ALICE, `r:${id}`, 51), NOW + 1_800);
    await handle(callback(ALICE, `r:${id}`, 51), NOW + 3_900);
    expect(net.method("editMessageText")).toHaveLength(5);
    expect(net.method("answerCallbackQuery")).toHaveLength(6);
  });

  it("answers the callback even when handling throws", async () => {
    const id = await createWatch(db, { chatId: ALICE, criteria: CARDIO, untilDate: null }, NOW);
    await db.exec("DROP TABLE notified"); // deleting the watch now fails before any answer
    await expect(handle(callback(ALICE, `dy:${id}`), NOW)).rejects.toThrow();
    expect(net.method("answerCallbackQuery")).toHaveLength(1);
  });

  it("/delete also removes the chat's rate-limit row", async () => {
    await handle(message(ALICE, "/delete"), NOW);
    await handle(callback(ALICE, "ua:y"), NOW + 1);
    expect(await count("SELECT COUNT(*) AS n FROM chat_limits WHERE chat_id = ?", ALICE)).toBe(0);
  });
});

describe("honest expiry notice", () => {
  it("one plural helper for the number of free times", () => {
    const cases: [number, string][] = [
      [1, "1 laisvą laiką"], [2, "2 laisvus laikus"], [9, "9 laisvus laikus"], [10, "10 laisvų laikų"], [11, "11 laisvų laikų"],
      [19, "19 laisvų laikų"], [20, "20 laisvų laikų"], [21, "21 laisvą laiką"], [22, "22 laisvus laikus"], [101, "101 laisvą laiką"],
      [111, "111 laisvų laikų"], [112, "112 laisvų laikų"],
    ];
    for (const [n, phrase] of cases) expect(texts.freeSlotsAccusative(n)).toBe(phrase);
  });

  it("tells how many free times were sent when there were some", async () => {
    const id = await createWatch(db, { chatId: ALICE, criteria: CARDIO, untilDate: "2026-12-05" }, NOW);
    for (const a of ["1", "2", "3"]) await db.prepare("INSERT INTO notified (watch_id, appointment_id, notified_at) VALUES (?, ?, ?)").bind(id, a, NOW).run();
    await run(NOW);
    expect(net.messages[0].text).toBe(
      "⌛ Stebėjimas baigėsi\nKardiologas · Kauno klinikos\nIki 2026 m. gruodžio 5 d. pranešiau apie 3 laisvus laikus. Jei dar neužsiregistravote – galite stebėti toliau.",
    );
  });
});

describe("/dev/age", () => {
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
  const get = (path: string, devMode?: string) => worker.fetch!(new Request("https://x" + path) as any, { ...env, DEV_MODE: devMode }, ctx);

  it("sets until_date to yesterday in Vilnius so the next run expires the watch", async () => {
    const id = await createWatch(db, { chatId: ALICE, criteria: CARDIO, untilDate: null }, NOW);
    const res = await get(`/dev/age?id=${id}`, "1");
    expect(res.status).toBe(200);
    const { until_date } = (await res.json()) as { until_date: string };
    const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Vilnius" }).format(Date.now());
    expect(until_date).toBe(new Date(Date.parse(today + "T00:00:00Z") - 86_400_000).toISOString().slice(0, 10));
    expect(await row("SELECT until_date FROM watches WHERE id = ?", id)).toEqual({ until_date });
    await run(Date.now());
    expect(await statusOf(id)).toBe("expired");
    expect((await get("/dev/age?id=999999", "1")).status).toBe(404);
    expect((await get("/dev/age?id=abc", "1")).status).toBe(400);
  });

  it("does not exist unless DEV_MODE is '1'", async () => {
    const id = await createWatch(db, { chatId: ALICE, criteria: CARDIO, untilDate: null }, NOW);
    for (const mode of [undefined, "0", "true"]) expect((await get(`/dev/age?id=${id}`, mode)).status).toBe(404);
    expect(await row("SELECT until_date FROM watches WHERE id = ?", id)).toEqual({ until_date: null });
  });
});
