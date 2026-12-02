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
| `/dev/demo?chat=ID`                    | Replaces chat `ID`'s demo watches with three built from live e.sveikata reference data (Vilnius dermatovenerologist, Kaunas ENT for a child, ophthalmologist at one Vilnius institution), then checks just those right away and sends real digests to the chat. Answers with the watch ids and whether each found slots. |
| `/dev/demo-clear?chat=ID`              | Deletes only chat `ID`'s demo watches and their `notified` rows.                                                    |
| `/dev/forget-slot?id=N`                | Removes one never-sent cached slot of watch `N`'s group (on a later cached day if there is one) and makes the group due, so the next run sees that slot "appear" on an existing day. Answers with the day, time and slot id. Use it to test "Netinka – ieškoti toliau". |
| `/probe`                               | Runs one fixed summary query against the public API and returns the groups found.                                  |

`npm run probe` runs the same probe from the command line.

### Taking screenshots

Take README screenshots in the **test bot** chat only, never with real users' searches.

1. `curl "http://localhost:8787/dev/demo?chat=<your chat id>"` — creates the demo watches; real notifications
   with live appointment times arrive in the chat.
2. For the "watch ended" screen: `curl "http://localhost:8787/dev/age?id=N"` with a demo watch id, then
   `curl "http://localhost:8787/__scheduled"`.
3. Afterwards: `curl "http://localhost:8787/dev/demo-clear?chat=<your chat id>"`.

Brand assets live in `docs/images/brand/`; `social-preview.png` is uploaded manually in the repository settings.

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

Simulates 50, 200 and 500 query groups for 6 hours of 5-minute runs against a fake portal with real slots
(bookings, new slots, new days), then searches for the largest number of groups whose worst check age stays
within 15 minutes, and prints the tables, including e.sveikata requests per check. See
[Scheduling and capacity](architecture.md#scheduling-and-capacity) for the current results. Run it after any
change to scheduling, the budget or the search logic.

## Database migrations

Add `migrations/NNNN_name.sql` and apply it locally with
`npx wrangler d1 migrations apply vizito-signalas --local`. Migrations must stay backward compatible with the
running Worker, because in production they are applied before the deploy (see [deploy.md](deploy.md)).

## Website

The project website lives in [`site/`](../site/), a separate Astro package with its own `package.json`. See
[site/README.md](../site/README.md) for development, build and deploy. CI also runs `npm ci` and `npm run build`
there (job "Website build").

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

Maintainers merge pull requests with `npm run merge -- <number>`, **never with the button in the GitHub UI**
(that would record a personal account as the merger). The command, authenticated as `novio-bot[bot]`:

1. waits up to about 5 minutes for the required checks "Typecheck and tests" and "Conventional Commits
   title" on the pull request's latest commit, and aborts if one of them failed or is still not green;
2. squash-merges that exact commit with the title `<pull request title> (#<number>)` and an empty body;
3. deletes the head branch if it is in this repository and was not deleted automatically.

It prints only status lines. The app needs Contents, Pull requests and Workflows (write) and Checks (read).

## Continuous integration

[`.github/workflows/ci.yml`](../.github/workflows/ci.yml) runs on every push to `main` and every pull request,
including pull requests from forks: on the current Node.js LTS it runs `npm ci`, `npm run typecheck` and
`npm test`. It uses no secrets and only read access to the repository. A newer push to the same pull request
cancels the run in progress. The capacity simulation does not run in CI; run it yourself when it applies.

CI never deploys. There are no Cloudflare credentials in GitHub; deploys are manual (see [deploy.md](deploy.md)).

[Dependabot](../.github/dependabot.yml) checks npm packages and GitHub Actions weekly. Minor and patch updates
arrive as one grouped pull request per ecosystem (`chore(deps): …` and `ci(deps): …`); major updates come
one by one.

## Pull request titles

Pull requests are squash-merged, and the pull request title becomes the commit message on `main`. The
[PR title check](../.github/workflows/pr-title.yml) therefore requires a Conventional Commits title with one of
these types: `feat`, `fix`, `docs`, `chore`, `test`, `refactor`, `perf`, `ci`, `build` — for example
`fix(wizard): keep the page when going back`. Edit the title to fix a failing check; no new commit is needed.

## Releases

Releases are automated with [release-please](https://github.com/googleapis/release-please)
([workflow](../.github/workflows/release-please.yml), [config](../release-please-config.json)):

1. Every push to `main` updates an open **release pull request**, authored by `novio-bot[bot]`, that bumps the
   version in `package.json` and adds the new entries to `CHANGELOG.md`.
2. The version follows the commit types since the last release. Before 1.0.0, `feat` and breaking changes
   bump the minor version (0.1.0 → 0.2.0) and `fix`/`perf` the patch version. The changelog lists Features,
   Bug Fixes, Performance and Documentation; `chore`, `test`, `ci`, `build` and `refactor` are left out.
3. Merging the release pull request creates the tag (`v0.2.0`, without a component name) and a GitHub Release
   with the same notes.
4. Releasing does not deploy. Deploy the tagged version manually afterwards as described in
   [deploy.md](deploy.md).

The first release is 0.1.0 (`initial-version` in the config); 1.0.0 is the public launch
release. The current version is recorded in [`.release-please-manifest.json`](../.release-please-manifest.json); do not
edit it or the `package.json` version by hand.
