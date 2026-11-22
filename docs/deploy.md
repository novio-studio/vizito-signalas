# Deploy

Production runs on Cloudflare Workers at `https://vizitosignalas.novio.studio` — a custom domain, with no
`*.workers.dev` subdomain and no preview URLs. Production uses its own bot, configured in `.env.production`
(`TELEGRAM_BOT_TOKEN`, `ADMIN_CHAT_ID`; never committed). The dev bot in `.dev.vars` is a separate test bot,
and `npm run dev` runs with a local D1 only, so development and production never share state
(see [development.md](development.md)).

## Running your own instance

The repository is configured for the official instance. To deploy your own, first change:

| Where                     | What                                                                                                   |
| ------------------------- | ------------------------------------------------------------------------------------------------------ |
| `wrangler.jsonc`          | `d1_databases[0].database_id` — from `npx wrangler d1 create vizito-signalas`.                         |
| `wrangler.jsonc`          | `routes[0].pattern` — a hostname on a zone in your Cloudflare account.                                 |
| `scripts/setup-prod.mjs`  | `BASE_URL` — the same hostname, used for the webhook URL.                                              |
| `src/ipr/client.ts`       | `USER_AGENT` — so requests to e.sveikata identify your instance, not this one.                         |

Then create `.env.production` with `TELEGRAM_BOT_TOKEN` (from @BotFather) and `ADMIN_CHAT_ID` (your Telegram
chat id), and log Wrangler in with `npx wrangler login`.

## First deploy

```sh
npx wrangler d1 migrations apply vizito-signalas --remote   # 1. create the schema
npx wrangler deploy                                        # 2. Worker, custom domain, cron
npm run setup:prod                                         # 3. secrets + Telegram webhook, commands, profile
```

4. Test: send `/start` to the production bot, `/health` from the admin chat, and check that
   `https://<your-domain>/dev/seed` returns 404.

`setup:prod` stores `TELEGRAM_BOT_TOKEN`, `ADMIN_CHAT_ID` and a freshly generated `TELEGRAM_WEBHOOK_SECRET` as
Worker secrets, then registers the webhook, the user and admin command menus and the bot's description. It
prints only ok/error per step, exits non-zero on any error, and is safe to re-run.

## Updating

Deploys are manual; GitHub has no Cloudflare credentials. After merging a release pull request (see
[Releases](development.md#releases)), deploy the new tag:

```sh
git checkout v<version> && npm ci
npm run typecheck && npm test
npx wrangler d1 migrations apply vizito-signalas --remote   # only if migrations/ changed — before deploying
npx wrangler deploy
```

## Migrations

New migrations go in `migrations/NNNN_name.sql`. Test locally with
`npx wrangler d1 migrations apply vizito-signalas --local`, then apply remotely with the `--remote` command
above. List what is pending with `npx wrangler d1 migrations list vizito-signalas --remote`.
Keep migrations backward compatible with the running Worker, since they are applied before the deploy.

## Rotating the webhook secret

Run `npm run setup:prod` again. It generates a new `TELEGRAM_WEBHOOK_SECRET`, stores it as a Worker secret
and re-registers the webhook with it (pending updates are dropped). Between the two steps Telegram calls
are rejected with 401 for a few seconds and are retried by Telegram.

## Rotating the bot token

Revoke the token in @BotFather, put the new one in `.env.production` and run `npm run setup:prod`.

## Pausing checks

`/pause` in the admin chat stops all scheduled checks (runs are recorded as skipped) without a deploy;
`/resume` turns them back on. The bot keeps answering users in the meantime.
