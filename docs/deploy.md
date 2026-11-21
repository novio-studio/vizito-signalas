# Deploy

Production runs on Cloudflare Workers at `https://vizitosignalas.novio.studio` (custom domain; no
`*.workers.dev` subdomain, no preview URLs). Production uses its own bot, configured in `.env.production`
(`TELEGRAM_BOT_TOKEN`, `ADMIN_CHAT_ID`; never committed). The dev bot in `.dev.vars` is a separate test bot,
and `npm run dev` runs with a local D1 only, so dev and production never share state.

## First deploy

```sh
npx wrangler d1 migrations apply vizito-signalas --remote   # 1. create the schema
npx wrangler deploy                                        # 2. Worker, custom domain, cron
npm run setup:prod                                         # 3. secrets + Telegram webhook, commands, profile
```

4. Test: `/start` to the production bot, `/health` from the admin chat, and check that
   `https://vizitosignalas.novio.studio/dev/seed` returns 404.

`setup:prod` prints only ok/error per step and exits non-zero on any error. It is safe to re-run.

## Updating

```sh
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
are rejected with 401 for a few seconds and are retried by Telegram. To rotate the bot token, revoke it in
@BotFather, put the new one in `.env.production` and run `npm run setup:prod`.
