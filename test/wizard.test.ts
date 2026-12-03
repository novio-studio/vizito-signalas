import { beforeEach, describe, expect, it } from "vitest";
import { isGeneralService, queryKey, shortServiceName, type WatchCriteria } from "../src/check/criteria";
import { MAX_CALENDAR_GROUPS, runChecks } from "../src/check/run";
import { handleUpdate, type Update } from "../src/bot/handler";
import * as texts from "../src/bot/texts";
import { CANCELLED_TEXT, DUPLICATE_WATCH, orgLabel, SERVICE_HELP, SERVICE_HELP_NO_GENERAL, serviceButtonLabel, DOCTOR_NO_SLOTS, DOCTOR_NOT_FOUND, DOCTORS_UNAVAILABLE, EXPIRED_TEXT, LOADING_SAVE, LOADING_SEARCH, LOADING_SLOTS, NOTHING_FOUND, parseUntilDate, WIZARD_TTL_MS } from "../src/bot/wizard";
import { createWatch, ensureUser, MAX_ACTIVE_WATCHES, recordConsent } from "../src/db/watches";
import type { Env } from "../src/env";
import { maybeRefreshInstitutions } from "../src/ipr/refresh";
import { IprClient } from "../src/ipr/client";
import { searchByName } from "../src/ipr/reference";
import { getSpecialists, parseSpecialists, searchSpecialists, stripInstitution } from "../src/ipr/specialists";
import { createTestDb } from "./d1";

const NOW = Date.parse("2026-11-21T12:00:00+02:00");
const lt = (local: string) => Date.parse(local + ":00+02:00");
const ADMIN = 111;
const USER = 222;
const KK = 1000097423;

interface SummaryRow {
  org: number;
  name: string;
  service: string;
  serviceId: number;
  earliest: number;
  referral?: "T";
  fund?: "M";
}

/** Fake Telegram + IPR. Records every request. */
class FakeNet {
  calls: { url: URL; method: string; body?: any }[] = [];
  nextMessageId = 100;
  summary: SummaryRow[] = [];
  iprDown = false;
  specialists: { id: number; fullName: string; spcAsmVardas: string; spcAsmPavarde: string; institution: { istgId: number } }[] = [];

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const method = url.pathname.split("/").pop()!;
    this.calls.push({ url, method, body });
    if (url.hostname === "api.telegram.org") {
      return Response.json({ ok: true, result: method === "sendMessage" ? { message_id: this.nextMessageId++ } : true });
    }
    if (this.iprDown) return new Response("down", { status: 503 });
    switch (url.pathname) {
      case "/api/searchesNew/municipalities":
        return Response.json({
          data: [
            { pavadinimas: "Kauno m. sav.", code: null, admId: 6 },
            { pavadinimas: "Kauno r. sav.", code: null, admId: 26 },
            { pavadinimas: "Utenos r. sav.", code: null, admId: 48 },
            { pavadinimas: "Šiaulių m. sav.", code: null, admId: 11 },
          ],
        });
      case "/api/searchesNew/professions":
        return Response.json({
          data: [
            { code: "221", name: "Gydytojai", id: 7018 },
            { code: "221234", name: "Gydytojas psichiatras", id: 7060 },
            { code: "221260", name: "Gydytojas vaikų ir paauglių psichiatras", id: 7086 },
            { code: "221228", name: "Gydytojas oftalmologas", id: 7036 },
            { code: "221249", name: "Gydytojas urologas", id: 7075 },
            { code: "221227", name: "Gydytojas neurologas", id: 7053 },
            { code: "221259", name: "Gydytojas vaikų neurologas", id: 7085 },
            { code: "221226", name: "Gydytojas neurochirurgas", id: 7052 },
          ],
        });
      case "/api/searchesNew/institutions":
        return Response.json({
          data: [
            { istgId: KK, istgPavadinimas: "\tLietuvos sveikatos mokslų universiteto ligoninė Kauno klinikos", nameExt: "\tLietuvos sveikatos mokslų universiteto ligoninė Kauno klinikos, Kaunas, Eivenių g. 2", municipalityId: 6 },
            { istgId: 555, istgPavadinimas: "VšĮ Šančių šeimos klinika", nameExt: "VšĮ Šančių šeimos klinika, Kaunas, Kranto g. 1", municipalityId: 6 },
            { istgId: 6568091439, istgPavadinimas: "UAB Žaliakalnio poliklinika", nameExt: "UAB Žaliakalnio poliklinika, Kaunas, Savanorių pr. 1", municipalityId: 6 },
            { istgId: 9374768178, istgPavadinimas: "UAB Žaliakalnio poliklinika", nameExt: "UAB Žaliakalnio poliklinika, Kaunas, Kovo 11-osios g. 5", municipalityId: 6 },
            { istgId: 1359175019, istgPavadinimas: "VšĮ Kauno miesto poliklinika", nameExt: "VšĮ Kauno miesto poliklinika, Kaunas, Šilainių pl. 18", municipalityId: 6 },
            { istgId: 1359175020, istgPavadinimas: "VšĮ Kauno miesto poliklinika", nameExt: "VšĮ Kauno miesto poliklinika, Kaunas, Pramonės pr. 31", municipalityId: 6 },
            { istgId: 777, istgPavadinimas: "Santaros klinikos filialas", nameExt: "Santaros klinikos filialas, Vilnius, X g. 1", municipalityId: 66 },
          ],
        });
      case "/api/searchesNew/specialists": {
        const org = url.searchParams.get("organizationId");
        return Response.json({ data: this.specialists.filter((x) => String(x.institution.istgId) === org), links: {}, meta: {} });
      }
      case "/api/searches/appointments/times":
        return Response.json({
          data: this.summary.map((s) => ({
            organizationId: s.org,
            organizationName: s.name,
            practitionerId: null,
            healthcareServiceId: s.serviceId,
            healthcareServiceName: s.service,
            fundType: { type: s.fund ?? "N" },
            referralNeed: { type: s.referral ?? "N" },
            earliestTime: s.earliest,
            periodTimesCount: 2,
            appointmentMethodId: 1,
          })),
        });
      case "/api/appointments/dates/public": {
        const s = this.summary.find((x) => String(x.serviceId) === url.searchParams.get("healthCareServiceId"))!;
        return Response.json([{ appointmentDate: s.earliest - (s.earliest % 86_400_000) }]);
      }
      case "/api/appointments/public": {
        const s = this.summary.find((x) => String(x.serviceId) === url.searchParams.get("healthCareServiceId"))!;
        return Response.json({ data: [{ id: s.serviceId * 10, date: s.earliest, specialist: { id: 1, fullName: "ONA ONAITĖ" } }] });
      }
    }
    return new Response("not found", { status: 404 });
  };

  tg = (method: string) => this.calls.filter((c) => c.method === method).map((c) => c.body);
  ipr = (path: string) => this.calls.filter((c) => c.url.pathname === path);
  get last() {
    return [...this.calls].reverse().find((c) => c.method === "editMessageText" || c.method === "sendMessage")!.body;
  }
}

let db: D1Database;
let env: Env;
let net: FakeNet;
let updateId = 0;
let clock = NOW;

// Each update arrives 2.5 s after the previous one, like a person tapping (and past the double-tap window).
const send = (update: Update) => handleUpdate(env, update, { fetch: net.fetch, now: (clock += 2_500), log: () => {} });
const say = (text: string, chatId = USER) => send({ update_id: ++updateId, message: { message_id: ++updateId, chat: { id: chatId, type: "private" }, text } });
const press = (data: string, messageId?: number, chatId = USER) =>
  send({ update_id: ++updateId, callback_query: { id: "cb" + updateId, from: { id: chatId }, message: { message_id: messageId ?? wizardMessageId, chat: { id: chatId, type: "private" } }, data } });
const row = <T>(sql: string, ...args: unknown[]) => db.prepare(sql).bind(...args).first<T>();
const buttons = (body: any): { text: string; callback_data: string }[] => (body.reply_markup?.inline_keyboard ?? []).flat();
const buttonFor = (body: any, text: string | RegExp) => buttons(body).find((b) => (typeof text === "string" ? b.text === text : text.test(b.text)));
let wizardMessageId = 0;
const state = () => row<{ step: string; message_id: number; data_json: string }>("SELECT step, message_id, data_json FROM wizard_state WHERE chat_id = ?", USER);

async function start() {
  await say(texts.BTN_NEW);
  wizardMessageId = (await state())!.message_id;
}

const KAUNAS_EYE: SummaryRow[] = [
  { org: KK, name: "Lietuvos sveikatos mokslų universiteto ligoninė Kauno klinikos", service: "Oftalmologija (Suaugusiems)", serviceId: 11, earliest: lt("2026-12-10T09:00") },
  { org: 555, name: "VšĮ Šančių šeimos klinika", service: "Oftalmologija (Suaugusiems)", serviceId: 12, earliest: lt("2026-12-02T10:30") },
  { org: 555, name: "VšĮ Šančių šeimos klinika", service: "Oftalmologija (Bendroji)", serviceId: 13, earliest: lt("2026-12-05T10:30") },
  { org: 999, name: "Vaikų klinika", service: "Oftalmologija (Vaikams)", serviceId: 14, earliest: lt("2026-11-25T08:00") },
  { org: 6568091439, name: "UAB Žaliakalnio poliklinika", service: "Oftalmologija (Suaugusiems)", serviceId: 15, earliest: lt("2026-12-20T08:00") },
  { org: 9374768178, name: "UAB Žaliakalnio poliklinika", service: "Oftalmologija (Suaugusiems)", serviceId: 16, earliest: lt("2026-12-21T08:00") },
];

beforeEach(async () => {
  db = createTestDb();
  env = { DB: db, TELEGRAM_BOT_TOKEN: "123:test-token", ADMIN_CHAT_ID: String(ADMIN) };
  net = new FakeNet();
  net.summary = KAUNAS_EYE;
  clock = NOW;
  await ensureUser(db, USER, false, NOW);
  await recordConsent(db, USER, NOW);
});

