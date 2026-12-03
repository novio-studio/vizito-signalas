# Architecture

Vizito signalas is one Cloudflare Worker (TypeScript, no runtime dependencies) and one D1 database. The
Worker has two entry points in [`src/index.ts`](../src/index.ts):

- **`fetch`** — the Telegram webhook at `/telegram/webhook`, plus `/dev/*` helpers that exist only when
  `DEV_MODE=1`. Every other path is a 404.
- **`scheduled`** — the cron trigger (`*/5 * * * *`), which runs a check run and then, if the run was light,
  refreshes the institutions list.

All times in the database are epoch milliseconds (UTC); calendar dates are `YYYY-MM-DD` in Europe/Vilnius.

## Contents

- [Modules](#modules)
- [Data model](#data-model)
- [The check run, step by step](#the-check-run-step-by-step)
- [Full-window coverage](#full-window-coverage)
- [Scheduling and capacity](#scheduling-and-capacity)
- [Failure handling and alerts](#failure-handling-and-alerts)
- [Security](#security)

## Modules

| Path                                                   | Responsibility                                                                                                            |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| [`src/index.ts`](../src/index.ts)                      | Routing for `fetch`; `scheduled` handler.                                                                                 |
| [`src/env.ts`](../src/env.ts)                          | The `Env` bindings and secrets.                                                                                           |
| [`src/budget.ts`](../src/budget.ts)                    | `SubrequestBudget` (hard cap on outgoing requests per run) and `limitConcurrency` (requests in flight).                   |
| [`src/bot/webhook.ts`](../src/bot/webhook.ts)          | Secret-header check, immediate `ok`, background processing; webhook, command menu and bot profile setup steps.            |
| [`src/bot/handler.ts`](../src/bot/handler.ts)          | Routes messages and button presses: menu, `/start`, `/pagalba`, `/delete`, watch cards, pause/resume/delete, extend.      |
| [`src/bot/wizard.ts`](../src/bot/wizard.ts)            | The "new watch" wizard, one message edited in place, state in `wizard_state`.                                             |
| [`src/bot/admin.ts`](../src/bot/admin.ts)              | Admin commands `/admin`, `/stats`, `/health`, `/queue`, `/pause`, `/resume`.                                              |
| [`src/bot/limits.ts`](../src/bot/limits.ts)            | Per-chat rate limit and double-tap detection, stored in D1 so every isolate sees the same counters.                       |
| [`src/bot/texts.ts`](../src/bot/texts.ts)              | All user-facing Lithuanian copy and the watch card / expiry notice builders.                                              |
| [`src/bot/api.ts`](../src/bot/api.ts)                  | Thin Telegram Bot API wrapper for interactive replies.                                                                    |
| [`src/check/run.ts`](../src/check/run.ts)              | The check run: grouping, scheduling, budget, digests, the leftover-budget refresh, failures, alerts.                      |
| [`src/check/coverage.ts`](../src/check/coverage.ts)    | Full-window search of one query group: summary, calendar diff, halving, first look, refresh; the per-group cache.         |
| [`src/check/criteria.ts`](../src/check/criteria.ts)    | `WatchCriteria`, the summary query and its `query_key` hash, service filters.                                             |
| [`src/check/digest.ts`](../src/check/digest.ts)        | Digest text and buttons, Lithuanian dates, short institution names.                                                       |
| [`src/check/notifier.ts`](../src/check/notifier.ts)    | Sends scheduled messages; removes gone chats; handles Telegram flood waits.                                               |
| [`src/check/telegram.ts`](../src/check/telegram.ts)    | Low-level Bot API call with timeout, error classification and one patient retry.                                          |
| [`src/check/time.ts`](../src/check/time.ts)            | Europe/Vilnius date helpers and the 15-minute check interval.                                                             |
| [`src/db/watches.ts`](../src/db/watches.ts)            | Users and watches: create, limit, duplicates, pause, expire, extend, delete, prune.                                       |
| [`src/ipr/client.ts`](../src/ipr/client.ts)            | Client for the public appointment search API at `ipr.esveikata.lt`: timeouts, pagination cap, response shape checks.      |
| [`src/ipr/reference.ts`](../src/ipr/reference.ts)      | Municipalities and professions (cached 24 h), the institutions table, name search.                                        |
| [`src/ipr/specialists.ts`](../src/ipr/specialists.ts)  | Doctors of one institution, cached 24 h, searched by name.                                                                |
| [`src/ipr/refresh.ts`](../src/ipr/refresh.ts)          | Refreshes the institutions table at most once per 24 h, only after a light run.                                           |
| [`src/ipr/probe.ts`](../src/ipr/probe.ts)              | One fixed summary query, used by `npm run probe` and the dev `/probe` route.                                              |
| [`src/dev/`](../src/dev/)                              | `DEV_MODE` helpers: fictional seed watches, ageing a watch, simulated outage, a cached slot made to "appear" again.       |
| [`scripts/`](../scripts/)                              | `setup-prod.mjs` (production secrets and webhook), `probe.ts`, `git-bot.mjs` (maintainers' push helper).                  |
| [`migrations/`](../migrations/)                        | D1 schema, applied in order.                                                                                              |

## Data model

The schema has three parts. **People and their watches:**

```mermaid
erDiagram
    users ||--o{ watches : has
    users ||--o| wizard_state : draft
    users ||--o| chat_limits : limits
    watches ||--o{ notified : sent

    users {
        INTEGER chat_id PK
        INTEGER created_at
        INTEGER is_admin
        INTEGER consented_at
    }
    watches {
        INTEGER id PK
        INTEGER chat_id FK
        TEXT criteria_json
        TEXT query_key
        TEXT until_date
        TEXT start_date
        TEXT status
        INTEGER created_at
        INTEGER last_checked_at
        TEXT last_status
        TEXT last_error
        TEXT frontier_at
        TEXT notify_mode
        INTEGER any_since
        INTEGER expired_at
        INTEGER expiry_notice_sent
    }
    notified {
        INTEGER watch_id PK, FK
        TEXT appointment_id PK
        INTEGER notified_at
    }
    wizard_state {
        INTEGER chat_id PK
        TEXT step
        TEXT data_json
        INTEGER message_id
        INTEGER updated_at
    }
    chat_limits {
        INTEGER chat_id PK
        INTEGER window_start
        INTEGER count
        INTEGER warned_at
        TEXT last_cb_key
        INTEGER last_cb_at
    }
```

**Shared search state**, linked to watches by `query_key` only (no foreign key):

```mermaid
erDiagram
    search_runs ||--o{ watches : query_key
    search_runs ||--o{ search_entries : query_key
    search_entries ||--o{ search_dates : entry_key

    search_runs {
        TEXT query_key PK
        INTEGER last_run_at
        TEXT last_status
        TEXT last_error
        INTEGER earliest_time
        INTEGER consecutive_failures
        INTEGER alert_sent
        INTEGER backoff_until
        INTEGER window_left
        INTEGER window_right
    }
    search_entries {
        TEXT query_key PK
        TEXT entry_key PK
        TEXT entry_json
        INTEGER earliest_time
        INTEGER slot_count
        TEXT dates_json
        INTEGER dates_at
        INTEGER window_left
        INTEGER window_right
        INTEGER uncached
    }
    search_dates {
        TEXT query_key PK
        TEXT entry_key PK
        INTEGER day PK
        TEXT slots_json
        INTEGER slot_count
        INTEGER fetched_at
    }
    watches {
        INTEGER id PK
        TEXT query_key
    }
```

**Standalone tables** with no relations: `removed_users`, `runs`, `daily_stats`, `settings`, `ref_cache` and `institutions`
(see the table below). `users`, `watches` and `notified` have real foreign keys; the code also deletes child
rows explicitly.

| Table            | What it holds                                                                                                                                                                                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `users`          | One row per Telegram private chat that has written to the bot.                                                                                                                                                                 |
| `watches`        | What a person looks for (`criteria_json`: municipality, optional institution, profession or doctor id, services, children flag, display labels), start and until dates, status, last check result, `frontier_at`, `notify_mode` and `any_since`. |
| `notified`       | Slot ids already sent for a watch, so nothing is sent twice.                                                                                                                                                                   |
| `search_runs`    | One row per distinct summary query (`query_key`), shared by every watch that asks the same question: last run, failures, backoff, alert state, the window of the last summary.                                              |
| `search_entries` | Per summary entry of a query (institution × service × visit method × payment × referral × doctor): latest summary entry, earliest time, slot count, the calendar's days (with "published since" marks), and how many slots sit on days not cached. |
| `search_dates`   | Per entry and day: the slots as last fetched (id, time, doctor, codes, and when each was first seen as new) and the fetch time.                                                                                               |
| `wizard_state`   | One in-progress "new watch" wizard per chat; ignored after 1 hour.                                                                                                                                                             |
| `chat_limits`    | Per-chat update counter (60 s window) and the last button press, for double-tap detection.                                                                                                                                    |
| `removed_users`  | Only the time and reason a chat was removed because Telegram reported it gone; no chat id. Kept 30 days, for `/stats`.                                                                                                       |
| `runs`           | One row per check run (counts, requests, duration, oldest check age); the latest 200 are kept.                                                                                                                                 |
| `daily_stats`    | One row per Europe/Vilnius day (`day`, YYYY-MM-DD): totals of new users, watches created and notifications sent, for `/stats`. Counts only, no chat id; kept.                                                                 |
| `settings`       | Small flags: `checks_paused`, `check_lock`, outage and stale-alert state, dev simulation flags.                                                                                                                               |
| `ref_cache`      | Municipalities, professions and per-institution doctor lists as fetched JSON; refreshed after 24 h.                                                                                                                           |
| `institutions`   | Compact copy of the public institutions list (id, name, address, municipality).                                                                                                                                               |

### Slot availability history

`slot_history` (migration 0013) gets one row each time a slot is seen free. Rows come from the day rows the check run
already fetches, with no extra requests and no user, chat or watch ids. A slot that is booked and later free again
gets a new row; a partial unique index keeps at most one open row (`gone_at IS NULL`) per slot.
`slot_history_daily` rolls every missed day up to yesterday (Europe/Vilnius) into totals, at most 30 days per run.
Known limits:

- Watches in `earlier` mode forget entries past their frontier, which is not "gone", so groups watched only that
  way show few disappearances.
- Visit method and payment are not in the key: one slot time listed under several entries is one row.
- Slots already cached before the history was deployed get no row.
- `earliest_slot_day` is the earliest slot date among slots first seen or gone that day.
- Coverage follows what people watch, a day's first fetch is a baseline (not "appeared"), and `gone_at` is when
  the change was noticed. It can mean booked or withdrawn.

### Query keys

`query_key` is a SHA-256 hash (first 16 bytes, hex) of the canonical summary query: municipality, payment type,
referral type and, when set, institution, profession and doctor. Labels and service filters are *not* part of
it, so two people looking for a cardiologist in the same city share one search per run, and their own service
filters and dates (start and until) are applied afterwards.

## The check run, step by step

`runChecks` in [`src/check/run.ts`](../src/check/run.ts):

1. **Pause and lock.** If `/pause` set `checks_paused`, the run is recorded as skipped. Otherwise it takes a
   lock row in `settings` (stale after 10 minutes), so two runs never overlap.
2. **Expire and clean up.** Watches whose until date is before today (Vilnius) become `expired`. Watches
   expired more than 30 days ago are deleted with their `notified` rows, as are `removed_users` rows older than
   30 days and idle `chat_limits` rows older than a day.
3. **Expiry notices.** Up to 10 "watch ended" messages per run, oldest first, each with "🔁 Stebėti dar
   mėnesį" (same criteria, until one month from today) and "➕ Naujas stebėjimas". Unsent ones retry next run.
4. **Group and order.** Active watches are grouped by `query_key` and ordered by their group's last run, oldest
   (or never run) first.
5. **For each group**, in that order:
   - skip it if it is not due yet (last run less than 15 minutes ago, with 2 minutes of slack for cron jitter);
     a group with a brand-new watch is due at once;
   - defer it if it is backing off, if Telegram asked the run to stop sending, or if fewer than 4 requests
     remain besides the 2 kept for admin alerts;
   - **search** the group's whole window (see [Full-window coverage](#full-window-coverage)): usually one
     summary call, more only where something changed;
   - **digest**: for each watch, the matching slots in its window that were never sent are sorted by time and the
     first 5 sent as one message. Which slots match depends on `notify_mode`:
     - `earlier` (default): before the first digest any slot in the window; afterwards only slots earlier than
       `frontier_at`;
     - `any`: set by the **Netinka – ieškoti toliau** button (`m:<watch id>`) under every digest, which also
       stores `any_since`. From then on only slots that newly appeared after that moment, anywhere in the window;
       slots that already existed are never sent.

     The last button, **✅ Užsiregistravau** (`b:<watch id>`), pauses an active watch and adds 1 to
     `daily_stats.bookings_reported`; nothing else is stored.

     Only after Telegram confirms delivery are the slot ids written to `notified` and the frontier moved to the
     latest slot shown. No slot is ever sent twice to the same watch.
6. **Leftover budget.** What the due groups did not use (minus the alert reserve) refreshes cached days:
   groups with an `any` watch first, then oldest check first, at most 4 days per group, days never fetched first
   and then days fetched more than an hour ago, nearest first. A watch that got no digest in this run can get one
   from what this finds.
7. **Finish.** Cache rows of queries with no active watch are dropped, the outage and stale-check
   alerts are evaluated, the lock is released, and a `check_run` line is logged and stored in `runs`.
8. **Institutions refresh.** After the run, if it was not skipped, deferred nothing and used at most half the
   budget, the institutions table is refreshed — at most once per 24 hours.

## Full-window coverage

[`src/check/coverage.ts`](../src/check/coverage.ts) checks one query group, i.e. all watches sharing a
`query_key`.

**Window.** Each watch looks from its start date (or now) to the end of its until date (or 365 days ahead when it
has none). The group's window runs from the earliest start of its watches, never before now, to the latest end.
Every call below uses that window, so counts always refer to the same slots.

**Check.** One summary call over the window (`leftBound`, `rightBound`) returns, per entry (institution ×
service × visit method × payment × referral × doctor), the earliest time and the slot count. The cache predicts
both: the slots of the cached days still in the window plus the entry's `uncached` count. If both match, the
entry is done — this is the common case, and the whole check costs **1 request**. Otherwise:

1. One `appointments/dates/public` call for the whole window gives the days with slots. Days that were not in
   the previous calendar but lie inside the window it covered are *newly published*; days that are gone lose
   their cache rows.
2. Newly published days are fetched (`appointments/public`), and so is the day of a new, earlier earliest time.
3. If the count is still not explained, the changed day is located by **halving**: for each run of consecutive
   cached days, a summary filtered by service and range (`healthcareServiceId`, `leftBound`, `rightBound`) is
   compared with the cached counts; a range that differs is split in two (one call for the left half, the
   right half follows by subtraction) until single days remain, which are fetched. Per-day summary counts and
   `appointments/public` were checked against the live portal and agree.

A per-group cap of 16 e.sveikata requests per check bounds the work; an entry that could not be finished is
marked unknown and redone on the next check.

**What is cached.** Only what a watch can still be told about: for an `earlier` watch, slots before its
frontier; for an `any` watch, its whole window. Days outside that range are dropped and fetched again, as a new
baseline, if they ever matter. An entry nobody can use keeps only its totals.

**New or not (baseline rule).** Every cached slot carries `n`, the time it was first seen as new, or 0.

- The first time a day is fetched (filling the cache, refreshing, a new watch), its slots are **not** new
  (`n = 0`) — unless the day was newly published, or the slots are earlier than the entry's previous earliest
  time (they cannot have been there before).
- When a cached day is fetched again, slots that were not in its previous fetch are new.

An `earlier` watch is sent any matching slot earlier than its frontier, new or not. An `any` watch is sent only
slots with `n` at or after its `any_since`.

**First look.** A new or extended `earlier` watch needs freshly fetched slots for its first digest: the first 2
days of its window are fetched for up to 6 entries, earliest entry first, stopping once 5 slots are known that are
earlier than anything later entries have. Cached days the summary just confirmed are used without fetching.

**Requests per group per check** (e.sveikata only; each digest adds one Telegram call):

| Case                                                     | Requests                                         |
| -------------------------------------------------------- | ------------------------------------------------ |
| Nothing changed (typical)                                | 1                                                |
| A new day published, or a new earlier earliest time      | 3 (summary, calendar, the day)                   |
| A slot appears or is booked on one of *k* cached days    | about 3 + log₂ *k* (e.g. 5 for 4 days, 8 for 30) |
| Worst case                                               | 16 (the per-group cap)                           |

## Scheduling and capacity

| Constant                | Value      | Meaning                                                                    |
| ----------------------- | ---------- | -------------------------------------------------------------------------- |
| Cron                    | 5 min      | How often a check run starts.                                              |
| `CHECK_INTERVAL_MIN`    | 15 min     | A query group is due this long after its last check (the user promise).    |
| `SUBREQUEST_BUDGET`     | 40         | Outgoing requests per run: e.sveikata, Telegram and admin alerts together. |
| `ALERT_RESERVE`         | 2          | Requests the group checks leave for the end-of-run admin alerts.           |
| `MAX_PARALLEL_REQUESTS` | 4          | Requests in flight at once.                                                |
| `GROUP_START_COST`      | 4          | Requests that must remain (besides the reserve) before a group is started. |
| `MAX_GROUP_REQUESTS`    | 16         | e.sveikata requests one group check may make.                              |
| `OPEN_END_DAYS`         | 365        | How far ahead a watch without an until date looks.                         |
| `MAX_CALENDAR_GROUPS`   | 6          | Entries a new watch's first look may open.                                 |
| `DAYS_WITH_SLOTS`       | 2          | Days per entry a first look fetches.                                       |
| `ROTATION_PER_GROUP`    | 4          | Days per group the leftover budget refreshes per run.                      |
| `ROTATION_MIN_AGE_MS`   | 1 h        | A cached day is refreshed from the leftover budget once it is this old.    |
| `MAX_SLOTS_PER_DIGEST`  | 5          | Slots per message; one message per watch per run.                          |
| `MAX_ACTIVE_WATCHES`    | 3          | Active watches per person (admins are not limited).                        |

Because the budget is fixed, the cost of a run never grows with the number of users: more groups simply wait
longer for their turn, oldest first. [`test/capacity.test.ts`](../test/capacity.test.ts) simulates this
against a fake portal for 6 hours of runs (measured after a 2-hour warm-up): 60 % of the queries watch one
institution, 40 % a whole municipality, every entry has real slots over the next 60 days, each summary fetch
changes one entry with 30 % probability (a booking, a new slot on an existing day, or a new day), and half of the
watches switch to `any` after their first digest. Run it with `npm run capacity`. Current results:

| Distinct query groups | Runs to check every group once | Worst check age | Avg requests / run | Max requests / run | e.sveikata requests / check |
| --------------------: | -----------------------------: | --------------: | -----------------: | -----------------: | --------------------------: |
|                    22 |                              5 |          15 min |                 37 |                 37 |                         2.0 |
|                    50 |                             10 |          20 min |                 37 |                 37 |                         1.7 |
|                    57 |                             12 |          20 min |                 37 |                 37 |                         1.6 |
|                   200 |                             40 |         195 min |               37.2 |                 38 |                         2.3 |
|                   500 |                           > 72 |         355 min |               37.5 |                 38 |                         6.6 |

Runs use nearly the whole budget because the leftover goes to refreshing cached days; the regular checks always
go first. So about **22 distinct query groups** stay within the 15-minute promise, and about 57 within 20 minutes. Since
watches with the same question share a group, the number of people served is higher than the number of
groups. `/queue` shows the current order, and the admin is alerted when the oldest check is more than
30 minutes old.

## Failure handling and alerts

**e.sveikata requests** have a 15 s timeout and a 20-page pagination cap, and responses are checked for the
expected shape. Failures are classified as `network`, `timeout`, `http_status` or `bad_shape`.

- A failed search is recorded on its `search_runs` row and on each watch; the watch card then says the last
  check failed and will be retried.
- HTTP **429 or 503** puts the search in a **30-minute backoff**.
- After **4 consecutive failures** of one search, the admin gets one alert; a recovery message follows its next
  success.
- When **every** attempted search fails for **3 runs in a row**, the admin gets one "e.sveikata is not
  answering" alert, and one recovery message when a search succeeds again. The state is kept in `settings`, so
  restarts never repeat a message.
- When the oldest active group's last check is more than **30 minutes** old, the admin gets one "checks are
  falling behind" alert, and one when they catch up. The group checks leave 2 requests of the 40 unused, so these
  alerts can always be sent and a run never exceeds 40 requests in total.
- A run that runs out of budget mid-group leaves that group untouched, so it goes first next time.

**Telegram** calls have a 12 s timeout.

- A chat that is gone (HTTP 403, or 400 "chat not found") is never retried: the user and all their data are
  deleted on the spot, and only the time and reason are kept in `removed_users`.
- On HTTP 429 the bot waits `retry_after` once if it is at most 10 seconds; longer waits stop all further sends
  in that run, and the affected groups are deferred to the next run.
- A digest is recorded only after Telegram confirmed it, so a failed send is retried on the next check.

**Interactive use** is limited to 30 updates per chat per minute (with one polite warning) and ignores the
same button pressed twice within 2 seconds. Every button press is answered, even when handling fails.

## Security

- **Webhook secret.** Telegram sends `X-Telegram-Bot-Api-Secret-Token` with every update; the Worker compares
  it with `TELEGRAM_WEBHOOK_SECRET` in constant time and answers 401 otherwise, or when the secret is not set.
  `npm run setup:prod` generates a fresh 48-character secret each time it runs.
- **Only what is needed.** The webhook accepts only `message` and `callback_query` updates, and only from
  private chats. Every watch action checks that the watch belongs to the chat pressing the button.
- **Dev routes gated.** `/dev/*` and `/probe` respond only when `DEV_MODE` is `"1"`, which is set only in
  `.dev.vars`; production has no vars, so they are 404. The outage simulation is also ignored without
  `DEV_MODE`.
- **No `workers.dev`.** `workers_dev` and `preview_urls` are off; the Worker is reachable only on its custom
  domain.
- **Secrets stay secret.** Secrets are Worker secrets, never in `wrangler.jsonc` or the repository.
  `setup-prod.mjs` pipes them to Wrangler via stdin and prints only ok/error per step; Telegram errors never
  contain the bot token.
