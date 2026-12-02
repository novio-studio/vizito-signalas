# Privacy

Vizito signalas is built to know as little as possible about the people who use it. This page describes
exactly what the code stores, for how long, and how it is deleted. It describes the software in this
repository; whoever runs an instance is responsible for running it as described. The public privacy policy
(in Lithuanian) is at [vizitosignalas.lt/privatumas](https://vizitosignalas.lt/privatumas).

## In short

- The bot stores your **Telegram chat id** and **what your watches look for**. Nothing else about you.
- Before your first watch, the bot asks for your **consent**, because what you look for can reveal
  something about your health.
- It never asks for, and never stores, your name, username, phone number, personal code (asmens kodas),
  e.sveikata login or health data.
- Expired watches are deleted **30 days** after they end.
- **`/delete`** removes everything at once. If you **block the bot**, your data is removed automatically the
  next time the bot tries to message you.
- Your data is stored on Cloudflare, used only to send notifications, and never sold or shared.
- For each day the bot keeps only total counts (new users, watches created, notifications sent). They are not
  linked to any person and cannot identify anyone.

## What is stored, table by table

The bot reads only the chat id and the text or button you send from each Telegram update. It does not store
the rest of the update (your name, username, language or profile).

| Table            | Personal data                                                                                                                                                                                                                                                                                                                     |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `users`          | Your chat id, when you first wrote to the bot, whether the chat is the admin chat, and when you gave consent (empty until you do).                                                                                                                                                                                                |
| `watches`        | Per watch: your chat id; the search criteria — municipality, optional institution, specialty or doctor (public e.sveikata ids and display names), chosen services, whether it is a child's search, start and until dates; status (active, paused, expired); when it was last checked and whether that worked; the time of the latest slot already sent to you; whether you pressed "Netinka – ieškoti toliau" and when. |
| `notified`       | Ids of the public appointment slots already sent for each watch, with the time they were sent.                                                                                                                                                                                                                                   |
| `wizard_state`   | While you set up a new watch: the step you are on and the choices so far, plus the id of the bot's message. Ignored after 1 hour.                                                                                                                                                                                                |
| `chat_limits`    | A per-chat counter of recent updates (60-second window) and your last button press, used only for rate limiting and ignoring double taps.                                                                                                                                                                                        |
| `removed_users`  | When a chat was removed because Telegram reported it gone, and Telegram's reason text. **No chat id.**                                                                                                                                                                                                                          |

The other tables hold no personal data: `search_runs`, `search_entries` and `search_dates` (per search, shared by everyone
asking the same question: public free slots and counts), `summary_groups` (no longer used), `runs` (counts per check run), `daily_stats` (only
total counts per day: new users, watches created, notifications sent), `settings` (bot-wide flags), and `ref_cache` and
`institutions` (public reference lists from e.sveikata).

A watch for a specific doctor stores that doctor's public practitioner id and name, as listed in the public
appointment search. It says only that someone is looking for an appointment with them, not who.

## Consent

Watch criteria (for example a specialty) can reveal information about health, so the legal basis for storing
watches is your explicit consent (GDPR Art. 6(1)(a) and Art. 9(2)(a)). Before you create a watch, or extend an
expired one, the bot shows a short consent message with a link to the privacy policy. "✅ Sutinku" stores the
time in `users.consented_at` and continues; "Nesutinku" stores nothing and no watch is created. The admin chat
is asked like everyone else. Watches created before consent was introduced keep working; their owners are
asked the next time they create or extend a watch. `/delete` withdraws consent by deleting the user row.

The rate-limit counter in `chat_limits` is kept on the basis of legitimate interest (GDPR Art. 6(1)(f)): it
keeps the bot reliable and protects it from abuse.

## What is not stored

- Your name, Telegram username, phone number, profile photo or language.
- Personal codes, e.sveikata credentials, referrals, diagnoses or any health records. The bot never logs in to
  e.sveikata and cannot see your account.
- Whether you actually registered for a slot. The "Registruotis" button is an ordinary link to e.sveikata; the
  bot does not see what happens after you open it.
- Message history. The bot keeps no copy of the messages you send or receive.

## Retention

| Data                                       | Kept until                                                                                             |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| Your user row, active and paused watches   | You delete them, use `/delete`, or the bot finds your chat gone.                                       |
| Expired watches and their `notified` rows  | 30 days after the watch expired, unless you delete it sooner or extend it (it is then active again).  |
| `wizard_state`                             | You finish or cancel the wizard, start a new one, or use `/delete`. A draft older than 1 hour is discarded the next time you use the wizard. |
| `chat_limits`                              | Pruned when idle for more than a day, or on `/delete`.                                                 |
| `removed_users`                            | 30 days.                                                                                               |
| `runs`                                     | The latest 200 check runs.                                                                             |
| `daily_stats`                              | Kept; daily totals only, not linked to any person.                                                     |

Clean-up runs at the start of every scheduled check (every 5 minutes).

## Deletion

- **One watch:** "📋 Mano stebėjimai" → "🗑 Ištrinti" → "Taip, ištrinti" deletes the watch and its `notified`
  rows.
- **Everything:** `/delete` → "Taip, ištrinti" deletes, in one batch, all your watches and their `notified`
  rows, your wizard draft, your rate-limit row and your user row (with your consent time). Nothing about you
  remains in the database.
- **Blocked bot or deleted account:** when Telegram answers that the chat is gone (bot blocked, account
  deactivated, chat not found), the bot deletes exactly the same data as `/delete`, and records only the time
  and Telegram's reason in `removed_users` for the admin's statistics.

## Logs

The Worker writes structured log lines to Cloudflare's Workers Logs (observability is enabled in
`wrangler.jsonc`). Cloudflare also records request metadata for each invocation, and keeps logs for the
retention period of the account's plan. The application logs:

| Event                         | Contents                                                                                              |
| ----------------------------- | ----------------------------------------------------------------------------------------------------- |
| `check_run`                   | Counts only: groups checked and deferred, requests, notifications, expired watches, duration.        |
| `user_removed`                | Only Telegram's reason (for example "Forbidden: bot was blocked by the user"); no chat id.            |
| `bot_error`                   | Telegram's `update_id` and the error message, when handling an update failed.                         |
| `telegram_flood_wait`         | Telegram's requested wait time.                                                                       |
| `institutions_refreshed`, `institutions_refresh_failed`, `run_record_failed` | Counts or error messages; no personal data.                         |

Chat ids, message texts, search criteria and webhook bodies are not logged.

## Third parties

- **Telegram** delivers messages between you and the bot, under
  [Telegram's privacy policy](https://telegram.org/privacy).
- **Cloudflare** hosts the Worker, the database and the logs.
- **e.sveikata**'s public appointment search is queried with the search criteria only — never with anything
  that identifies you.

## Questions

Open an [issue](https://github.com/novio-studio/vizito-signalas/issues), or for anything sensitive use the
private reporting described in [SECURITY.md](../SECURITY.md).
