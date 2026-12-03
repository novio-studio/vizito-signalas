import { beforeEach, describe, expect, it } from "vitest";
import type { WatchCriteria } from "../src/check/criteria";
import { RUNS_KEPT, runChecks } from "../src/check/run";
import { handleUpdate, type Update } from "../src/bot/handler";
import * as texts from "../src/bot/texts";
import { handleWebhook, SECRET_HEADER, setupWebhook } from "../src/bot/webhook";
import { createWatch, ensureUser, MAX_ACTIVE_WATCHES } from "../src/db/watches";
import type { Env } from "../src/env";
import { createTestDb } from "./d1";

const NOW = Date.parse("2026-11-21T12:00:00+02:00");
const ADMIN = 111;
const ALICE = 222;
const BOB = 333;
const SECRET = "test_webhook-secret";
const CRITERIA: WatchCriteria = {
  municipalityId: 6,
  organizationId: 1000097423,
  professionCode: 221221,
  label: "Kardiologas",
  organizationName: "VšĮ „Kauno klinikos“",
};

interface Call {
  method: string;
  body: any;
}

let db: D1Database;
let env: Env;
let calls: Call[];
let updateId = 0;

const fakeFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  calls.push({ method: url.pathname.split("/").pop()!, body: JSON.parse(String(init?.body)) });
  return Response.json({ ok: true, result: { message_id: 1 } });
};

const sent = () => calls.filter((c) => c.method === "sendMessage").map((c) => c.body);
const answers = () => calls.filter((c) => c.method === "answerCallbackQuery").map((c) => c.body);
const edits = () => calls.filter((c) => c.method === "editMessageText").map((c) => c.body);
const row = <T>(sql: string, ...args: unknown[]) => db.prepare(sql).bind(...args).first<T>();
const count = async (sql: string, ...args: unknown[]) => (await row<{ n: number }>(sql, ...args))!.n;

function message(chatId: number, text: string, type = "private"): Update {
  return { update_id: ++updateId, message: { message_id: updateId, chat: { id: chatId, type }, text } };
}
function callback(chatId: number, data: string, fromId = chatId): Update {
  return { update_id: ++updateId, callback_query: { id: "cb" + updateId, from: { id: fromId }, message: { message_id: 50, chat: { id: chatId, type: "private" } }, data } };
}
const send = (update: Update) => handleUpdate(env, update, { fetch: fakeFetch, now: NOW });
const status = async (id: number) => (await row<{ status: string }>("SELECT status FROM watches WHERE id = ?", id))?.status;

beforeEach(async () => {
  db = createTestDb();
  env = { DB: db, TELEGRAM_BOT_TOKEN: "123:test-token", ADMIN_CHAT_ID: String(ADMIN), TELEGRAM_WEBHOOK_SECRET: SECRET };
  calls = [];
});

describe("webhook secret", () => {
  function post(headers: Record<string, string> = {}, body: unknown = message(ALICE, "/start")) {
    const waits: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
    const request = new Request("https://x.test/telegram/webhook", { method: "POST", headers, body: JSON.stringify(body) });
    return { response: handleWebhook(request, env, ctx, { fetch: fakeFetch, now: NOW }), waits };
  }

  it("rejects a missing or wrong secret without touching the database", async () => {
    for (const headers of [{} as Record<string, string>, { [SECRET_HEADER]: "wrong" }, { [SECRET_HEADER]: SECRET + "x" }]) {
      const { response, waits } = post(headers);
      expect((await response).status).toBe(401);
      expect(waits).toHaveLength(0);
    }
    expect(await count("SELECT COUNT(*) AS n FROM users")).toBe(0);
  });

  it("rejects everything when no secret is configured", async () => {
    env.TELEGRAM_WEBHOOK_SECRET = undefined;
    expect((await post({ [SECRET_HEADER]: "" }).response).status).toBe(401);
  });

  it("answers 200 immediately and processes the update in the background", async () => {
    const { response, waits } = post({ [SECRET_HEADER]: SECRET });
    expect((await response).status).toBe(200);
    await Promise.all(waits);
    expect(await count("SELECT COUNT(*) AS n FROM users WHERE chat_id = ?", ALICE)).toBe(1);
    expect(sent()[0].reply_markup.keyboard.flat().map((b: any) => b.text)).toEqual([texts.BTN_NEW, texts.BTN_LIST, texts.BTN_HELP]);
  });

  it("answers 200 to a malformed body", async () => {
    const waits: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => waits.push(p) } as unknown as ExecutionContext;
    const request = new Request("https://x.test/telegram/webhook", { method: "POST", headers: { [SECRET_HEADER]: SECRET }, body: "{" });
    expect((await handleWebhook(request, env, ctx)).status).toBe(200);
    expect(waits).toHaveLength(0);
  });
});

