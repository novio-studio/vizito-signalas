import type { WatchCriteria } from "../check/criteria";
import { criteriaTitle, escapeHtml } from "../check/digest";
import { CHECK_INTERVAL_MIN, DAY_MS, vilniusDate, vilniusMidnight, vilniusTime } from "../check/time";
import { MAX_ACTIVE_WATCHES, type WatchView } from "../db/watches";
import { inlineKeyboard, type ReplyMarkup } from "./api";

export const CHECK_INTERVAL_MINUTES = CHECK_INTERVAL_MIN;

export const BTN_NEW = "➕ Naujas stebėjimas";
export const BTN_LIST = "📋 Mano stebėjimai";
export const BTN_HELP = "❓ Pagalba";
/** Last button of every digest: switches the watch to notify_mode 'any'. */
export const BTN_KEEP_SEARCHING = "Netinka – ieškoti toliau";
export const keepSearchingData = (watchId: number) => `m:${watchId}`;
export const KEEP_SEARCHING_OK = "Gerai – toliau pranešiu apie kiekvieną naujai atsiradusį laiką jūsų pasirinktu laikotarpiu, ne tik apie ankstesnius.";
/** Last row of every digest, after BTN_KEEP_SEARCHING: pauses the watch and counts a reported booking. */
export const BTN_BOOKED = "✅ Užsiregistravau";
export const bookedData = (watchId: number) => `b:${watchId}`;
export const BOOKED_OK = "Puiku! Stebėjimą sustabdžiau. Sėkmės vizite.";
/** Under BOOKED_OK: the watch list's own resume callback (r:), which turns that message into the watch card. */
export const bookedButtons = (watchId: number): ReplyMarkup => inlineKeyboard([[{ text: "▶️ Tęsti stebėjimą", callback_data: `r:${watchId}` }]]);

export const MENU: ReplyMarkup = {
  keyboard: [[{ text: BTN_NEW }], [{ text: BTN_LIST }], [{ text: BTN_HELP }]],
  resize_keyboard: true,
  is_persistent: true,
};

export const PRIVACY_URL = "https://vizitosignalas.lt/privatumas";

export const START_TEXT = `Sveiki! 👋

Aš – <b>Vizito signalas</b>. Padedu rasti laisvą laiką pas gydytoją: pats reguliariai tikrinu e.sveikata ir parašau jums, kai atsiranda laisvas laikas.

Užsiregistruoti reikės jums patiems e.sveikata svetainėje – aš tik pranešu, kad laikas atsirado.

Naudotis nemokama.

Privatumo politika: ${PRIVACY_URL}

Pasirinkite, ką norite daryti, meniu apačioje 👇`;

export const HELP_TEXT = `<b>❓ Kaip tai veikia</b>

• Pasirinkite gydytoją (specialybę arba konkretų gydytoją), vietą, gydymo įstaigą ir laikotarpį: iki kada ir nuo kada jums tinka vizitas.
• Laisvų laikų e.sveikata ieškau kas ${CHECK_INTERVAL_MINUTES} minučių visame jūsų laikotarpyje.
• Kai rasiu, atsiųsiu vieną žinutę su anksčiausiais laikais. Vėliau rašysiu tik tada, kai atsiras dar ankstesnis laikas.
• Jei laikas netinka, paspauskite „${BTN_KEEP_SEARCHING}“ – tada pranešiu apie kiekvieną naujai atsiradusį laiką jūsų laikotarpyje, ne tik apie ankstesnius. Apie jau esančius laikus nebepranešiu.
• Kai užsiregistruosite, paspauskite „${BTN_BOOKED}“ – stebėjimą sustabdysiu. Vėliau jį galėsite tęsti.
• Paspaudę „Registruotis“, pateksite į e.sveikata. Ten reikės prisijungti ir patvirtinti registraciją.
• Kai baigsis jūsų pasirinktas terminas, pranešiu ir pasiūlysiu stebėti toliau.
• Vienu metu galite turėti iki ${MAX_ACTIVE_WATCHES} aktyvių stebėjimų.

<b>🌐 Nuorodos</b>
Nuorodos atsidaro Telegram viduje esančioje naršyklėje. Jei patogiau savo įprastoje naršyklėje (pvz. Safari ar Chrome), Telegram nustatymuose galite pasirinkti, kad nuorodos būtų atidaromos išorinėje naršyklėje.

<b>🔒 Privatumas</b>
Saugau tik jūsų Telegram pokalbio numerį ir stebėjimų nustatymus (kokio gydytojo ar specialybės ir kokiam laikotarpiui ieškote). Nesaugau vardų, asmens kodų ar jūsų e.sveikata duomenų. Duomenys naudojami tik pranešimams siųsti ir niekam neperduodami.

Norėdami ištrinti visus savo duomenis, parašykite /delete.
☕ Paremti: https://ko-fi.com/noviostudio
Privatumo politika: ${PRIVACY_URL}`;

