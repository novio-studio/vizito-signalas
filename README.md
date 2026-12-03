<div align="center">

<p align="center"><img src="docs/images/brand/logo.svg" width="96" height="96" alt="Vizito signalas logo"></p>

# Vizito signalas

**Get a Telegram message when a free doctor's appointment appears in Lithuania's e.sveikata — free and open source.**

[![CI](https://github.com/novio-studio/vizito-signalas/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/novio-studio/vizito-signalas/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/novio-studio/vizito-signalas?sort=semver)](https://github.com/novio-studio/vizito-signalas/releases)

[**Try the bot**](https://t.me/VizitoSignalasBot) · [How it works](#how-it-works) · [Self-hosting](#self-hosting) · [🇱🇹 Lietuviškai](README.lt.md)

<p align="center"><img src="docs/images/demo.gif" width="320" alt="Creating a watch in the Telegram bot and receiving a notification about free appointment slots"></p>

</div>

---

## Why

Patients in Lithuania look for free appointments in [e.sveikata](https://www.esveikata.lt) by hand. When
someone cancels, a slot opens up again — at an unpredictable moment, and often only for a short time. Finding
one means opening the search again and again.

Vizito signalas does the looking for you. Tell the bot which doctor you need, where, and for which dates; it checks
the public appointment search regularly and sends you a message with a link as soon as a matching slot
appears. You then register yourself in e.sveikata, as usual.

## Screenshots

<p align="center">
  <img src="docs/images/screenshots/01-start.png" alt="Welcome message from the bot with the main menu: New watch, My watches, Help" width="49%"> <img src="docs/images/screenshots/03-institution.png" alt="Wizard step 4: choosing an institution, each button showing its nearest free time" width="49%">
</p>

<p align="center">
  <img src="docs/images/screenshots/06-notification.png" alt="Notification listing new free appointment times, with Register buttons that open e.sveikata" width="49%"> <img src="docs/images/screenshots/07-my-watches.png" alt="My watches: each watch with its until date, status, and Pause and Delete buttons" width="49%">
</p>

<details>
<summary>More screenshots</summary>
<p align="center">
  <img src="docs/images/screenshots/02-specialty.png" alt="Wizard step 2: choosing a doctor's specialty from popular buttons or by search" width="49%"> <img src="docs/images/screenshots/04-confirm.png" alt="Confirmation step summarising who, doctor, place, institution, service and until date" width="49%">
</p>

<p align="center">
  <img src="docs/images/screenshots/05-watching.png" alt="Confirmation that the watch has started, with the nearest free time right now" width="49%"> <img src="docs/images/screenshots/08-expired.png" alt="Message that a watch has ended, with how many free times were reported and buttons to watch another month or start a new watch" width="49%">
</p>
</details>

<sub>Screenshots are from a test instance. Appointment times are real data from the public registry at the time of capture; doctors' names are blurred.</sub>

## Features

- **Specialty or a specific doctor.** Pick a popular specialty, search all specialties by name, or search a
  doctor by surname within an institution. Adult and children's searches are kept apart.
- **Where and what.** Choose a municipality, then one institution (each shown with its nearest free time) or
  any institution there, and — where an institution offers several — a specific service.
- **Until date.** Any date, within 2 weeks, 1 month, 3 months, or a date you type. Only slots up to that day
  are reported.
- **Start date ("Nuo kada").** From now, in 2 days, in a week, or a date you type. Only slots from that day
  on are reported.
- **The whole window.** Every check covers all days from the start to the until date, not only the first few.
- **Digest notifications.** One message per watch per check with up to 5 of the earliest new slots, grouped by
  day, marked when a referral is needed or the visit is paid, each with its own **Registruotis** button that
  opens the slot in e.sveikata.
- **Earlier-only follow-ups.** After the first message, the bot writes again only when a slot appears that is
  earlier than the latest one it already showed you. If the times shown do not suit you, the
  **Netinka – ieškoti toliau** button under every notification switches that watch to report every slot that
  newly appears anywhere within its dates, not only earlier ones; slots that already existed are not sent. No
  slot is reported twice.
- **Booked.** The **✅ Užsiregistravau** button, the last one under every notification, pauses that watch.
- **Expiry and extend.** When the until date passes, the watch ends with a short summary and a one-tap
  "watch one more month" button.
- **Privacy-friendly `/delete`.** One command removes everything the bot stores about you. Users who block the
  bot are removed automatically.
- **Simple management.** Up to 3 active watches per person; pause, resume or delete each one; duplicate
  watches are detected.
- **Admin commands.** `/stats`, `/health`, `/queue`, `/pause`, `/resume` in the admin chat, plus alerts when
  e.sveikata stops answering or checks fall behind.
- **Capacity-aware scheduling.** Each search is due every 15 minutes; a fixed per-run request budget, oldest
  first ordering and shared searches keep the load on e.sveikata small and predictable.

The bot speaks Lithuanian, in plain language written with older users in mind.

<details>
<summary>What a notification looks like</summary>

```text
🔔 Atsirado laisvų laikų
Kardiologas · Pavyzdžių klinika

🗓️ 2026 m. gruodžio 2 d., trečiadienis
08:30 – Jonas Jonaitis
Kardiologo konsultacija · reikia siuntimo

11:00 – Ona Onaitė
Kardiologo konsultacija · reikia siuntimo

🗓️ 2026 m. gruodžio 4 d., penktadienis
09:15 – Jonas Jonaitis
Kardiologo konsultacija · reikia siuntimo

Registracija vyksta e.sveikata.lt (reikės prisijungti).

[ Registruotis gruod. 2 d. 08:30 ]
[ Registruotis gruod. 2 d. 11:00 ]
[ Registruotis gruod. 4 d. 09:15 ]
```

Rendered by the real digest code with fictional names and a fictional clinic.

</details>

## How it works

```mermaid
flowchart TD
    user(["You"])
    tg["Telegram"]
    ipr["e.sveikata search"]

    subgraph cf["Cloudflare"]
        worker["Webhook"]
        cron["Cron · 5 min"]
        check["Check run"]
        db[("D1")]
    end

    user <-->|chat| tg
    tg -->|updates| worker
    worker -->|replies| tg
    worker <--> db
    cron --> check
    check <--> db
    check -->|searches| ipr
    check -->|digests| tg
```

The bot is a single Cloudflare Worker with a D1 (SQLite) database. Telegram delivers every message and button
press to the Worker's webhook, which checks a secret header, answers at once and keeps the conversation state
(the "new watch" wizard, your watches) in D1. Every 5 minutes a cron trigger starts a check run: watches that
ask the same question share one search, each search is due again 15 minutes after its last check, and the
oldest searches go first. For every due search the Worker calls the same public appointment search that the
e.sveikata website uses for the whole date window. It keeps a per-day cache of the slots it has seen: when the
summary matches the cache, the check is a single request; when it does not, one calendar call and range summaries
narrow the change down to the day that changed, and only that day is fetched. Each watch then gets one digest with
the slots that concern it.

It stays polite to e.sveikata by design: a run makes at most 40 outgoing requests (Telegram messages and admin
alerts included) and at most 4 at a time; an unchanged search costs one request; a search that gets HTTP 429 or 503 backs off for 30 minutes; and every request
identifies the bot with a `User-Agent` that names the site and a contact email. Details are in
[docs/architecture.md](docs/architecture.md).

## Try it

Open **[t.me/VizitoSignalasBot](https://t.me/VizitoSignalasBot)** in Telegram and press **Start**. It is free.

## Self-hosting

You need a Cloudflare account (Workers and D1; the free plan is enough for a small bot), a domain on Cloudflare
for the Worker's custom route, Node.js with npm, and a Telegram bot token from
[@BotFather](https://t.me/BotFather).

1. Fork and clone the repository, then `npm ci`.
2. Create the database with `npx wrangler d1 create vizito-signalas` and put its id into `wrangler.jsonc`.
3. Replace the production domain in `wrangler.jsonc` (`routes`) and in `scripts/setup-prod.mjs` (`BASE_URL`)
   with your own, and set your own `USER_AGENT` in `src/ipr/client.ts`.
4. Put `TELEGRAM_BOT_TOKEN` and `ADMIN_CHAT_ID` into `.env.production` (never committed).
5. Apply the migrations, deploy, and run `npm run setup:prod` to store the secrets and register the webhook.

The full procedure, updates, migrations and secret rotation are in [docs/deploy.md](docs/deploy.md).

### Configuration

| Name                      | Kind         | Required | Purpose                                                                 |
| ------------------------- | ------------ | -------- | ----------------------------------------------------------------------- |
| `DB`                      | D1 binding   | yes      | The database (set in `wrangler.jsonc`).                                 |
| `TELEGRAM_BOT_TOKEN`      | secret       | yes      | Bot API token from @BotFather.                                          |
| `TELEGRAM_WEBHOOK_SECRET` | secret       | yes      | Must match Telegram's secret header; generated by `npm run setup:prod`. |
| `ADMIN_CHAT_ID`           | secret       | yes¹     | Telegram chat id that gets admin commands and alerts.                   |
| `DEV_MODE`                | var          | no       | `1` enables the `/dev/*` helper routes. Set only in `.dev.vars`.        |

¹ The Worker runs without it (no admin features), but `npm run setup:prod` requires it.

## Development

```sh
npm ci
npm run typecheck && npm test
npm run dev -- --test-scheduled
```

Local development uses a separate test bot and a local D1 database. Setting up the test bot, the tunnel for
the webhook, the `/dev/*` helpers and the capacity simulation are described in
[docs/development.md](docs/development.md).

## Privacy

The bot stores your Telegram chat id and what your watches look for — no names, personal codes or e.sveikata
data. It is stored on Cloudflare, used only to send notifications, and never sold or shared. Expired watches are deleted 30 days after they end, `/delete` removes everything at once, and people who
block the bot are removed automatically. Because what you look for can reveal something about your health, the
bot asks for your consent before your first watch. Exactly what is stored, for how long, and what is logged:
[docs/privacy.md](docs/privacy.md).

## Roadmap

- A website and email notifications, for people who do not use Telegram
- SMS notifications, and watches on behalf of a family member
- Quiet hours, so no messages arrive at night
- More languages, including Ukrainian and English
- Open data on appointment waiting times
- A minimal admin dashboard

Ideas and feedback are welcome in [issues](https://github.com/novio-studio/vizito-signalas/issues).

## Support

The bot is free to use. Tips via [Ko-fi](https://ko-fi.com/noviostudio) help cover server and domain costs.
You can also sponsor the project through [GitHub Sponsors](https://github.com/sponsors/northlamp).

## Contributing

Contributions are welcome — code, Lithuanian copy, documentation and bug reports alike. Please read
[CONTRIBUTING.md](CONTRIBUTING.md) and follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Security

Please do not report vulnerabilities in public issues. Use GitHub's private vulnerability reporting as described
in [SECURITY.md](SECURITY.md).

## Author

Made by Simonas Jankūnas ([@northlamp](https://github.com/northlamp)) at Novio ([novio.lt](https://novio.lt)).

## License

[MIT](LICENSE) © 2026 Novio

## Disclaimer

Vizito signalas is an unofficial, independent project. It is not affiliated with, endorsed by or connected to
e.sveikata, Registrų centras or the Ministry of Health of the Republic of Lithuania. It only reads the public
appointment search data that anyone can see without logging in. It never registers anyone: you register
yourself in e.sveikata. Slots can be taken by someone else at any moment, so a notification is not a
guarantee of an appointment.

---

<div align="center">
<sub>Made with care by Novio</sub>
</div>