describe("messages", () => {
  it("ignores non-private chats", async () => {
    await send(message(-100, "/start", "group"));
    await send(message(-100, "/start", "supergroup"));
    expect(calls).toHaveLength(0);
    expect(await count("SELECT COUNT(*) AS n FROM users")).toBe(0);
  });

  it("upserts the user on any message and answers unknown text with the menu", async () => {
    await send(message(ALICE, "labas"));
    await send(message(ALICE, "dar kartą"));
    expect(await count("SELECT COUNT(*) AS n FROM users WHERE chat_id = ?", ALICE)).toBe(1);
    expect(sent()[1]).toMatchObject({ text: texts.UNKNOWN_TEXT, reply_markup: texts.MENU });
  });

  it("formats the last check time relative to now in Vilnius", () => {
    const at = (local: string) => Date.parse(local + "+02:00");
    const rel = (local: string) => texts.relativeVilniusTime(at(local), NOW);
    expect(rel("2026-11-21T11:59:30")).toBe("ką tik");
    expect(rel("2026-11-21T11:55:00")).toBe("prieš 5 min.");
    expect(rel("2026-11-21T11:00:59")).toBe("prieš 59 min.");
    expect(rel("2026-11-21T00:05:00")).toBe("šiandien 00:05");
    expect(rel("2026-11-20T23:59:00")).toBe("vakar 23:59");
    expect(rel("2026-11-20T00:00:00")).toBe("vakar 00:00");
    expect(rel("2026-11-19T23:59:00")).toBe("lapkričio 19 d. 23:59");
  });

  it("uses the requested copy", () => {
    expect(texts.START_TEXT).toContain("Užsiregistruoti reikės jums patiems e.sveikata svetainėje – aš tik pranešu, kad laikas atsirado.");
    expect(texts.HELP_TEXT).toContain(`<b>❓ Kaip tai veikia</b>

• Pasirinkite gydytoją (specialybę arba konkretų gydytoją), vietą, gydymo įstaigą ir laikotarpį: iki kada ir nuo kada jums tinka vizitas.
• Laisvų laikų e.sveikata ieškau kas 15 minučių visame jūsų laikotarpyje.
• Kai rasiu, atsiųsiu vieną žinutę su anksčiausiais laikais. Vėliau rašysiu tik tada, kai atsiras dar ankstesnis laikas.
• Jei laikas netinka, paspauskite „Netinka – ieškoti toliau“ – tada pranešiu apie kiekvieną naujai atsiradusį laiką jūsų laikotarpyje, ne tik apie ankstesnius. Apie jau esančius laikus nebepranešiu.
• Kai užsiregistruosite, paspauskite „✅ Užsiregistravau“ – stebėjimą sustabdysiu. Vėliau jį galėsite tęsti.
• Paspaudę „Registruotis“, pateksite į e.sveikata. Ten reikės prisijungti ir patvirtinti registraciją.
• Kai baigsis jūsų pasirinktas terminas, pranešiu ir pasiūlysiu stebėti toliau.
• Vienu metu galite turėti iki 3 aktyvių stebėjimų.

<b>🌐 Nuorodos</b>`);
    expect(texts.HELP_TEXT).toContain("(pvz. Safari ar Chrome)");
    expect(texts.HELP_TEXT).toContain(
      "Saugau tik jūsų Telegram pokalbio numerį ir stebėjimų nustatymus (kokio gydytojo ar specialybės ir kokiam laikotarpiui ieškote). Nesaugau vardų, asmens kodų ar jūsų e.sveikata duomenų. Duomenys naudojami tik pranešimams siųsti ir niekam neperduodami.",
    );
    expect(texts.START_TEXT).toContain("\n\nPrivatumo politika: https://vizitosignalas.lt/privatumas\n\n");
    expect(texts.HELP_TEXT).toMatch(/parašykite \/delete\.\n☕ Paremti: https:\/\/ko-fi\.com\/noviostudio\nPrivatumo politika: https:\/\/vizitosignalas\.lt\/privatumas$/);
    // The consent text is approved word for word, including its "pvz.,".
    for (const text of (Object.values(texts) as unknown[]).filter((v): v is string => typeof v === "string" && v !== texts.CONSENT_TEXT)) {
      expect(text).not.toMatch(/Jūs|Jum|pvz\.,|pvz\.\./);
    }
  });

  it("never mentions IPR in user-facing text", () => {
    for (const text of [texts.START_TEXT, texts.HELP_TEXT, texts.NO_WATCHES, texts.UNKNOWN_TEXT, texts.LIMIT_REACHED, texts.DELETE_ALL_ASK]) {
      expect(text).not.toMatch(/\bIPR\b/i);
    }
  });

  it("lists one message per watch with toggle and delete buttons", async () => {
    await ensureUser(db, ALICE, false, NOW);
    const a = await createWatch(db, { chatId: ALICE, criteria: CRITERIA, untilDate: "2027-03-15" }, NOW);
    const b = await createWatch(db, { chatId: ALICE, criteria: { ...CRITERIA, label: undefined }, untilDate: null }, NOW);
    await db.prepare("UPDATE watches SET status = 'paused' WHERE id = ?").bind(b).run();
    await db.prepare("UPDATE watches SET last_checked_at = ? WHERE id = ?").bind(NOW, a).run();
    await send(message(ALICE, texts.BTN_LIST));
    const [first, second] = sent();
    expect(first.text).toContain("<b>📌 Kardiologas · Kauno klinikos</b>");
    expect(first.text).toContain("🗓️ Iki 2027 m. kovo 15 d.");
    expect(first.text).toContain("🕒 Tikrinta: ką tik");
    expect(first.text).not.toContain("📅");
    expect(first.reply_markup.inline_keyboard[0].map((x: any) => x.callback_data)).toEqual([`p:${a}`, `d:${a}`]);
    expect(second.text).toContain("🗓️ Bet kuri data");
    expect(second.text).toContain(`<b>📌 Stebėjimas Nr. ${b} · Kauno klinikos</b>`);
    expect(second.text).toContain("🕒 Dar netikrinta");
    expect(second.text).toContain("Pristabdyta");
    expect(second.reply_markup.inline_keyboard[0].map((x: any) => x.callback_data)).toEqual([`r:${b}`, `d:${b}`]);
  });

  it("shows the empty state", async () => {
    await send(message(ALICE, texts.BTN_LIST));
    expect(sent()).toEqual([expect.objectContaining({ text: texts.NO_WATCHES })]);
  });
});

