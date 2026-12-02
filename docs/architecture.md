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
| [`src/check/run.ts`](../src/check/run.ts)              | The check run: grouping, scheduling, budget, searching, digests, failures, alerts.                                        |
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
| [`src/dev/`](../src/dev/)                              | `DEV_MODE` helpers: fictional seed watches, ageing a watch, simulated outage.                                             |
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
        TEXT status
        INTEGER created_at
        INTEGER last_checked_at
        TEXT last_status
        TEXT last_error
        TEXT frontier_at
        TEXT notify_mode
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
    search_runs ||--o{ summary_groups : query_key

    search_runs {
        TEXT query_key PK
        INTEGER last_run_at
        TEXT last_status
        TEXT last_error
        INTEGER earliest_time
        INTEGER consecutive_failures
        INTEGER alert_sent
        INTEGER backoff_until
    }
    summary_groups {
        TEXT query_key PK
        TEXT organization_id PK
        TEXT healthcare_service_id PK
        INTEGER earliest_time
        INTEGER period_times_count
        INTEGER details_at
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
| `watches`        | What a person looks for (`criteria_json`: municipality, optional institution, profession or doctor id, services, children flag, display labels), until date, status, last check result, `frontier_at` and `notify_mode`.                  |
| `notified`       | Slot ids already sent for a watch, so nothing is sent twice.                                                                                                                                                                   |
| `search_runs`    | One row per distinct summary query (`query_key`), shared by every watch that asks the same question: last run, failures, backoff, alert state.                                                                                |
| `summary_groups` | What the last run saw per institution × service of a query, and when its calendar and slots were last fetched — the basis for skipping unchanged groups.                                                                      |
| `wizard_state`   | One in-progress "new watch" wizard per chat; ignored after 1 hour.                                                                                                                                                             |
| `chat_limits`    | Per-chat update counter (60 s window) and the last button press, for double-tap detection.                                                                                                                                    |
| `removed_users`  | Only the time and reason a chat was removed because Telegram reported it gone; no chat id. Kept 30 days, for `/stats`.                                                                                                       |
| `runs`           | One row per check run (counts, requests, duration, oldest check age); the latest 200 are kept.                                                                                                                                 |
| `daily_stats`    | One row per Europe/Vilnius day (`day`, YYYY-MM-DD): totals of new users, watches created and notifications sent, for `/stats`. Counts only, no chat id; kept.                                                                 |
| `settings`       | Small flags: `checks_paused`, `check_lock`, outage and stale-alert state, dev simulation flags.                                                                                                                               |
| `ref_cache`      | Municipalities, professions and per-institution doctor lists as fetched JSON; refreshed after 24 h.                                                                                                                           |
| `institutions`   | Compact copy of the public institutions list (id, name, address, municipality).                                                                                                                                               |

### Query keys

`query_key` is a SHA-256 hash (first 16 bytes, hex) of the canonical summary query: municipality, payment type,
referral type and, when set, institution, profession and doctor. Labels and service filters are *not* part of
it, so two people looking for a cardiologist in the same city share one search per run, and their own service
and date filters are applied afterwards.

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
     remain in the budget;
   - **summary**: one paginated call to `searches/appointments/times`, then keep only the institution ×
     service groups some watch can use (institution, children's services, service filter, until date);
   - **calendar and slots**, earliest group first, for at most 6 groups: one `appointments/dates/public` call
     for a window of up to 31 days, then `appointments/public` for the first 2 days that have slots. A group
     is *skipped* when its earliest time and slot count are the same as last run, its details were fetched
     less than an hour ago, and every watch already saw that fetch. The loop also stops early when no later
     group can beat what is already found or every watch's frontier, and it always keeps one request per watch
     for its digest;
   - **digest**: for each watch, matching slots that were never sent and are earlier than its `frontier_at`
     are sorted by time and the first 5 sent as one message. Only after Telegram confirms delivery are the slot
     ids written to `notified` and the frontier moved to the latest slot shown. Every digest ends with a
     **Netinka – ieškoti toliau** button (`m:<watch id>`); pressing it sets the watch's `notify_mode` from
     `earlier` to `any`, after which the frontier no longer filters slots (nor stops the group loop early) and
     every never-sent slot within the until date is eligible. Requests and limits are the same in both modes.
6. **Finish.** Summary-group rows of queries with no active watch are dropped, the outage and stale-check
   alerts are evaluated, the lock is released, and a `check_run` line is logged and stored in `runs`.
7. **Institutions refresh.** After the run, if it was not skipped, deferred nothing and used at most half the
   budget, the institutions table is refreshed — at most once per 24 hours.

## Scheduling and capacity

| Constant                | Value      | Meaning                                                                    |
| ----------------------- | ---------- | -------------------------------------------------------------------------- |
| Cron                    | 5 min      | How often a check run starts.                                              |
| `CHECK_INTERVAL_MIN`    | 15 min     | A query group is due this long after its last check (the user promise).    |
| `SUBREQUEST_BUDGET`     | 40         | Outgoing requests per run, e.sveikata and Telegram together.               |
| `MAX_PARALLEL_REQUESTS` | 4          | Requests in flight at once.                                                |
| `GROUP_START_COST`      | 4          | Requests that must remain before a new group is started.                  |
| `MAX_CALENDAR_GROUPS`   | 6          | Institution × service groups whose calendars one search may open.          |
| `DAYS_WITH_SLOTS`       | 2          | Days of slots fetched per group.                                           |
| `MAX_SLOTS_PER_DIGEST`  | 5          | Slots per message; one message per watch per run.                          |
| `DETAILS_MAX_AGE_MS`    | 1 h        | How long an unchanged group may skip its calendar and slot calls.          |
| `MAX_ACTIVE_WATCHES`    | 3          | Active watches per person (admins are not limited).                        |

Because the budget is fixed, the cost of a run never grows with the number of users: more groups simply wait
longer for their turn, oldest first. [`test/capacity.test.ts`](../test/capacity.test.ts) simulates this
against a fake portal for 6 hours of runs (measured after a 2-hour warm-up): 60 % of the queries watch one
institution, 40 % a whole municipality, and each fetch changes one group with 30 % probability. Run it with
`npm run capacity`. Current results:

| Distinct query groups | Runs to check every group once | Worst check age | Avg requests / run | Max requests / run |
| --------------------: | -----------------------------: | --------------: | -----------------: | -----------------: |
|                    28 |                              5 |          15 min |               17.2 |                 33 |
|                    57 |                             11 |          20 min |               33.9 |                 40 |
|                   200 |                             37 |         185 min |               38.5 |                 40 |
|                   500 |                           > 72 |         355 min |               38.5 |                 40 |

So about **28 distinct query groups** stay within the 15-minute promise, and about 57 within 20 minutes. Since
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
  falling behind" alert, and one when they catch up. These alerts have two reserved requests of their own, so a
  run that used its whole budget can still send them.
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