describe("consent before the first watch", () => {
  const NEWCOMER = 444;
  const consentedAt = () => row<{ consented_at: number | null }>("SELECT consented_at FROM users WHERE chat_id = ?", NEWCOMER);

  it("asks for consent instead of the wizard; accepting stores the time and starts the wizard", async () => {
    await say(texts.BTN_NEW, NEWCOMER);
    expect(net.last).toMatchObject({ text: texts.CONSENT_TEXT });
    expect(buttons(net.last).map((b) => [b.text, b.callback_data])).toEqual([["✅ Sutinku", "c:y"], ["Nesutinku", "c:n"]]);
    expect(await row("SELECT 1 AS x FROM wizard_state WHERE chat_id = ?", NEWCOMER)).toBeNull();
    expect((await consentedAt())!.consented_at).toBeNull();

    await press("c:y", 70, NEWCOMER);
    expect((await consentedAt())!.consented_at).toBe(clock);
    expect(net.tg("editMessageText").at(-1)).toMatchObject({ message_id: 70, text: texts.CONSENT_TEXT, reply_markup: { inline_keyboard: [] } });
    expect(net.tg("sendMessage").at(-1).text).toContain("Kam ieškote vizito?");

    // Asked only once.
    await say(texts.BTN_NEW, NEWCOMER);
    expect(net.tg("sendMessage").at(-1).text).toContain("Kam ieškote vizito?");
  });

  it("declining stores nothing and shows the menu", async () => {
    await say(texts.BTN_NEW, NEWCOMER);
    await press("c:n", 70, NEWCOMER);
    expect((await consentedAt())!.consented_at).toBeNull();
    expect(await row("SELECT 1 AS x FROM wizard_state WHERE chat_id = ?", NEWCOMER)).toBeNull();
    expect(net.tg("sendMessage").at(-1)).toMatchObject({ text: texts.CONSENT_DECLINED, reply_markup: texts.MENU });
    expect(texts.CONSENT_DECLINED).toBe("Gerai. Be sutikimo negaliu sukurti stebėjimo. Jei apsigalvosite, spauskite „➕ Naujas stebėjimas“.");
  });
});