describe("callback ownership", () => {
  let aliceWatch: number;
  beforeEach(async () => {
    await ensureUser(db, ALICE, false, NOW);
    await ensureUser(db, BOB, false, NOW);
    aliceWatch = await createWatch(db, { chatId: ALICE, criteria: CRITERIA, untilDate: null }, NOW);
  });

  it("another chat cannot pause, delete or inspect someone else's watch", async () => {
    for (const data of [`p:${aliceWatch}`, `d:${aliceWatch}`, `dy:${aliceWatch}`, `dn:${aliceWatch}`]) await send(callback(BOB, data));
    expect(await status(aliceWatch)).toBe("active");
    expect(answers().every((a) => a.text === texts.WATCH_NOT_FOUND)).toBe(true);
    expect(edits().some((e) => e.text.includes("Kardiologas"))).toBe(false);
  });

  it("ignores a button pressed by a different user than the chat", async () => {
    await send(callback(ALICE, `dy:${aliceWatch}`, BOB));
    expect(await status(aliceWatch)).toBe("active");
    expect(calls.map((c) => c.method)).toEqual(["answerCallbackQuery"]);
  });

  it("Netinka – ieškoti toliau: only the owner switches the watch, a second press changes nothing", async () => {
    const mode = async () => (await row<{ notify_mode: string }>("SELECT notify_mode FROM watches WHERE id = ?", aliceWatch))?.notify_mode;
    await send(callback(BOB, texts.keepSearchingData(aliceWatch)));
    expect(await mode()).toBe("earlier");
    expect(sent()).toHaveLength(0);
    expect(edits()).toHaveLength(0);

    await send(callback(ALICE, texts.keepSearchingData(aliceWatch)));
    expect(await mode()).toBe("any");
    expect(sent().map((m) => [m.chat_id, m.text])).toEqual([[ALICE, texts.KEEP_SEARCHING_OK]]);
    await send(callback(ALICE, texts.keepSearchingData(aliceWatch)));
    expect(await mode()).toBe("any");
    expect(sent()).toHaveLength(1);
    expect(edits()).toHaveLength(0);
    expect(answers()).toHaveLength(3);
  });

  it("Užsiregistravau: pauses the owner's watch and counts once; a second press and a foreign watch are not counted", async () => {
    const booked = async () => (await row<{ n: number | null }>("SELECT SUM(bookings_reported) AS n FROM daily_stats"))!.n ?? 0;
    await send(callback(BOB, texts.bookedData(aliceWatch)));
    expect(await status(aliceWatch)).toBe("active");
    expect(await booked()).toBe(0);
    expect(sent()).toHaveLength(0);

    await send(callback(ALICE, texts.bookedData(aliceWatch)));
    expect(await status(aliceWatch)).toBe("paused");
    expect(await booked()).toBe(1);
    expect(sent().map((m) => [m.chat_id, m.text, m.reply_markup.inline_keyboard])).toEqual([
      [ALICE, texts.BOOKED_OK, [[{ text: "▶️ Tęsti stebėjimą", callback_data: `r:${aliceWatch}` }]]],
    ]);

    // An immediate double tap is swallowed by the chat_limits guard.
    await send(callback(ALICE, texts.bookedData(aliceWatch)));
    expect(sent()).toHaveLength(1);
    // A later press on the already paused watch: the same reply, no count. The digest itself is never edited.
    await handleUpdate(env, callback(ALICE, texts.bookedData(aliceWatch)), { fetch: fakeFetch, now: NOW + 60_000 });
    expect(await status(aliceWatch)).toBe("paused");
    expect(await booked()).toBe(1);
    expect(sent().map((m) => m.text)).toEqual([texts.BOOKED_OK, texts.BOOKED_OK]);
    expect(edits()).toHaveLength(0);
    expect(answers()).toHaveLength(4);

    await send(message(ADMIN, "/stats"));
    expect(sent().at(-1).text.match(/pranešta apie užsiregistravimą: \d+/g)).toEqual(["pranešta apie užsiregistravimą: 1", "pranešta apie užsiregistravimą: 1"]);
  });

  it("Užsiregistravau: a deleted watch is ignored; Tęsti stebėjimą resumes", async () => {
    await send(callback(ALICE, texts.bookedData(aliceWatch)));
    await send(callback(ALICE, `r:${aliceWatch}`));
    expect(await status(aliceWatch)).toBe("active");
    expect(edits().at(-1).text).toContain("Kardiologas");

    await send(callback(ALICE, `dy:${aliceWatch}`));
    calls = [];
    await send(callback(ALICE, texts.bookedData(aliceWatch)));
    expect(calls.map((c) => c.method)).toEqual(["answerCallbackQuery"]);
    expect(await count("SELECT COUNT(*) AS n FROM daily_stats WHERE bookings_reported > 0")).toBe(1);
  });

  it("owner can pause, resume and delete with confirmation", async () => {
    await send(callback(ALICE, `p:${aliceWatch}`));
    expect(await status(aliceWatch)).toBe("paused");
    await send(callback(ALICE, `r:${aliceWatch}`));
    expect(await status(aliceWatch)).toBe("active");

    await send(callback(ALICE, `d:${aliceWatch}`));
    expect(await status(aliceWatch)).toBe("active");
    const ask = edits().at(-1);
    expect(ask.reply_markup.inline_keyboard[0].map((b: any) => [b.text, b.callback_data])).toEqual([
      ["Taip, ištrinti", `dy:${aliceWatch}`],
      ["Ne", `dn:${aliceWatch}`],
    ]);
    await send(callback(ALICE, `dn:${aliceWatch}`));
    expect(await status(aliceWatch)).toBe("active");
    await db.prepare("INSERT INTO notified VALUES (?, 'x', ?)").bind(aliceWatch, NOW).run();
    await send(callback(ALICE, `dy:${aliceWatch}`));
    expect(await status(aliceWatch)).toBeUndefined();
    expect(await count("SELECT COUNT(*) AS n FROM notified")).toBe(0);
  });
});

