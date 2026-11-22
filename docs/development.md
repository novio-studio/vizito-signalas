# Development

Everything runs locally: `wrangler dev --local` uses a local D1 database, and a separate Telegram test bot
talks to your machine through a tunnel. Development and production never share a bot or data.

## Prerequisites

- Node.js 22.5 or newer, with npm (the tests use the built-in `node:sqlite`)
- A Telegram account, and a **test bot** created with [@BotFather](https://t.me/BotFather) (`/newbot`). Do not
  use the production bot for development.
- Your own Telegram chat id, for `ADMIN_CHAT_ID` (for example from a bot such as @userinfobot).

Local development runs entirely on your machine with a local D1 database.

## Setup

```sh
git clone https://github.com/novio-studio/vizito-signalas.git
cd vizito-signalas
npm ci
npx wrangler d1 migrations apply vizito-signalas --local
```

Create `.dev.vars` in the project root (it is git-ignored) with these variables:

| Name                      | Value                                                                                 |
| ------------------------- | ------------------------------------------------------------------------------------- |
| `TELEGRAM_BOT_TOKEN`      | The test bot's token.                                                                 |
| `ADMIN_CHAT_ID`           | Your chat id; this chat gets admin commands and alerts.                               |
| `TELEGRAM_WEBHOOK_SECRET` | Any random string of 1–256 characters from `A–Z a–z 0–9 _ -`.                         |
| `DEV_MODE`                | `1` — enables the `/dev/*` routes and the outage simulation.                          |

## Running the bot

```sh
npm run dev -- --test-scheduled
```

`npm run dev` is `wrangler dev --local`; `--test-scheduled` adds the `/__scheduled` route, which runs the cron
handler on demand. The Worker listens on `http://localhost:8787`.

Telegram needs a public HTTPS URL for the webhook:

1. In the `wrangler dev` terminal press **`[t]`** to start a Cloudflare Quick Tunnel and note its
   `https://….trycloudflare.com` URL. (Alternatively start Wrangler with `--tunnel`.)
2. Register the webhook, command menus and bot profile for the test bot:

   ```sh
   curl "http://localhost:8787/dev/setup-webhook?url=https://<your-tunnel-host>"
   ```

3. Write `/start` to your test bot.

A new tunnel URL means repeating step 2.

## Running checks

Checks run only from the cron handler. Locally, trigger a run with:

```sh
curl "http://localhost:8787/__scheduled"
```

The run's `check_run` line appears in the Wrangler output, and `/health` in the admin chat shows its summary.
Remember that a query group is checked at most every 15 minutes; a new watch is checked on the next run.

## `/dev/*` endpoints

Available only when `DEV_MODE=1`; all are `GET` and answer JSON. In production they are 404.

| Route                                  | What it does                                                                                                        |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `/dev/setup-webhook?url=https://…`     | Points the bot's webhook at `<url>/telegram/webhook` with the secret, sets the command menus and the bot profile.   |
| `/dev/seed`                            | Creates fictional watches for `ADMIN_CHAT_ID` (a made-up doctor that never matches, and Vilnius cardiologist searches). |
| `/dev/unseed?id=N`                     | Deletes watch `N` and its `notified` rows.                                                                          |
| `/dev/age?id=N`                        | Sets watch `N`'s until date to yesterday, so the next run expires it and sends the expiry notice.                  |
| `/dev/simulate-ipr-failure?on=1`       | Every e.sveikata request fails as HTTP 503 (no real request is made) and every group is checked each run, so alerts can be tested quickly. `on=0` turns it off; the next run then checks every group once. |
| `/probe`                               | Runs one fixed summary query against the public API and returns the groups found.                                  |

`npm run probe` runs the same probe from the command line.

## Tests

```sh
npm run typecheck   # tsc
npm test            # vitest
```

Tests run against an in-memory SQLite stand-in for D1 ([`test/d1.ts`](../test/d1.ts)) with the real migrations
and a fake `fetch`, so they never contact e.sveikata or Telegram. All tests must pass before a commit.

### Capacity simulation

```sh
npm run capacity
```

Simulates 50, 200 and 500 query groups for 6 hours of 5-minute runs against a fake portal, then searches for
the largest number of groups whose worst check age stays within 15 minutes, and prints the tables. See
[Scheduling and capacity](architecture.md#scheduling-and-capacity) for the current results. Run it after any
change to scheduling, the budget or the search logic.

## Database migrations

Add `migrations/NNNN_name.sql` and apply it locally with
`npx wrangler d1 migrations apply vizito-signalas --local`. Migrations must stay backward compatible with the
running Worker, because in production they are applied before the deploy (see [deploy.md](deploy.md)).

## Code and copy conventions

- TypeScript, strict; no runtime dependencies.
- User-facing texts live in [`src/bot/texts.ts`](../src/bot/texts.ts) and the wizard, in plain Lithuanian. See
  [CONTRIBUTING.md](../CONTRIBUTING.md#lithuanian-ui-copy) for the copy rules.
- Never print or log secrets.

## Commits

Commits follow [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/): `feat:`, `fix:`,
`docs:`, `test:`, `refactor:`, `chore:`, with an optional scope, for example `fix(wizard): keep the page when
going back`. Keep each commit focused on one change.

Maintainers push with `npm run push`, which authenticates git through the project's GitHub App
([`scripts/git-bot.mjs`](../scripts/git-bot.mjs)). Contributors use their own fork and a pull request as usual —
see [CONTRIBUTING.md](../CONTRIBUTING.md).