describe("new watch wizard", () => {
  it("happy path: adult, popular specialty, city, institution, 2 weeks → watch created", async () => {
    await maybeRefreshInstitutions(env, { groupsChecked: 0, groupsDeferred: 0, subrequests: 0, notificationsSent: 0, durationMs: 0 }, { fetch: net.fetch, now: NOW, log: () => {} });
    net.calls = [];
    await start();
    expect(net.tg("sendMessage")[0].text).toContain("Kam ieškote vizito?");
    expect(buttons(net.tg("sendMessage")[0]).map((b) => b.text)).toEqual(["👤 Suaugusiam", "🧒 Vaikui", "✖️ Atšaukti"]);

    await press("w:who:a");
    expect(net.last.message_id).toBe(wizardMessageId); // edited in place
    expect(buttons(net.last).filter((b) => b.callback_data.startsWith("w:sp:"))).toHaveLength(10);
    expect(buttonFor(net.last, "Akių gydytojas (oftalmologas)")!.callback_data).toBe("w:sp:221228");

    await press("w:sp:221228");
    expect(net.last.text).toContain("Kuriame mieste");
    expect(buttonFor(net.last, "Kauno m.")!.callback_data).toBe("w:mu:6");

    await press("w:mu:6");
    const summary = net.ipr("/api/searches/appointments/times");
    expect(summary).toHaveLength(1);
    expect(Object.fromEntries(summary[0]!.url.searchParams)).toMatchObject({ municipalityId: "6", professionCode: "221228", paymentType: "0", referralNeedType: "0" });
    expect(summary[0]!.url.searchParams.has("organizationId")).toBe(false);
    const inst = buttons(net.last).filter((b) => /^w:in:\d+$/.test(b.callback_data));
    // Earliest first, children-only clinic hidden for adults, duplicate names show the street.
    expect(inst.map((b) => b.text)).toEqual([
      "Šančių šeimos klinika · nuo gruod. 2 d.",
      "Kauno klinikos · nuo gruod. 10 d.",
      "Žaliakalnio poliklinika · Savanorių pr. 1 · nuo gruod. 20 d.",
      "Žaliakalnio poliklinika · Kovo 11-osios g. 5 · nuo gruod. 21 d.",
    ]);
    expect(buttonFor(net.last, "🏥 Bet kuri įstaiga")).toBeTruthy();
    expect(buttonFor(net.last, "🔎 Mano įstaigos nėra sąraše")).toBeTruthy();

    await press("w:in:" + KK);
    expect(net.last.text).toContain("Iki kada");
    await press("w:un:14d");
    await press("w:fr:now");
    expect(net.last.text).toContain("👤 Kam: suaugusiam");
    expect(net.last.text).toContain("🩺 Gydytojas: Akių gydytojas");
    expect(net.last.text).toContain("📍 Vieta: Kauno m.");
    expect(net.last.text).toContain("🏥 Įstaiga: Kauno klinikos");
    expect(net.last.text).toContain("🗓️ Iki: 2026 m. gruodžio 5 d.");
    expect(net.last.text).not.toMatch(/iki iki/i);
    expect(buttonFor(net.last, "✅ Pradėti stebėti")).toBeTruthy();

    await press("w:ok");
    const watch = await row<{ criteria_json: string; until_date: string; query_key: string; status: string }>("SELECT criteria_json, until_date, query_key, status FROM watches WHERE chat_id = ?", USER);
    const criteria = JSON.parse(watch!.criteria_json) as WatchCriteria;
    expect(criteria).toEqual({
      municipalityId: 6,
      professionCode: 221228,
      paymentType: 0,
      referralNeedType: 0,
      label: "Akių gydytojas",
      municipalityName: "Kauno m.",
      organizationId: KK,
      organizationName: "Lietuvos sveikatos mokslų universiteto ligoninė Kauno klinikos",
      healthcareServiceIds: null,
    });
    expect(watch).toMatchObject({ until_date: "2026-12-05", status: "active", query_key: await queryKey(criteria) });
    expect(await state()).toBeNull();
    const edits = net.tg("editMessageText");
    expect(edits[edits.length - 1].text).toBe(
      "✅ <b>Stebiu!</b>\nAkių gydytojas · Kauno klinikos\nLaisvų laikų iki jūsų pasirinktos datos dabar nėra (artimiausias – 2026 m. gruodžio 10 d. 09:00).\nPirmą pranešimą atsiųsiu per 15 min., jei bus laikų.",
    );
    const final = net.tg("sendMessage").pop();
    expect(final.reply_markup).toEqual(texts.MENU);
    expect(JSON.stringify(net.calls.map((c) => c.body ?? null))).not.toMatch(/IPR/);
    expect(texts.watchLabel({ id: 1, criteria_json: watch!.criteria_json })).toBe("Akių gydytojas · Kauno klinikos");
  });

  it("'Nuo kada': quick choices that fit the until date, a typed date checked against it, saved and shown", async () => {
    await start();
    await press("w:who:a");
    await press("w:sp:221228");
    await press("w:mu:6");
    await press("w:in:" + KK);
    await press("w:un:14d"); // until 2026-12-05
    expect(net.last.text).toContain("6 žingsnis iš 7");
    expect(net.last.text).toContain("Nuo kada jums tiktų vizitas?");
    expect(buttons(net.last).map((b) => b.text)).toEqual(["Nuo dabar", "Po 2 dienų", "Po savaitės", "✏️ Savo data", "⬅️ Atgal", "✖️ Atšaukti"]);

    await press("w:fr:2d");
    expect(net.last.text).toContain("🗓️ Nuo: 2026 m. lapkričio 23 d.");
    await press("w:back");
    await press("w:fr:type");
    await say("2026-12-09");
    wizardMessageId = (await state())!.message_id;
    expect(net.last.text).toContain("Ši data vėlesnė nei „Iki“ data (2026 m. gruodžio 5 d.)");
    await say("gruodžio 3");
    wizardMessageId = (await state())!.message_id;
    expect(net.last.text).toContain("🗓️ Nuo: 2026 m. gruodžio 3 d.\n🗓️ Iki: 2026 m. gruodžio 5 d.");
    await press("w:ok");
    expect(await row("SELECT start_date, until_date FROM watches")).toEqual({ start_date: "2026-12-03", until_date: "2026-12-05" });
    expect(texts.periodLine("2026-12-03", "2026-12-05")).toBe("🗓️ Nuo 2026 m. gruodžio 3 d. iki 2026 m. gruodžio 5 d.");

    // A close until date hides the choices that would start after it.
    await start();
    await press("w:who:a");
    await press("w:sp:221228");
    await press("w:mu:6");
    await press("w:in:" + KK);
    await press("w:un:type");
    await say("2026-11-22");
    wizardMessageId = (await state())!.message_id;
    expect(buttons(net.last).map((b) => b.text)).toEqual(["Nuo dabar", "✏️ Savo data", "⬅️ Atgal", "✖️ Atšaukti"]);
    await press("w:fr:now");
    expect(net.last.text).toContain("🗓️ Nuo: dabar");
  });

  it("child + any institution + any date; earliest time includes children's services", async () => {
    await start();
    await press("w:who:c");
    await press("w:sp:221228");
    await press("w:mu:6");
    expect(buttons(net.last)[0]!.text).toBe("Vaikų klinika · nuo lapkr. 25 d.");
    await press("w:in:any");
    await press("w:sv:any");
    await press("w:un:any");
    await press("w:fr:now");
    expect(net.last.text).toContain("👤 Kam: vaikui");
    expect(net.last.text).toContain("🏥 Įstaiga: bet kuri");
    expect(net.last.text).toContain("🗓️ Iki: bet kada");
    await press("w:ok");
    const watch = await row<{ criteria_json: string; until_date: string | null }>("SELECT criteria_json, until_date FROM watches");
    const criteria = JSON.parse(watch!.criteria_json);
    expect(criteria).toMatchObject({ includeChildren: true, label: "Akių gydytojas (vaikui)", municipalityName: "Kauno m." });
    expect(criteria.organizationId).toBeUndefined();
    expect(watch!.until_date).toBeNull();
    expect(net.tg("editMessageText").pop().text).toContain("Šiuo metu artimiausias laikas – 2026 m. lapkričio 25 d. 08:00.");
    expect(texts.watchLabel({ id: 1, criteria_json: watch!.criteria_json })).toBe("Akių gydytojas (vaikui) · Kauno m.");
  });

  it("empty summary: says there are no free times now but still offers to watch", async () => {
    net.summary = [];
    await start();
    await press("w:who:a");
    await press("w:sp:221228");
    await press("w:mu:2");
    expect(net.last.text).toContain("Šiuo metu laisvų laikų nėra. Bet aš vis tiek galiu stebėti");
    expect(buttons(net.last).map((b) => b.callback_data)).toEqual(["w:in:any", "w:ins", "w:back", "w:x"]);
    await press("w:in:any");
    await press("w:sv:any");
    await press("w:un:3m");
    await press("w:fr:now");
    expect(net.last.text).toContain("🗓️ Iki: 2027 m. vasario 21 d.");
    await press("w:ok");
    expect(net.tg("editMessageText").pop().text).toContain("Laisvų laikų dabar nėra.");
  });

  it("pages institutions 8 per page", async () => {
    net.summary = Array.from({ length: 11 }, (_, i) => ({ org: 1000 + i, name: `Klinika ${i}`, service: "Konsultacija", serviceId: 100 + i, earliest: lt("2026-12-01T08:00") + i * 86_400_000 }));
    await start();
    await press("w:who:a");
    await press("w:sp:221228");
    await press("w:mu:6");
    expect(buttons(net.last).filter((b) => b.callback_data.startsWith("w:in:1"))).toHaveLength(8);
    expect(net.last.text).toContain("Puslapis 1 iš 2.");
    await press(buttonFor(net.last, "Kiti ▶️")!.callback_data);
    expect(buttons(net.last).filter((b) => b.callback_data.startsWith("w:in:1")).map((b) => b.text)).toEqual([
      "Klinika 8 · nuo gruod. 9 d.",
      "Klinika 9 · nuo gruod. 10 d.",
      "Klinika 10 · nuo gruod. 11 d.",
    ]);
    expect(buttonFor(net.last, "◀️ Ankstesni")!.callback_data).toBe("w:pg:0");
    expect(net.ipr("/api/searches/appointments/times")).toHaveLength(1); // paging does not refetch
  });

  it("back goes one step back; back on step 1 and cancel close the wizard", async () => {
    await start();
    await press("w:who:a");
    await press("w:sp:221228");
    await press("w:back");
    expect(net.last.text).toContain("Pas kokį gydytoją");
    await press("w:back");
    expect(net.last.text).toContain("Kam ieškote vizito?");
    await press("w:back");
    expect(net.last.text).toBe(CANCELLED_TEXT);
    expect(await state()).toBeNull();

    await start();
    await press("w:who:a");
    await press("w:sp:221228");
    await press("w:mu:6");
    await press("w:in:any");
    await press("w:back");
    expect(net.last.text).toContain("Kurioje gydymo įstaigoje?");
    expect(net.ipr("/api/searches/appointments/times")).toHaveLength(1); // back reuses the list
    await press("w:x");
    expect(net.last.text).toBe(CANCELLED_TEXT);
    expect(await state()).toBeNull();
    expect(await row("SELECT COUNT(*) AS n FROM watches")).toEqual({ n: 0 });
  });

  it("typed search for specialty, municipality and institution", async () => {
    await start();
    await press("w:who:a");
    await press("w:sps");
    expect(net.last.text).toContain("Parašykite gydytojo specialybę");

    await say("zzzz");
    expect(net.tg("deleteMessage")[0]).toEqual({ chat_id: USER, message_id: wizardMessageId });
    expect(net.last.text).toContain(NOTHING_FOUND);
    wizardMessageId = (await state())!.message_id;

    await say("PSICHIATRAS");
    // Adult: children's professions are hidden.
    expect(buttons(net.last).filter((b) => b.callback_data.startsWith("w:sp:")).map((b) => [b.text, b.callback_data])).toEqual([["Psichiatras", "w:sp:221234"]]);
    wizardMessageId = (await state())!.message_id;
    await press("w:sp:221234");

    await press("w:mus");
    await say("utena");
    expect(buttonFor(net.last, "Utenos r. sav.")!.callback_data).toBe("w:mu:48");
    await say("siauliu"); // no diacritics
    wizardMessageId = (await state())!.message_id;
    expect(buttonFor(net.last, "Šiaulių m. sav.")).toBeTruthy();
    await press("w:back");
    await press("w:mu:6");

    await press("w:ins");
    await say("sanciu");
    wizardMessageId = (await state())!.message_id;
    expect(net.ipr("/api/searchesNew/institutions")).toHaveLength(1); // empty table → refreshed on demand
    expect(buttonFor(net.last, "Šančių šeimos klinika · Kranto g. 1 · nuo gruod. 2 d.")!.callback_data).toBe("w:in:555");
    await say("santaros"); // a Vilnius institution is not offered in Kaunas
    wizardMessageId = (await state())!.message_id;
    expect(net.last.text).toContain(NOTHING_FOUND);
    await say("klinikos");
    wizardMessageId = (await state())!.message_id;
    await press("w:in:" + KK);
    await press("w:un:type");
    await say("31.02");
    wizardMessageId = (await state())!.message_id;
    expect(net.last.text).toContain("Nesupratau datos.");
    await say("2026-11-01");
    wizardMessageId = (await state())!.message_id;
    expect(net.last.text).toContain("Ši data jau praėjo.");
    await say("Gruodzio 14 d.");
    wizardMessageId = (await state())!.message_id;
    expect(net.last.text).toContain("Nuo kada jums tiktų vizitas?");
    await press("w:fr:now");
    expect(net.last.text).toContain("🗓️ Iki: 2026 m. gruodžio 14 d.");
    await press("w:ok");
    const watch = await row<{ criteria_json: string; until_date: string }>("SELECT criteria_json, until_date FROM watches");
    expect(JSON.parse(watch!.criteria_json)).toMatchObject({ professionCode: 221234, label: "Psichiatras", organizationId: KK });
    expect(watch!.until_date).toBe("2026-12-14");
  });

  it("refuses to start when the active-watch limit is reached", async () => {
    await ensureUser(db, USER, false, NOW);
    for (let i = 0; i < MAX_ACTIVE_WATCHES; i++) {
      await createWatch(db, { chatId: USER, criteria: { municipalityId: 6, professionCode: 221228 + i }, untilDate: null }, NOW);
    }
    await say(texts.BTN_NEW);
    expect(net.tg("sendMessage")).toEqual([expect.objectContaining({ text: texts.LIMIT_REACHED, reply_markup: texts.MENU })]);
    expect(await state()).toBeNull();
  });

  it("expired or stale wizard asks to start again", async () => {
    await start();
    await press("w:who:a");
    clock = NOW + WIZARD_TTL_MS + 60_000;
    await press("w:sp:221228");
    expect(net.last).toMatchObject({ message_id: wizardMessageId, text: EXPIRED_TEXT });
    expect(await state()).toBeNull();
    expect(await row("SELECT COUNT(*) AS n FROM watches")).toEqual({ n: 0 });

    // Typing into an expired search step.
    clock = NOW;
    await start();
    await press("w:who:a");
    await press("w:sps");
    clock = NOW + 2 * WIZARD_TTL_MS;
    await say("psichiatras");
    expect(net.tg("sendMessage").pop()).toMatchObject({ text: EXPIRED_TEXT, reply_markup: texts.MENU });
    expect(await state()).toBeNull();

    // A button on an older wizard message after a restart.
    clock = NOW;
    await start();
    const old = wizardMessageId;
    await start();
    await press("w:who:a", old);
    expect(net.last).toMatchObject({ message_id: old, text: EXPIRED_TEXT });
    expect((await state())!.step).toBe("who");
  });
});

describe("parseUntilDate", () => {
  const today = "2026-11-21";
  it.each([
    ["2026-12-14", "2026-12-14"],
    ["2026.12.14", "2026-12-14"],
    ["2026 12 14", "2026-12-14"],
    ["2026-12-14.", "2026-12-14"],
    ["12-14", "2026-12-14"],
    ["12.14", "2026-12-14"],
    ["12 14", "2026-12-14"],
    ["gruodžio 14", "2026-12-14"],
    ["Gruodžio 14 d.", "2026-12-14"],
    ["GRUODZIO 14", "2026-12-14"],
    ["gruod. 14", "2026-12-14"],
    ["14 gruodžio", "2026-12-14"],
    ["2026 m. gruodžio 14 d.", "2026-12-14"],
    ["sausio 5", "2027-01-05"], // already past this year → next year
    ["vasario 28", "2027-02-28"],
    ["rugsėjo 1", "2027-09-01"],
    ["rugpjūčio 1", "2027-08-01"],
    ["lapkričio 21", "2026-11-21"], // today is fine
    ["5.1", "2027-05-01"], // month first
    ["01-05", "2027-01-05"],
    ["14.12", "2026-12-14"], // first number > 12 → day first
    ["14 12", "2026-12-14"],
    ["14.12.2026", "2026-12-14"],
  ])("%s → %s", (input, expected) => {
    expect(parseUntilDate(input, today)).toEqual({ date: expected });
  });
  it.each(["", "rytoj", "2026-13-01", "02-31", "12.32", "rug 1", "gruodzio", "05.01.2027", "15/12/26"])("rejects %j", (input) => {
    expect(parseUntilDate(input, today)).toEqual({ error: "invalid" });
  });
  it("rejects a past date with a year", () => {
    expect(parseUntilDate("2026-11-20", today)).toEqual({ error: "past" });
    expect(parseUntilDate("2026 m. lapkričio 20 d.", today)).toEqual({ error: "past" });
  });
});