describe("MAX_ACTIVE_WATCHES on resume", () => {
  it("refuses to resume beyond the limit and leaves the watch paused", async () => {
    await ensureUser(db, ALICE, false, NOW);
    const paused = await createWatch(db, { chatId: ALICE, criteria: CRITERIA, untilDate: null }, NOW);
    await send(callback(ALICE, `p:${paused}`));
    for (let i = 0; i < MAX_ACTIVE_WATCHES; i++) await createWatch(db, { chatId: ALICE, criteria: { ...CRITERIA, municipalityId: 10 + i }, untilDate: null }, NOW);
    calls = [];
    await send(callback(ALICE, `r:${paused}`));
    expect(await status(paused)).toBe("paused");
    expect(answers()).toEqual([expect.objectContaining({ text: texts.LIMIT_REACHED, show_alert: true })]);
    expect(edits()).toHaveLength(0);
  });
});

describe("/delete", () => {
  it("asks first, then removes user, watches and notified rows of that user only", async () => {
    await ensureUser(db, ALICE, false, NOW);
    await ensureUser(db, BOB, false, NOW);
    const a = await createWatch(db, { chatId: ALICE, criteria: CRITERIA, untilDate: null }, NOW);
    const b = await createWatch(db, { chatId: BOB, criteria: CRITERIA, untilDate: null }, NOW);
    await db.prepare("INSERT INTO notified VALUES (?, 'x', ?), (?, 'y', ?)").bind(a, NOW, b, NOW).run();

    await send(message(ALICE, "/delete"));
    expect(sent().at(-1).reply_markup.inline_keyboard[0].map((x: any) => x.callback_data)).toEqual(["ua:y", "ua:n"]);
    expect(await count("SELECT COUNT(*) AS n FROM watches WHERE chat_id = ?", ALICE)).toBe(1);

    await send(callback(ALICE, "ua:n"));
    expect(await count("SELECT COUNT(*) AS n FROM watches WHERE chat_id = ?", ALICE)).toBe(1);

    await send(callback(ALICE, "ua:y"));
    expect(await count("SELECT COUNT(*) AS n FROM users WHERE chat_id = ?", ALICE)).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM watches WHERE chat_id = ?", ALICE)).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM notified WHERE watch_id = ?", a)).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM watches WHERE chat_id = ?", BOB)).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM notified WHERE watch_id = ?", b)).toBe(1);
    expect(sent().at(-1).reply_markup).toEqual({ remove_keyboard: true });
  });
});