export const NO_WATCHES = `Kol kas neturite jokių stebėjimų.

Kai norėsite pradėti, spauskite „${BTN_NEW}“.`;

export const UNKNOWN_TEXT = "Atsiprašau, nesupratau. 🙂 Pasirinkite, ką norite daryti, meniu apačioje 👇";

export const RATE_LIMITED = "Per daug paspaudimų – palaukite minutę.";
export const BTN_EXTEND = "🔁 Stebėti dar mėnesį";
export const WATCH_EXPIRED = "Šis stebėjimas jau baigėsi.";
export const NOT_EXPIRED = "Šis stebėjimas dar veikia.";

export const WATCH_NOT_FOUND = "Šio stebėjimo neradau. Galbūt jis jau ištrintas.";
export const PAUSED_OK = "Stebėjimas pristabdytas.";
export const RESUMED_OK = "Stebėjimas vėl veikia.";
export const LIMIT_REACHED = `Vienu metu galima turėti iki ${MAX_ACTIVE_WATCHES} aktyvių stebėjimų. Pirma pristabdykite arba ištrinkite kitą stebėjimą.`;

export const DELETE_ALL_ASK = `<b>Ar tikrai norite ištrinti visus savo duomenis?</b>

Bus ištrinti visi jūsų stebėjimai ir jums nebesiųsiu pranešimų. Šio veiksmo atšaukti negalima.`;
export const DELETE_ALL_DONE = "✅ Visi jūsų duomenys ištrinti.";
export const DELETE_ALL_BYE = "Jei vėl prireiks, tiesiog parašykite /start. Sėkmės! 👋";
export const DELETE_ALL_CANCELLED = "Gerai, nieko netryniau.";

export const DELETE_ALL_BUTTONS = inlineKeyboard([
  [
    { text: "Taip, ištrinti", callback_data: "ua:y" },
    { text: "Ne", callback_data: "ua:n" },
  ],
]);

export const CONSENT_TEXT = `Prieš pradedant 🙂

Kad galėčiau pranešti apie laisvus laikus, saugosiu jūsų Telegram pokalbio numerį ir tai, ko ieškote (pvz., gydytojo specialybę). Iš to galima spręsti apie sveikatą, todėl reikia jūsų sutikimo.

Nesaugau vardų, asmens kodų ar e.sveikata duomenų. Duomenys naudojami tik pranešimams. Bet kada galite viską ištrinti – parašykite /delete.

Privatumo politika: ${PRIVACY_URL}`;
export const CONSENT_DECLINED = `Gerai. Be sutikimo negaliu sukurti stebėjimo. Jei apsigalvosite, spauskite „${BTN_NEW}“.`;

/** Consent buttons. After "Sutinku" the wizard starts, or with `extendWatchId` that expired watch is extended. */
export function consentButtons(extendWatchId?: number): ReplyMarkup {
  const accept = extendWatchId === undefined ? "c:y" : `c:y:${extendWatchId}`;
  return inlineKeyboard([
    [
      { text: "✅ Sutinku", callback_data: accept },
      { text: "Nesutinku", callback_data: "c:n" },
    ],
  ]);
}

const longDate = new Intl.DateTimeFormat("lt-LT", { timeZone: "Europe/Vilnius", year: "numeric", month: "long", day: "numeric" });

/** "2026-11-21 14:30" in Europe/Vilnius. */
export function vilniusDateTime(ms: number): string {
  return `${vilniusDate(ms)} ${vilniusTime(ms)}`;
}

const dayMonth = new Intl.DateTimeFormat("lt-LT", { timeZone: "Europe/Vilnius", month: "long", day: "numeric" });

/** "ką tik", "prieš 5 min.", "šiandien 14:30", "vakar 14:30", "lapkričio 20 d. 14:30" (Europe/Vilnius). */
export function relativeVilniusTime(ms: number, now: number): string {
  const minutes = Math.floor((now - ms) / 60_000);
  if (minutes < 1) return "ką tik";
  if (minutes < 60) return `prieš ${minutes} min.`;
  const day = vilniusDate(ms);
  const today = vilniusDate(now);
  const yesterday = new Date(Date.parse(today + "T00:00:00Z") - DAY_MS).toISOString().slice(0, 10);
  if (day === today) return `šiandien ${vilniusTime(ms)}`;
  if (day === yesterday) return `vakar ${vilniusTime(ms)}`;
  return `${dayMonth.format(ms)} ${vilniusTime(ms)}`;
}

function criteriaOf(watch: Pick<WatchView, "criteria_json">): WatchCriteria | null {
  try {
    return JSON.parse(watch.criteria_json) as WatchCriteria;
  } catch {
    return null;
  }
}