describe("any-institution watch in the check flow", () => {
  beforeEach(async () => {
    await ensureUser(db, USER, false, NOW);
  });

  it("one municipality-wide summary, earliest groups first, children's services skipped, bounded calendars", async () => {
    // 1 children's group (earliest) + 9 adult groups in 9 institutions.
    net.summary = [
      { org: 999, name: "Vaikų klinika", service: "Oftalmologija (Vaikams)", serviceId: 50, earliest: lt("2026-11-24T08:00") },
      ...Array.from({ length: 9 }, (_, i) => ({ org: 2000 + i, name: `Klinika ${i}`, service: "Oftalmologija (Suaugusiems)", serviceId: 60 + i, earliest: lt("2026-11-25T08:00") + i * 86_400_000 })),
    ];
    await createWatch(db, { chatId: USER, criteria: { municipalityId: 6, professionCode: 221228, paymentType: 0, referralNeedType: 0, label: "Akių gydytojas", municipalityName: "Kauno m." }, untilDate: null }, NOW);
    const report = await runChecks(env, { fetch: net.fetch, now: NOW, log: () => {} });

    const summary = net.ipr("/api/searches/appointments/times");
    expect(summary).toHaveLength(1);
    expect(summary[0]!.url.searchParams.has("organizationId")).toBe(false);
    const opened = net.ipr("/api/appointments/dates/public").map((c) => Number(c.url.searchParams.get("healthCareServiceId")));
    // Stops after 5 slots (one per group) since no later group can be earlier; never opens the children's group.
    expect(opened).toEqual([60, 61, 62, 63, 64]);
    expect(opened.length).toBeLessThanOrEqual(MAX_CALENDAR_GROUPS);
    expect(report).toMatchObject({ groupsChecked: 1, groupsDeferred: 0, notificationsSent: 1, subrequests: 1 + 5 * 2 + 1 });

    const digest = net.tg("sendMessage")[0];
    expect(digest.chat_id).toBe(USER);
    expect(digest.text.split("\n").slice(0, 2)).toEqual(["🔔 Atsirado laisvų laikų", "Akių gydytojas · Kauno m."]);
    expect(digest.text).toContain("🗓️ 2026 m. lapkričio 25 d., trečiadienis\n<b>08:00</b> – Ona Onaitė\n<i>Klinika 0 · Oftalmologija (Suaugusiems)</i>");
    expect(digest.text).toContain("<i>Klinika 4 · Oftalmologija (Suaugusiems)</i>");
    expect(digest.text).not.toContain("📅");
    expect(digest.reply_markup.inline_keyboard).toHaveLength(7);
  });

  it("stays within a tight budget and still sends the digest", async () => {
    net.summary = Array.from({ length: 9 }, (_, i) => ({ org: 2000 + i, name: `Klinika ${i}`, service: "Konsultacija", serviceId: 60 + i, earliest: lt("2026-11-25T08:00") + i * 86_400_000 }));
    await createWatch(db, { chatId: USER, criteria: { municipalityId: 6, professionCode: 221228, label: "Akių gydytojas" }, untilDate: null }, NOW);
    const report = await runChecks(env, { fetch: net.fetch, now: NOW, budget: 6, log: () => {} });
    // 2 kept for admin alerts, 1 for the digest: summary + 1 group × (calendar + day), then the digest.
    expect(report).toMatchObject({ groupsChecked: 1, groupsDeferred: 0, notificationsSent: 1, subrequests: 4 });
    expect(net.tg("sendMessage")[0].reply_markup.inline_keyboard).toHaveLength(3);
  });

  it("with a frontier, only groups earlier than it are opened", async () => {
    net.summary = Array.from({ length: 9 }, (_, i) => ({ org: 2000 + i, name: `Klinika ${i}`, service: "Konsultacija", serviceId: 60 + i, earliest: lt("2026-11-25T08:00") + i * 86_400_000 }));
    const id = await createWatch(db, { chatId: USER, criteria: { municipalityId: 6, professionCode: 221228, label: "Akių gydytojas" }, untilDate: null }, NOW);
    await db.prepare("UPDATE watches SET frontier_at = ? WHERE id = ?").bind(new Date(lt("2026-11-27T08:00")).toISOString(), id).run();
    await runChecks(env, { fetch: net.fetch, now: NOW, log: () => {} });
    expect(net.ipr("/api/appointments/dates/public").map((c) => Number(c.url.searchParams.get("healthCareServiceId")))).toEqual([60, 61]);
  });
});

describe("institutions refresh", () => {
  const light = { groupsChecked: 1, groupsDeferred: 0, subrequests: 4, notificationsSent: 0, durationMs: 10 };

  it("refreshes at most once per 24 h and only after a light run", async () => {
    expect(await maybeRefreshInstitutions(env, { ...light, groupsDeferred: 1 }, { fetch: net.fetch, now: NOW, log: () => {} })).toBe("busy");
    expect(await maybeRefreshInstitutions(env, { ...light, subrequests: 30 }, { fetch: net.fetch, now: NOW, log: () => {} })).toBe("busy");
    expect(await maybeRefreshInstitutions(env, light, { fetch: net.fetch, now: NOW, log: () => {} })).toBe("refreshed");
    expect(await row("SELECT COUNT(*) AS n FROM institutions")).toEqual({ n: 7 });
    expect(await row("SELECT name, address, municipality_id FROM institutions WHERE id = ?", KK)).toEqual({
      name: "Lietuvos sveikatos mokslų universiteto ligoninė Kauno klinikos",
      address: "Kaunas, Eivenių g. 2",
      municipality_id: 6,
    });
    expect(await maybeRefreshInstitutions(env, light, { fetch: net.fetch, now: NOW + 23 * 3600_000, log: () => {} })).toBe("fresh");
    net.iprDown = true;
    expect(await maybeRefreshInstitutions(env, light, { fetch: net.fetch, now: NOW + 25 * 3600_000, log: () => {} })).toBe("failed");
    expect(await row("SELECT COUNT(*) AS n FROM institutions")).toEqual({ n: 7 }); // old rows kept
    expect(net.ipr("/api/searchesNew/institutions")).toHaveLength(2);
  });
});

describe("wizard specialties and clinic names", () => {
  const specialtyButtons = () => buttons(net.last).filter((b) => b.callback_data.startsWith("w:sp:"));

  async function toSpecialtySearch(who: "a" | "c") {
    await start();
    await press("w:who:" + who);
    await press("w:sps");
  }

  it("child: popular buttons use the children's profession where one exists", async () => {
    await start();
    await press("w:who:c");
    const map = Object.fromEntries(specialtyButtons().map((b) => [b.text, b.callback_data]));
    expect(map).toMatchObject({
      "Dermatologas (odos)": "w:sp:221210", // no children's dermatologist in the list
      "Vaikų kardiologas (širdies)": "w:sp:221257",
      "Vaikų endokrinologas": "w:sp:221252",
      "Vaikų neurologas": "w:sp:221259",
      "Vaikų gastroenterologas": "w:sp:221254",
      "Urologas": "w:sp:221249",
    });
    expect(specialtyButtons()).toHaveLength(10);
    await press("w:sp:221257");
    await press("w:mu:6");
    await press("w:in:any");
    await press("w:sv:any");
    await press("w:un:any");
    await press("w:fr:now");
    expect(net.last.text).toContain("🩺 Gydytojas: Vaikų kardiologas");
    await press("w:ok");
    const criteria = JSON.parse((await row<{ criteria_json: string }>("SELECT criteria_json FROM watches"))!.criteria_json);
    expect(criteria).toMatchObject({ professionCode: 221257, label: "Vaikų kardiologas", includeChildren: true });

    // Adult sees the adult codes.
    await start();
    await press("w:who:a");
    expect(buttonFor(net.last, "Kardiologas (širdies)")!.callback_data).toBe("w:sp:221221");
  });

  it("typed search: children's professions first for a child, hidden for an adult; prefix match only", async () => {
    await toSpecialtySearch("c");
    await say("neurolog");
    expect(specialtyButtons().map((b) => b.text)).toEqual(["Vaikų neurologas", "Neurologas"]);

    await toSpecialtySearch("a");
    await say("neurolog");
    expect(specialtyButtons().map((b) => b.text)).toEqual(["Neurologas"]);
    await toSpecialtySearch("a");
    await say("urologas");
    expect(specialtyButtons().map((b) => b.text)).toEqual(["Urologas"]); // not "Neurologas"
  });

  it("pressing each search result selects exactly that profession code", async () => {
    await toSpecialtySearch("c");
    await say("neuro");
    const results = specialtyButtons().map((b) => [b.text, b.callback_data] as const);
    expect(results.map(([text]) => text)).toEqual(["Vaikų neurologas", "Neurologas", "Neurochirurgas"]);
    for (const [text, data] of results) {
      await toSpecialtySearch("c");
      await say("neuro");
      wizardMessageId = (await state())!.message_id;
      expect(buttonFor(net.last, text)!.callback_data).toBe(data);
      await press(data);
      const saved = JSON.parse((await state())!.data_json);
      expect([saved.professionCode, saved.specialtyLabel]).toEqual([Number(data.slice(5)), text]);
    }
  });

  it("clinic buttons are never identical: street from the institutions table, numbering as a last resort", async () => {
    net.summary = [
      { org: 1359175019, name: "VšĮ Kauno miesto poliklinika", service: "Konsultacija", serviceId: 21, earliest: lt("2026-12-02T08:00") },
      { org: 1359175020, name: "VšĮ Kauno miesto poliklinika", service: "Konsultacija", serviceId: 22, earliest: lt("2026-12-02T09:00") },
      { org: 4001, name: "UAB Nežinoma klinika", service: "Konsultacija", serviceId: 23, earliest: lt("2026-12-03T08:00") },
      { org: 4002, name: "UAB Nežinoma klinika", service: "Konsultacija", serviceId: 24, earliest: lt("2026-12-03T09:00") },
    ];
    await start();
    await press("w:who:a");
    await press("w:sp:221228");
    await press("w:mu:6");
    expect(net.ipr("/api/searchesNew/institutions")).toHaveLength(1); // empty table filled on demand
    const texts = buttons(net.last).filter((b) => /^w:in:\d+$/.test(b.callback_data)).map((b) => b.text);
    expect(texts).toEqual([
      "Kauno miesto poliklinika · Šilainių pl. 18 · nuo gruod. 2 d.",
      "Kauno miesto poliklinika · Pramonės pr. 31 · nuo gruod. 2 d.",
      "Nežinoma klinika · nuo gruod. 3 d.",
      "Nežinoma klinika · nuo gruod. 3 d. (2)",
    ]);
    expect(new Set(texts).size).toBe(texts.length);

    await press("w:ins");
    await say("kauno miesto");
    const found = buttons(net.last).filter((b) => b.callback_data.startsWith("w:in:")).map((b) => b.text);
    expect(found).toEqual(["Kauno miesto poliklinika · Šilainių pl. 18 · nuo gruod. 2 d.", "Kauno miesto poliklinika · Pramonės pr. 31 · nuo gruod. 2 d."]);
  });
});