describe("admin commands", () => {
  it("behave as unknown commands for everyone except ADMIN_CHAT_ID", async () => {
    for (const cmd of ["/admin", "/stats", "/health", "/queue", "/pause", "/resume"]) await send(message(ALICE, cmd));
    expect(sent().every((m) => m.text === texts.UNKNOWN_TEXT)).toBe(true);
    expect(await row("SELECT value FROM settings WHERE key = 'checks_paused'")).toBeNull();
  });

  it("work for the admin", async () => {
    await ensureUser(db, ALICE, false, NOW);
    await createWatch(db, { chatId: ALICE, criteria: CRITERIA, untilDate: null }, NOW);
    await runChecks(env, { fetch: async () => Response.json({ data: [], links: {}, meta: {} }), now: NOW - 60_000, log: () => {} });

    await send(message(ADMIN, "/admin"));
    expect(sent().at(-1).text.match(/^\/\w+/gm)).toEqual(["/admin", "/stats", "/health", "/queue", "/pause", "/resume"]);

    await send(message(ADMIN, "/stats"));
    expect(sent().at(-1).text).toMatch(/Naudotojai: 2[\s\S]*aktyvūs 1[\s\S]*grupės \(aktyvios\): 1/);

    await send(message(ADMIN, "/health"));
    expect(sent().at(-1).text).toMatch(/Paskutinis paleidimas: 2026-11-21 11:59[\s\S]*patikrinta 1/);
    expect(sent().at(-1).text).not.toMatch(/\bIPR\b/i);

    await send(message(ADMIN, "/queue"));
    expect(sent().at(-1).text).toContain("Kardiologas");

    await send(message(ADMIN, "/pause@vizito_bot"));
    expect(await row("SELECT value FROM settings WHERE key = 'checks_paused'")).toEqual({ value: "1" });
    expect((await runChecks(env, { fetch: fakeFetch, now: NOW, log: () => {} })).skipped).toBe("paused");
    await send(message(ADMIN, "/resume"));
    expect(await row("SELECT value FROM settings WHERE key = 'checks_paused'")).toBeNull();
  });
});