/**
 * "{doctor or specialty} · {short organization or municipality}", e.g. "Kardiologas · Vilniaus m.";
 * with a chosen service "Kardiologas (bendra konsultacija) · Kauno klinikos".
 */
export function watchLabel(watch: Pick<WatchView, "id" | "criteria_json">): string {
  return criteriaTitle(criteriaOf(watch), `Stebėjimas Nr. ${watch.id}`);
}

export function watchCard(watch: WatchView, now: number): string {
  const lines = [`<b>📌 ${escapeHtml(watchLabel(watch))}</b>`];
  // Noon avoids any edge of the day when formatting in Vilnius time.
  lines.push(periodLine(watch.start_date, watch.until_date));
  lines.push(watch.status === "active" ? "✅ Stebima" : watch.status === "expired" ? "⌛ Baigėsi" : "⏸ Pristabdyta");
  if (watch.status !== "expired") {
    lines.push(watch.last_checked_at ? `🕒 Tikrinta: ${relativeVilniusTime(watch.last_checked_at, now)}` : "🕒 Dar netikrinta");
  }
  if (watch.status === "active" && watch.last_status && watch.last_status !== "ok") {
    lines.push("⚠️ Paskutinį kartą patikrinti nepavyko – bandysiu dar kartą.");
  }
  return lines.join("\n");
}

/** "🗓️ Nuo … iki …", "🗓️ Nuo …", "🗓️ Iki …" or "🗓️ Bet kuri data". */
export function periodLine(startDate: string | null, untilDate: string | null): string {
  if (startDate && untilDate) return `🗓️ Nuo ${dateInWords(startDate)} iki ${dateInWords(untilDate)}`;
  if (startDate) return `🗓️ Nuo ${dateInWords(startDate)}`;
  return untilDate ? `🗓️ Iki ${dateInWords(untilDate)}` : "🗓️ Bet kuri data";
}

/** "2027 m. kovo 15 d." for a YYYY-MM-DD date. */
export function dateInWords(date: string): string {
  // Noon avoids any edge of the day when formatting in Vilnius time.
  return longDate.format(vilniusMidnight(date) + 12 * 3600_000);
}

export function watchButtons(watch: WatchView): ReplyMarkup {
  if (watch.status === "expired") return inlineKeyboard([[{ text: "🗑 Ištrinti", callback_data: `d:${watch.id}` }]]);
  const toggle =
    watch.status === "active"
      ? { text: "⏸ Pristabdyti", callback_data: `p:${watch.id}` }
      : { text: "▶️ Tęsti", callback_data: `r:${watch.id}` };
  return inlineKeyboard([[toggle, { text: "🗑 Ištrinti", callback_data: `d:${watch.id}` }]]);
}

export function deleteWatchAsk(watch: WatchView, now: number): { text: string; markup: ReplyMarkup } {
  return {
    text: `<b>Ar tikrai ištrinti šį stebėjimą?</b>\n\n${watchCard(watch, now)}`,
    markup: inlineKeyboard([
      [
        { text: "Taip, ištrinti", callback_data: `dy:${watch.id}` },
        { text: "Ne", callback_data: `dn:${watch.id}` },
      ],
    ]),
  };
}

export function watchDeleted(label: string): string {
  return `🗑 Stebėjimas „${escapeHtml(label)}“ ištrintas.`;
}

/** "1 laisvą laiką", "2 laisvus laikus", "10 laisvų laikų", "21 laisvą laiką" (accusative, Lithuanian plural rules). */
export function freeSlotsAccusative(n: number): string {
  const lastTwo = n % 100;
  const last = n % 10;
  if (last === 0 || (lastTwo >= 11 && lastTwo <= 19)) return `${n} laisvų laikų`;
  if (last === 1) return `${n} laisvą laiką`;
  return `${n} laisvus laikus`;
}

/** The one message a user gets when a watch's until date has passed; `notifiedCount` = slots ever sent for it. */
export function expiryNotice(watch: Pick<WatchView, "id" | "criteria_json" | "until_date">, notifiedCount = 0): { text: string; markup: ReplyMarkup } {
  const until = `Iki ${dateInWords(watch.until_date!)}`;
  const outcome =
    notifiedCount > 0
      ? `${until} pranešiau apie ${freeSlotsAccusative(notifiedCount)}. Jei dar neužsiregistravote – galite stebėti toliau.`
      : `${until} laisvo laiko neradau.`;
  return {
    text: `⌛ Stebėjimas baigėsi\n${escapeHtml(watchLabel(watch))}\n${outcome}`,
    markup: inlineKeyboard([[{ text: BTN_EXTEND, callback_data: `x:${watch.id}` }], [{ text: BTN_NEW, callback_data: "nw" }]]),
  };
}

export function extendedOk(untilDate: string): string {
  return `Stebėsiu iki ${dateInWords(untilDate)}`;
}