describe("wizard loading feedback", () => {
  /** Telegram calls made after `from`, as [method, text?]. */
  const tgSince = (from: number) => net.calls.slice(from).filter((c) => c.url.hostname === "api.telegram.org").map((c) => [c.method, c.body?.text] as const);

  it("institution list: answer first, then '⏳ Ieškau laisvų laikų…' with no buttons, then the result", async () => {
    await start();
    await press("w:who:a");
    await press("w:sp:221228");
    const from = net.calls.length;
    await press("w:mu:6");
    const calls = net.calls.slice(from);
    const methods = calls.map((c) => (c.url.hostname === "api.telegram.org" ? c.method : "ipr"));
    expect(methods.slice(0, 3)).toEqual(["answerCallbackQuery", "editMessageText", "ipr"]);
    const placeholder = calls[1]!.body;
    expect(placeholder).toMatchObject({ message_id: wizardMessageId, reply_markup: { inline_keyboard: [] } });
    expect(placeholder.text).toBe("<b>➕ Naujas stebėjimas</b> · 4 žingsnis iš 8\n\n" + LOADING_SLOTS);
    expect(methods[methods.length - 1]).toBe("editMessageText");
    expect(calls[calls.length - 1]!.body.text).toContain("Kurioje gydymo įstaigoje?");
  });

  it("typed search: typing action, then '⏳ Ieškau…' at the bottom, then the result edited into it", async () => {
    await start();
    await press("w:who:a");
    await press("w:sps");
    const from = net.calls.length;
    await say("psichiatras");
    const calls = tgSince(from);
    expect(calls.map(([m]) => m)).toEqual(["sendChatAction", "deleteMessage", "sendMessage", "editMessageText"]);
    expect(calls[2]![1]).toContain(LOADING_SEARCH);
    const placeholderId = net.calls.filter((c) => c.method === "sendMessage").length + 99;
    const result = net.tg("editMessageText").pop();
    expect(result.message_id).toBe(placeholderId);
    expect(result.text).toContain("Radau – pasirinkite:");
    expect((await state())!.message_id).toBe(placeholderId);
  });

  it("confirmation shows a placeholder before saving", async () => {
    await start();
    await press("w:who:a");
    await press("w:sp:221228");
    await press("w:mu:6");
    await press("w:in:any");
    await press("w:sv:any");
    await press("w:un:any");
    await press("w:fr:now");
    const from = net.calls.length;
    await press("w:ok");
    const calls = tgSince(from);
    expect(calls[0]![0]).toBe("answerCallbackQuery");
    expect(calls[1]).toEqual(["editMessageText", "<b>➕ Naujas stebėjimas</b> · 7 žingsnis iš 7\n\n" + LOADING_SAVE]);
    expect(calls[2]![1]).toContain("Stebiu!");
  });
});