describe("runs table", () => {
  it("keeps only the latest RUNS_KEPT rows", async () => {
    await db.prepare("INSERT INTO settings VALUES ('checks_paused', '1')").run();
    for (let i = 0; i < RUNS_KEPT + 5; i++) await runChecks(env, { fetch: fakeFetch, now: NOW + i, log: () => {} });
    expect(await count("SELECT COUNT(*) AS n FROM runs")).toBe(RUNS_KEPT);
    expect(await row("SELECT MIN(started_at) AS m FROM runs")).toEqual({ m: NOW + 5 });
  });
});

describe("/dev/setup-webhook", () => {
  it("sets webhook and commands without leaking secrets", async () => {
    const response = await setupWebhook(env, "https://abc.trycloudflare.com/whatever", fakeFetch);
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).not.toContain(SECRET);
    expect(body).not.toContain("test-token");
    const [hook, user, admin, short, long] = calls;
    expect(hook).toEqual({
      method: "setWebhook",
      body: { url: "https://abc.trycloudflare.com/telegram/webhook", secret_token: SECRET, allowed_updates: ["message", "callback_query"] },
    });
    expect(user!.body.commands.map((c: any) => c.command)).toEqual(["start", "pagalba", "delete"]);
    expect(admin!.body.scope).toEqual({ type: "chat", chat_id: ADMIN });
    expect(admin!.body.commands.map((c: any) => c.command)).toEqual(["start", "pagalba", "delete", "admin", "stats", "health", "queue", "pause", "resume"]);
    expect(short).toEqual({
      method: "setMyShortDescription",
      body: { short_description: "Praneša, kai e.sveikata atsiranda laisvas laikas pas jūsų gydytoją. Nemokama." },
    });
    expect(long).toEqual({
      method: "setMyDescription",
      body: {
        description:
          "Sveiki! Aš – Vizito signalas.\n\nPasirinkite gydytoją, vietą ir iki kada jums tinka vizitas – kas 15 minučių tikrinsiu e.sveikata ir parašysiu, kai atsiras laisvas laikas.\n\nRegistruojatės patys e.sveikata svetainėje. Naudotis nemokama. Nesaugau vardų ir asmens kodų.\n\nNorėdami pradėti, spauskite mygtuką apačioje.",
      },
    });
    expect(long!.body.description.length).toBeLessThanOrEqual(512);
    expect(short!.body.short_description.length).toBeLessThanOrEqual(120);
    expect(JSON.parse(body).profile).toEqual({ shortDescription: { ok: true }, description: { ok: true } });
  });

  it("reports a failed profile call without failing the setup", async () => {
    const failing: typeof fetch = async (input, init) =>
      String(input).endsWith("/setMyDescription")
        ? Response.json({ ok: false, error_code: 400, description: "Bad Request: description is too long" }, { status: 400 })
        : fakeFetch(input, init);
    const response = await setupWebhook(env, "https://abc.trycloudflare.com", failing);
    expect(response.status).toBe(200);
    const { profile } = (await response.json()) as any;
    expect(profile.shortDescription).toEqual({ ok: true });
    expect(profile.description.ok).toBe(false);
    expect(profile.description.error).toContain("too long");
  });

  it("requires an https url", async () => {
    expect((await setupWebhook(env, null, fakeFetch)).status).toBe(400);
    expect((await setupWebhook(env, "http://x.test", fakeFetch)).status).toBe(400);
    expect(calls).toHaveLength(0);
  });
});
