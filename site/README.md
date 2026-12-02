# Vizito signalas website

The public website for the Vizito signalas Telegram bot, served at <https://vizitosignalas.lt>. It is a static
[Astro](https://astro.build) site styled with Tailwind CSS v4 and deployed to Cloudflare Workers static assets.

It is a separate npm package from the bot: it has its own `package.json` and lockfile and shares no code with
`../src`.

## Development

```sh
cd site
npm ci
npm run dev      # dev server on http://localhost:4321
npm run build    # static build into dist/
npm run preview  # serves dist/ locally
```

- Pages are in `src/pages/`, the shared layout in `src/layouts/Base.astro`, sections in `src/components/`.
- Design tokens (colors, font, base size) are in the `@theme` block of `src/styles/global.css`.
- Static files in `public/` are copied to the site root as they are. `logo.svg`, `favicon.ico`,
  `apple-touch-icon.png` and `og.png` are the brand assets.
- The Manrope variable font is self-hosted from `@fontsource-variable/manrope` (latin and latin-ext subsets
  only, set up in `src/layouts/Base.astro`). The page makes no requests to other domains; keep it that way,
  the Content-Security-Policy blocks them.

## Search engines

The site is indexed by search engines: `public/robots.txt` allows all crawlers and points to
`public/sitemap.xml`.

`public/_headers` also sets the security headers (Content-Security-Policy, Referrer-Policy,
X-Content-Type-Options, Permissions-Policy) that Cloudflare adds to every response.

## Deploy

```sh
npm run deploy   # astro build && wrangler deploy
```

`wrangler.jsonc` defines an assets-only Worker named `vizito-signalas-site` with no script: Cloudflare serves
`dist/` directly, and unknown paths get `404.html` with status 404 (`not_found_handling: "404-page"`). The
`workers.dev` and preview URLs are disabled, so the site is reachable only through the custom domain.

The custom domain `vizitosignalas.lt` is set in `routes` in `wrangler.jsonc`. `www.vizitosignalas.lt` is
redirected to the apex by a Cloudflare redirect rule, managed in the dashboard, not in this repo. Deploy with
`npm run deploy` only after the zone is active in Cloudflare.

Deploys are manual and need a Cloudflare login (`npx wrangler login`). CI only checks that the site builds; it
never deploys.