describe("watch a specific doctor", () => {
  const KK_NAME = "Lietuvos sveikatos mokslų universiteto ligoninė Kauno klinikos";
  const doc = (id: number, first: string, last: string, org = KK) => ({
    id,
    fullName: `${first} ${last}(${KK_NAME})`,
    spcAsmVardas: first,
    spcAsmPavarde: `${last}(${KK_NAME})`,
    institution: { istgId: org },
  });
  const JONAITIS = 9000000001;

  beforeEach(() => {
    net.specialists = [
      doc(JONAITIS, "JONAS", "JONAITIS"),
      doc(2, "JONAS", "PETRAITIS"),
      doc(3, "ONA", "ŠIMKUTĖ-PETRAITIENĖ"),
      doc(4, "ŽYGIMANTAS", "ŪSAS"),
      doc(5, "PETRAS", "KITAS", 555),
    ];
    net.summary = [];
  });

  async function toDoctorStep(child = false) {
    await start();
    await press(child ? "w:who:c" : "w:who:a");
    await press("w:spd");
    await press("w:mu:6");
    await say("klinikos");
    wizardMessageId = (await state())!.message_id;
    await press("w:di:" + KK);
  }

  const doctorButtons = () => buttons(net.last).filter((b) => b.callback_data.startsWith("w:dr:")).map((b) => b.text);
  async function search(text: string) {
    await say(text);
    wizardMessageId = (await state())!.message_id;
    return doctorButtons();
  }

  it("full path: specialty step button → municipality → typed institution → doctor → until → confirm → watch", async () => {
    await start();
    await press("w:who:a");
    const sp = buttons(net.last).map((b) => b.text);
    expect(sp.slice(-4)).toEqual(["🔎 Kitas gydytojas", "👨‍⚕️ Ieškoti pagal gydytojo pavardę", "⬅️ Atgal", "✖️ Atšaukti"]);
    expect(buttonFor(net.last, "👨‍⚕️ Ieškoti pagal gydytojo pavardę")!.callback_data).toBe("w:spd");

    await press("w:spd");
    expect(net.last.text).toContain("Kuriame mieste");
    expect(net.last.text).toContain("3 žingsnis iš 8");
    await press("w:mu:6");
    expect(net.ipr("/api/searches/appointments/times")).toHaveLength(0);
    expect(net.last.text).toContain("Parašykite gydymo įstaigos pavadinimą ar jo dalį");
    expect(net.last.text).toContain("4 žingsnis iš 8");

    await say("klinikos");
    wizardMessageId = (await state())!.message_id;
    expect(buttonFor(net.last, /^Kauno klinikos/)!.callback_data).toBe("w:di:" + KK);
    expect(buttons(net.last).filter((b) => b.callback_data.startsWith("w:di:")).length).toBeLessThanOrEqual(8);
    await press("w:di:" + KK);
    expect(net.last.text).toContain("Parašykite gydytojo pavardę ar jos dalį");
    expect(net.last.text).toContain("5 žingsnis iš 8");
    expect(net.ipr("/api/searchesNew/specialists")).toHaveLength(0); // fetched only when a name is typed

    expect(await search("jonai")).toEqual(["Jonas Jonaitis"]);
    expect(buttonFor(net.last, "Jonas Jonaitis")!.callback_data).toBe(`w:dr:${JONAITIS}`);
    await press(`w:dr:${JONAITIS}`);
    expect(net.last.text).toContain("Iki kada");
    expect(net.last.text).toContain("6 žingsnis iš 8");
    await press("w:back");
    expect(net.last.text).toContain("Parašykite gydytojo pavardę");
    await search("Jonaitis");
    await press(`w:dr:${JONAITIS}`);
    await press("w:un:any");
    await press("w:fr:now");
    expect(net.last.text).toContain("8 žingsnis iš 8");
    expect(net.last.text).toContain("👨‍⚕️ Gydytojas: Jonas Jonaitis");
    expect(net.last.text).toContain("🏥 Įstaiga: Kauno klinikos");
    expect(net.last.text).toContain("👤 Kam: suaugusiam");

    net.summary = [{ org: KK, name: KK_NAME, service: "Urologija", serviceId: 21, earliest: lt("2026-12-03T08:15") }];
    await press("w:ok");
    const summary = net.ipr("/api/searches/appointments/times");
    expect(summary).toHaveLength(1);
    expect(Object.fromEntries(summary[0]!.url.searchParams)).toMatchObject({ specialistId: String(JONAITIS), organizationId: String(KK), municipalityId: "6" });
    const watch = await row<{ criteria_json: string; query_key: string; until_date: string | null }>("SELECT criteria_json, query_key, until_date FROM watches");
    const criteria = JSON.parse(watch!.criteria_json) as WatchCriteria;
    expect(criteria).toEqual({
      municipalityId: 6,
      organizationId: KK,
      specialistId: JONAITIS,
      paymentType: 0,
      referralNeedType: 0,
      label: "Jonas Jonaitis",
      organizationName: KK_NAME,
      municipalityName: "Kauno m.",
    });
    expect(watch!.query_key).toBe(await queryKey(criteria));
    expect(watch!.until_date).toBeNull();
    expect(net.tg("editMessageText").pop().text).toContain("Šiuo metu artimiausias laikas – 2026 m. gruodžio 3 d. 08:15.");
    expect(texts.watchLabel({ id: 1, criteria_json: watch!.criteria_json })).toBe("Jonas Jonaitis · Kauno klinikos");
  });

  it("institution search only lists institutions of the chosen municipality", async () => {
    await start();
    await press("w:who:a");
    await press("w:spd");
    await press("w:mu:6");
    await say("santaros");
    wizardMessageId = (await state())!.message_id;
    expect(net.last.text).toContain(NOTHING_FOUND);
    await say("zaliakalnio");
    expect(buttons(net.last).filter((b) => b.callback_data.startsWith("w:di:")).map((b) => b.text)).toEqual([
      "Žaliakalnio poliklinika · Savanorių pr. 1",
      "Žaliakalnio poliklinika · Kovo 11-osios g. 5",
    ]);
  });

  it("doctor search: start of first name or surname, any case, no diacritics needed; friendly retry when none", async () => {
    await toDoctorStep();
    expect(await search("jon")).toEqual(["Jonas Jonaitis", "Jonas Petraitis"]);
    expect(await search("SIMK")).toEqual(["Ona Šimkutė-Petraitienė"]);
    expect(await search("petr")).toEqual(["Jonas Petraitis", "Ona Šimkutė-Petraitienė"]);
    expect(await search("usas")).toEqual(["Žygimantas Ūsas"]);
    expect(await search("jonas jonai")).toEqual(["Jonas Jonaitis"]);
    expect(await search("aitis")).toEqual([]); // not the start of a name
    expect(net.last.text).toContain(DOCTOR_NOT_FOUND);
    expect(await search("kitas")).toEqual([]); // a doctor of another institution
    // One /specialists call for all these searches, always for the chosen institution.
    const calls = net.ipr("/api/searchesNew/specialists");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.searchParams.get("organizationId")).toBe(String(KK));
  });

  it("caches a compact [{id, name}] list per institution for 24 h", async () => {
    await toDoctorStep();
    await search("jon");
    const cached = await row<{ json: string }>("SELECT json FROM ref_cache WHERE key = ?", `specialists:${KK}`);
    const list = JSON.parse(cached!.json);
    expect(list).toContainEqual({ id: JONAITIS, name: "Jonas Jonaitis" });
    expect(list.every((x: object) => Object.keys(x).join() === "id,name")).toBe(true);
    expect(cached!.json).not.toContain("(");
    await search("jonai");
    expect(net.ipr("/api/searchesNew/specialists")).toHaveLength(1);

    clock = NOW + 25 * 3600_000;
    await press("w:x");
    await toDoctorStep();
    await search("jonai");
    expect(net.ipr("/api/searchesNew/specialists")).toHaveLength(2);

    net.iprDown = true; // stale copy still answers
    await row("UPDATE ref_cache SET fetched_at = 0 WHERE key = ?", `specialists:${KK}`);
    expect(await search("jonai")).toEqual(["Jonas Jonaitis"]);
  });

  it("no free times: the watch is still created and says so; adult does not count children's services", async () => {
    net.summary = [{ org: KK, name: KK_NAME, service: "Urologija (vaikams)", serviceId: 22, earliest: lt("2026-12-01T09:00") }];
    await toDoctorStep();
    await search("jonai");
    await press(`w:dr:${JONAITIS}`);
    await press("w:un:any");
    await press("w:fr:now");
    await press("w:ok");
    expect(net.tg("editMessageText").pop().text).toBe(`✅ <b>Stebiu!</b>\nJonas Jonaitis · Kauno klinikos\n${DOCTOR_NO_SLOTS}`);
    expect(net.tg("sendMessage").pop().reply_markup).toEqual(texts.MENU);
    const watch = await row<{ criteria_json: string; status: string }>("SELECT criteria_json, status FROM watches");
    expect(watch!.status).toBe("active");
    expect(JSON.parse(watch!.criteria_json).includeChildren).toBeUndefined();
  });

  it("child: children's services of this doctor are kept", async () => {
    net.summary = [{ org: KK, name: KK_NAME, service: "Urologija (vaikams)", serviceId: 22, earliest: lt("2026-12-01T09:00") }];
    await toDoctorStep(true);
    await search("jonai");
    await press(`w:dr:${JONAITIS}`);
    await press("w:un:any");
    await press("w:fr:now");
    expect(net.last.text).toContain("👤 Kam: vaikui");
    await press("w:ok");
    expect(net.tg("editMessageText").pop().text).toContain("Šiuo metu artimiausias laikas – 2026 m. gruodžio 1 d. 09:00.");
    const criteria = JSON.parse((await row<{ criteria_json: string }>("SELECT criteria_json FROM watches"))!.criteria_json);
    expect(criteria).toMatchObject({ includeChildren: true, specialistId: JONAITIS, label: "Jonas Jonaitis" });
  });

  it("e.sveikata down while searching: friendly notice, no crash", async () => {
    await toDoctorStep();
    net.iprDown = true;
    expect(await search("jonai")).toEqual([]);
    expect(net.last.text).toContain(DOCTORS_UNAVAILABLE);
  });

  it("never requests /specialists without an organizationId", async () => {
    const fetchSpy: typeof fetch = async (input, init) => net.fetch(input, init);
    await expect(getSpecialists(db, fetchSpy, NaN, NOW)).rejects.toThrow(RangeError);
    await expect(getSpecialists(db, fetchSpy, 0, NOW)).rejects.toThrow(RangeError);
    await expect(new IprClient({ fetch: fetchSpy }).getJson("searchesNew/specialists", {})).rejects.toThrow(RangeError);
    expect(net.ipr("/api/searchesNew/specialists")).toHaveLength(0);
    await toDoctorStep();
    await search("jon");
    await search("ona");
    expect(net.ipr("/api/searchesNew/specialists").every((c) => /^\d+$/.test(c.url.searchParams.get("organizationId") ?? ""))).toBe(true);
  });

  it("parseSpecialists strips the institution in parentheses and title-cases", () => {
    const parsed = parseSpecialists(
      {
        data: [
          doc(JONAITIS, "JONAS", "JONAITIS"),
          doc(JONAITIS, "JONAS", "JONAITIS"), // repeated row
          { id: 9, fullName: "RŪTA JANKAUSKIENĖ (Kauno klinikos)", institution: { istgId: KK } }, // no split fields
          { id: "bad", fullName: "X" },
        ],
      },
      KK,
    );
    expect(parsed).toEqual([
      { id: JONAITIS, name: "Jonas Jonaitis" },
      { id: 9, name: "Rūta Jankauskienė" },
    ]);
    expect(stripInstitution("JONAS JONAITIS(Lietuvos sveikatos mokslų universiteto ligoninė Kauno klinikos)")).toBe("JONAS JONAITIS");
  });
});

describe("search refinement and paging", () => {
  it("ranking: exact match, then a word starting with the query, then other matches; ties shorter, then alphabetical", () => {
    const names = ["Kauno r. sav.", "Kaunas", "Kauno m. sav.", "Akmenės r. sav.", "Kaunakiemio", "Kauniškių"];
    expect(searchByName(names, "kaunas", (n) => n)).toEqual(["Kaunas", "Kauniškių", "Kaunakiemio", "Kauno m. sav.", "Kauno r. sav."]);
    expect(searchByName(names, "kauno", (n) => n)).toEqual(["Kauno m. sav.", "Kauno r. sav.", "Kaunas", "Kauniškių", "Kaunakiemio"]);
    const doctors = [
      { id: 1, name: "Jonas Jonaitis" },
      { id: 2, name: "Jonas" },
      { id: 3, name: "Ona Jonė" },
      { id: 4, name: "Aldona Jonaitienė" },
    ];
    expect(searchSpecialists(doctors, "jonas").map((d) => d.id)).toEqual([2, 1]);
    expect(searchSpecialists(doctors, "jon").map((d) => d.id)).toEqual([2, 3, 1, 4]);
  });

  const DOCTORS = Array.from({ length: 19 }, (_, i) => ({
    id: 100 + i,
    fullName: "",
    spcAsmVardas: "PETRAS",
    spcAsmPavarde: `PETRAITIS${String.fromCharCode(65 + i)}(Kauno klinikos)`,
    institution: { istgId: KK },
  }));

  async function toDoctorPrompt() {
    await start();
    await press("w:who:a");
    await press("w:spd");
    await press("w:mu:6");
    await say("klinikos");
    wizardMessageId = (await state())!.message_id;
    await press("w:di:" + KK);
  }
  const results = () => buttons(net.last).filter((b) => b.callback_data.startsWith("w:dr:")).map((b) => b.text);

  it("more than 8 matches: count, range and paging; '🔄 Ieškoti kitaip' clears the results", async () => {
    net.specialists = DOCTORS;
    await toDoctorPrompt();
    expect(net.last.text).toContain("Galite bet kada parašyti iš naujo.");
    await say("petr");
    wizardMessageId = (await state())!.message_id;
    expect(net.last.text).toContain("Radau 19, rodau 1–8. Jei nematote reikiamo, parašykite tiksliau.");
    expect(results()).toEqual(["Petras Petraitisa", "Petras Petraitisb", "Petras Petraitisc", "Petras Petraitisd", "Petras Petraitise", "Petras Petraitisf", "Petras Petraitisg", "Petras Petraitish"]);
    expect(buttonFor(net.last, "Kiti ▶️")!.callback_data).toBe("w:fp:1");
    expect(buttonFor(net.last, "◀️ Ankstesni")).toBeUndefined();
    expect(buttonFor(net.last, "🔄 Ieškoti kitaip")!.callback_data).toBe("w:again");

    await press("w:fp:1");
    expect(net.last.text).toContain("Radau 19, rodau 9–16.");
    expect(buttonFor(net.last, "◀️ Ankstesni")!.callback_data).toBe("w:fp:0");
    await press("w:fp:2");
    expect(net.last.text).toContain("Radau 19, rodau 17–19.");
    expect(results()).toHaveLength(3);
    expect(buttonFor(net.last, "Kiti ▶️")).toBeUndefined();
    // A result from a later page can be chosen.
    await press("w:dr:118");
    expect(net.last.text).toContain("Iki kada");
    await press("w:back");

    await say("petr");
    wizardMessageId = (await state())!.message_id;
    await press("w:fp:1");
    await press("w:again");
    expect(net.last.text).toContain("Parašykite gydytojo pavardę ar jos dalį");
    expect(net.last.text).not.toContain("Radau");
    expect(results()).toEqual([]);
    expect(buttonFor(net.last, "🔄 Ieškoti kitaip")).toBeUndefined();
    expect(JSON.parse((await state())!.data_json).found).toBeUndefined();

    // A new search starts again on page 1.
    await say("petr");
    wizardMessageId = (await state())!.message_id;
    await press("w:fp:2");
    await say("petraitisa");
    expect(results()).toEqual(["Petras Petraitisa"]);
    expect(net.last.text).toContain("Radau – pasirinkite:");
  });

  it("every typed search shows '🔄 Ieškoti kitaip' under its results, even when nothing was found", async () => {
    await start();
    await press("w:who:a");
    await press("w:sps");
    expect(net.last.text).toContain("Galite bet kada parašyti iš naujo.");
    await say("psichiatras");
    wizardMessageId = (await state())!.message_id;
    expect(buttons(net.last).map((b) => b.text).slice(-3)).toEqual(["🔄 Ieškoti kitaip", "⬅️ Atgal", "✖️ Atšaukti"]);
    await press("w:sp:221234");
    await press("w:mus");
    await say("zzzz");
    wizardMessageId = (await state())!.message_id;
    expect(net.last.text).toContain(NOTHING_FOUND);
    expect(buttonFor(net.last, "🔄 Ieškoti kitaip")).toBeTruthy();
    await press("w:again");
    expect(net.last.text).toContain("Parašykite miesto ar rajono pavadinimą");
    expect(net.last.text).not.toContain(NOTHING_FOUND);
  });

  it("'✅ Stebiu!' names the watch: specialty and municipality for any institution", async () => {
    await start();
    await press("w:who:a");
    await press("w:sp:221227");
    await press("w:mu:6");
    await press("w:in:any");
    await press("w:sv:any");
    await press("w:un:any");
    await press("w:fr:now");
    await press("w:ok");
    expect(net.tg("editMessageText").pop().text.split("\n").slice(0, 2)).toEqual(["✅ <b>Stebiu!</b>", "Neurologas · Kauno m."]);
  });
});

describe("healthcare service step", () => {
  const EP = "Kardiologija (Elektrofiziologija: implantuojamųjų prietaisų patikra) II lygis";
  const EP_SHORT = "Elektrofiziologija: implantuojamųjų prietaisų patikra · II lygis";
  const KK_CARDIO: SummaryRow[] = [
    { org: KK, name: "Kauno klinikos", service: EP, serviceId: 31, earliest: lt("2026-12-17T09:00") },
    { org: KK, name: "Kauno klinikos", service: "Kardiologija", serviceId: 32, earliest: lt("2027-01-05T10:00"), referral: "T" },
    { org: KK, name: "Kauno klinikos", service: "Kardiologija (Echokardiografija)", serviceId: 33, earliest: lt("2026-12-20T08:00") },
    { org: 555, name: "VšĮ Šančių šeimos klinika", service: "Kardiologija", serviceId: 34, earliest: lt("2026-12-01T08:00") },
  ];
  const serviceButtons = () => buttons(net.last).filter((b) => b.callback_data.startsWith("w:sv:"));
  const savedCriteria = async () => JSON.parse((await row<{ criteria_json: string }>("SELECT criteria_json FROM watches"))!.criteria_json) as WatchCriteria;

  async function toInstitution(summary = KK_CARDIO) {
    net.summary = summary;
    await start();
    await press("w:who:a");
    await press("w:sp:221221");
    await press("w:mu:6");
  }

  it("labels: 'Profession (Detail) Level' → 'Detail · Level'; general consultations → 'Bendra konsultacija'", () => {
    expect(shortServiceName(EP)).toBe(EP_SHORT);
    expect(shortServiceName("Kardiologija")).toBe("Kardiologija");
    for (const name of ["Kardiologija", "Kardiologija (Suaugusiems)", "Vaikų kardiologija (Vaikams)", "Oftalmologija (Bendroji praktika) II lygis"]) expect(isGeneralService(name)).toBe(true);
    for (const name of [EP, "Kardiologija (Echokardiografija)"]) expect(isGeneralService(name)).toBe(false);
    expect(serviceButtonLabel("Kardiologija (Suaugusiems)")).toBe("Bendra konsultacija");
    expect(serviceButtonLabel("Vaikų kardiologija (Vaikams)")).toBe("Bendra konsultacija (vaikams)");
    expect(serviceButtonLabel(EP)).toBe(EP_SHORT);
  });

  it("several services: date first, general consultation first; the title names the chosen service", async () => {
    await toInstitution();
    await press("w:in:" + KK);
    expect(net.last.text).toContain("5 žingsnis iš 8");
    expect(net.last.text).toContain("Kokios paslaugos reikia?");
    expect(net.last.text).toContain(SERVICE_HELP);
    expect(net.last.text).not.toContain("Visoms paslaugoms");
    expect(serviceButtons().map((b) => [b.text, b.callback_data])).toEqual([
      ["nuo saus. 5 d. · Bendra konsultacija · reikia siuntimo", "w:sv:0"],
      [`nuo gruod. 17 d. · ${EP_SHORT}`, "w:sv:1"],
      ["nuo gruod. 20 d. · Kardiologija (Echokardiografija)", "w:sv:2"],
      ["✅ Bet kuri paslauga", "w:sv:any"],
    ]);
    await press("w:sv:0");
    expect(net.last.text).toContain("6 žingsnis iš 8");
    await press("w:back");
    expect(net.last.text).toContain("Kokios paslaugos reikia?");
    await press("w:sv:0");
    await press("w:un:any");
    await press("w:fr:now");
    expect(net.last.text).toContain("8 žingsnis iš 8");
    expect(net.last.text).toContain("🔬 Paslauga: Bendra konsultacija");
    await press("w:ok");
    expect(await savedCriteria()).toMatchObject({ organizationId: KK, healthcareServiceIds: [32], serviceLabel: "Bendra konsultacija", label: "Kardiologas" });
    const done = net.tg("editMessageText").pop().text;
    expect(done.split("\n")[1]).toBe("Kardiologas (bendra konsultacija) · Kauno klinikos");
    expect(done).toContain("Šiuo metu artimiausias laikas – 2027 m. sausio 5 d. 10:00.");
    await say(texts.BTN_LIST);
    expect(net.tg("sendMessage").pop().text).toContain("<b>📌 Kardiologas (bendra konsultacija) · Kauno klinikos</b>");
  });

  it("a long service label is trimmed so the title stays within 55 characters", async () => {
    await toInstitution();
    await press("w:in:" + KK);
    await press("w:sv:1");
    await press("w:un:any");
    await press("w:fr:now");
    await press("w:ok");
    const title = net.tg("editMessageText").pop().text.split("\n")[1];
    expect(title).toMatch(/^Kardiologas \(elektrofiziologija: .*…\) · Kauno klinikos$/);
    expect(title.length).toBeLessThanOrEqual(55);
  });

  it("no general service and the same tag everywhere: other help line, tag said once", async () => {
    await toInstitution([
      { org: KK, name: "Kauno klinikos", service: EP, serviceId: 31, earliest: lt("2026-12-17T09:00"), referral: "T" },
      { org: KK, name: "Kauno klinikos", service: "Kardiologija (Echokardiografija)", serviceId: 33, earliest: lt("2026-12-20T08:00"), referral: "T" },
    ]);
    await press("w:in:" + KK);
    expect(net.last.text).toContain(SERVICE_HELP_NO_GENERAL);
    expect(net.last.text).not.toContain(SERVICE_HELP);
    expect(net.last.text).toContain("Visoms paslaugoms reikia siuntimo.");
    expect(serviceButtons().map((b) => b.text)).toEqual([`nuo gruod. 17 d. · ${EP_SHORT}`, "nuo gruod. 20 d. · Kardiologija (Echokardiografija)", "✅ Bet kuri paslauga"]);
  });

  it("'Bet kuri paslauga': no service filter, earliest of all services", async () => {
    await toInstitution();
    await press("w:in:" + KK);
    await press("w:sv:any");
    await press("w:un:any");
    await press("w:fr:now");
    expect(net.last.text).toContain("🔬 Paslauga: bet kuri");
    await press("w:ok");
    const criteria = await savedCriteria();
    expect(criteria.healthcareServiceIds).toBeNull();
    expect(criteria.serviceLabel).toBeUndefined();
    const done = net.tg("editMessageText").pop().text;
    expect(done.split("\n")[1]).toBe("Kardiologas · Kauno klinikos");
    expect(done).toContain("2026 m. gruodžio 17 d. 09:00");
  });

  it("one service only (adult and general variants count as one): the step is skipped, 7 steps", async () => {
    await toInstitution([
      { org: 555, name: "Šančių šeimos klinika", service: "Kardiologija", serviceId: 34, earliest: lt("2026-12-01T08:00") },
      { org: 555, name: "Šančių šeimos klinika", service: "Kardiologija (Suaugusiems)", serviceId: 36, earliest: lt("2026-12-02T08:00") },
    ]);
    await press("w:in:555");
    expect(net.last.text).toContain("Iki kada");
    expect(net.last.text).toContain("5 žingsnis iš 7");
    await press("w:back");
    expect(net.last.text).toContain("Kurioje gydymo įstaigoje?");
    await press("w:in:555");
    await press("w:un:any");
    expect(net.last.text).toContain("6 žingsnis iš 7");
    await press("w:fr:now");
    expect(net.last.text).toContain("7 žingsnis iš 7");
    expect(net.last.text).toContain("🔬 Paslauga: bet kuri");
    await press("w:ok");
    expect((await savedCriteria()).healthcareServiceIds).toBeNull();
  });

  it("doctor branch never shows the service step", async () => {
    net.summary = KK_CARDIO;
    await maybeRefreshInstitutions(env, { groupsChecked: 0, groupsDeferred: 0, subrequests: 0, notificationsSent: 0, durationMs: 0 }, { fetch: net.fetch, now: NOW, log: () => {} });
    net.specialists = [{ id: 7, fullName: "", spcAsmVardas: "ONA", spcAsmPavarde: "ONAITĖ", institution: { istgId: KK } }];
    await start();
    await press("w:who:a");
    await press("w:spd");
    await press("w:mu:6");
    await say("klinikos");
    wizardMessageId = (await state())!.message_id;
    await press("w:di:" + KK);
    await say("onaite");
    wizardMessageId = (await state())!.message_id;
    await press("w:dr:7");
    expect(net.last.text).toContain("Iki kada");
    expect(net.last.text).toContain("6 žingsnis iš 8");
  });

  it("pages services 8 per page", async () => {
    await toInstitution(Array.from({ length: 10 }, (_, i) => ({ org: KK, name: "Kauno klinikos", service: `Kardiologija (Tyrimas ${i})`, serviceId: 300 + i, earliest: lt("2026-12-01T08:00") + i * 86_400_000 })));
    await press("w:in:" + KK);
    expect(serviceButtons().filter((b) => b.callback_data !== "w:sv:any")).toHaveLength(8);
    expect(net.last.text).toContain("Puslapis 1 iš 2.");
    await press("w:svp:1");
    expect(serviceButtons().map((b) => b.text)).toEqual(["nuo gruod. 9 d. · Kardiologija (Tyrimas 8)", "nuo gruod. 10 d. · Kardiologija (Tyrimas 9)", "✅ Bet kuri paslauga"]);
    await press("w:sv:9");
    await press("w:un:any");
    await press("w:fr:now");
    expect(net.last.text).toContain("🔬 Paslauga: Kardiologija (Tyrimas 9)");
  });

  it("any institution: services from all institutions, same label and tags share one button", async () => {
    await toInstitution([...KK_CARDIO, { org: 556, name: "Kita klinika", service: EP, serviceId: 35, earliest: lt("2026-12-16T08:00") }]);
    await press("w:in:any");
    expect(serviceButtons().map((b) => b.text)).toEqual([
      "nuo gruod. 1 d. · Bendra konsultacija",
      "nuo saus. 5 d. · Bendra konsultacija · reikia siuntimo",
      `nuo gruod. 16 d. · ${EP_SHORT}`,
      "nuo gruod. 20 d. · Kardiologija (Echokardiografija)",
      "✅ Bet kuri paslauga",
    ]);
    await press("w:sv:2");
    await press("w:un:any");
    await press("w:fr:now");
    await press("w:ok");
    expect((await savedCriteria()).healthcareServiceIds).toEqual([31, 35]);
  });

  describe("duplicates", () => {
    async function makeWatch(until = "w:un:any", service = "w:sv:0") {
      await toInstitution();
      await press("w:in:" + KK);
      await press(service);
      await press(until);
      await press("w:fr:now");
      await press("w:ok");
    }
    const count = async () => (await row<{ n: number }>("SELECT COUNT(*) AS n FROM watches"))!.n;

    it("the same watch again (even paused) is not created; the existing one is shown with its buttons", async () => {
      await makeWatch();
      const id = (await row<{ id: number }>("SELECT id FROM watches"))!.id;
      await db.prepare("UPDATE watches SET status = 'paused' WHERE id = ?").bind(id).run();
      await makeWatch();
      expect(await count()).toBe(1);
      expect(net.tg("editMessageText").pop().text).toBe(DUPLICATE_WATCH);
      const card = net.tg("sendMessage").pop();
      expect(card.text).toContain("Kardiologas (bendra konsultacija) · Kauno klinikos");
      expect(buttons(card).map((b) => b.callback_data)).toEqual([`r:${id}`, `d:${id}`]);
      expect(await state()).toBeNull();
    });

    it("another until date or another service makes a new watch", async () => {
      await makeWatch();
      await makeWatch("w:un:14d");
      await makeWatch("w:un:any", "w:sv:1");
      expect(await count()).toBe(3);
    });
  });

  describe("check flow", () => {
    beforeEach(async () => {
      net.summary = KK_CARDIO;
      await ensureUser(db, USER, false, NOW);
    });
    const base: WatchCriteria = { municipalityId: 6, organizationId: KK, professionCode: 221221, label: "Kardiologas", organizationName: "Kauno klinikos" };
    const opened = () => net.ipr("/api/appointments/dates/public").map((c) => Number(c.url.searchParams.get("healthCareServiceId")));

    it("only the chosen services' groups are opened; header is the watch title, slots skip the service name", async () => {
      await createWatch(db, { chatId: USER, criteria: { ...base, healthcareServiceIds: [31], serviceLabel: EP_SHORT }, untilDate: null }, NOW);
      const report = await runChecks(env, { fetch: net.fetch, now: NOW, log: () => {} });
      expect(opened()).toEqual([31]);
      expect(report.subrequests).toBe(1 + 2 + 1);
      const digest = net.tg("sendMessage")[0];
      expect(digest.text.split("\n")[1]).toBe(texts.watchLabel({ id: 1, criteria_json: JSON.stringify({ ...base, healthcareServiceIds: [31], serviceLabel: EP_SHORT }) }));
      expect(digest.text.split("\n")[1]).toMatch(/^Kardiologas \(elektrofiziologija/);
      expect(digest.text).not.toContain("<i>"); // no tags, no institution: the line is omitted
      expect(digest.text).toContain("<b>09:00</b> – Ona Onaitė\n\nRegistracija");
      expect(digest.reply_markup.inline_keyboard).toHaveLength(3);
    });

    it("watches sharing one summary: each gets only its own services", async () => {
      await createWatch(db, { chatId: USER, criteria: { ...base, healthcareServiceIds: [32], serviceLabel: "Bendra konsultacija" }, untilDate: null }, NOW);
      await createWatch(db, { chatId: USER, criteria: { ...base, healthcareServiceIds: null }, untilDate: null }, NOW);
      await runChecks(env, { fetch: net.fetch, now: NOW, log: () => {} });
      expect(net.ipr("/api/searches/appointments/times")).toHaveLength(1);
      expect(opened().sort()).toEqual([31, 32, 33]);
      const [first, second] = net.tg("sendMessage");
      expect(first.text.split("\n")[1]).toBe("Kardiologas (bendra konsultacija) · Kauno klinikos");
      expect(first.reply_markup.inline_keyboard).toHaveLength(3);
      expect(first.text).toContain("<i>reikia siuntimo</i>");
      expect(second.text.split("\n")[1]).toBe("Kardiologas · Kauno klinikos");
      expect(second.text).toContain("<i>Kardiologija · reikia siuntimo</i>");
      expect(second.reply_markup.inline_keyboard).toHaveLength(5);
    });

    it("any-institution watch with one service: slots show only the institution", async () => {
      const { organizationId: _o, organizationName: _n, ...anyOrg } = base;
      await createWatch(db, { chatId: USER, criteria: { ...anyOrg, municipalityName: "Kauno m.", healthcareServiceIds: [34], serviceLabel: "Bendra konsultacija" }, untilDate: null }, NOW);
      await runChecks(env, { fetch: net.fetch, now: NOW, log: () => {} });
      const digest = net.tg("sendMessage")[0];
      expect(digest.text.split("\n")[1]).toBe("Kardiologas (bendra konsultacija) · Kauno m.");
      expect(digest.text).toContain("<i>Šančių šeimos klinika</i>");
    });
  });
});

describe("institution search ranking and labels", () => {
  it("ranks by the displayed short name, not the long official name", () => {
    const items = ["Lietuvos sveikatos mokslų universiteto ligoninė Kauno klinikos", "VšĮ Klinikų poliklinika"];
    expect(searchByName(items, "klinik", (n) => n)).toEqual([items[1], items[0]]);
    expect(searchByName(items, "klinik", (n) => n, Infinity, { rankName: (n) => (n.includes("Kauno klinikos") ? "Kauno klinikos" : n) })).toEqual([items[0], items[1]]);
    expect(searchByName(items, "klinik", (n) => n, Infinity, { first: (n) => n === items[0] })).toEqual([items[0], items[1]]);
  });

  it("institutions with times for the chosen profession come first and show their earliest date", async () => {
    net.summary = [{ org: 1359175020, name: "VšĮ Kauno miesto poliklinika", service: "Konsultacija", serviceId: 41, earliest: lt("2026-12-03T08:00") }];
    await start();
    await press("w:who:a");
    await press("w:sp:221228");
    await press("w:mu:6");
    await press("w:ins");
    await say("poliklinika");
    const found = buttons(net.last).filter((b) => b.callback_data.startsWith("w:in:"));
    expect(found[0]).toEqual({ text: "Kauno miesto poliklinika · Pramonės pr. 31 · nuo gruod. 3 d.", callback_data: "w:in:1359175020" });
    expect(found.slice(1).map((b) => b.text).sort()).toEqual(["Kauno miesto poliklinika · Šilainių pl. 18", "Žaliakalnio poliklinika · Kovo 11-osios g. 5", "Žaliakalnio poliklinika · Savanorių pr. 1"]);
  });

  it("names drop the part after a comma and in parentheses, with or without a street", async () => {
    expect(orgLabel("VšĮ Sveikatos centras, Kauno filialas (buvęs Medikas)", "Laisvės al. 1")).toBe("Sveikatos centras · Laisvės al. 1");
    expect(orgLabel("UAB Labai ilgas klinikos pavadinimas be kablelio", "Gedimino pr. 1").length).toBeLessThanOrEqual(40);
    expect(orgLabel("Šančių klinika (filialas)")).toBe("Šančių klinika");
    net.summary = [{ org: 4100, name: "UAB Sveikatos centras, Kauno filialas", service: "Konsultacija", serviceId: 42, earliest: lt("2026-12-03T08:00") }];
    await start();
    await press("w:who:a");
    await press("w:sp:221228");
    await press("w:mu:6");
    expect(buttonFor(net.last, "Sveikatos centras · nuo gruod. 3 d.")!.callback_data).toBe("w:in:4100");
  });
});
