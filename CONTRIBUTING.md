# Contributing to Vizito signalas

Thank you for helping. Vizito signalas is used by ordinary people — many of them older — who just want to see
a doctor sooner. Every change should make the bot more reliable, clearer or kinder to the service it reads
from.

By taking part you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Ways to help

- **Report a bug** or **suggest a feature** with the [issue templates](https://github.com/novio-studio/vizito-signalas/issues/new/choose).
- **Improve the Lithuanian copy** — clearer wording for real people is as valuable as code.
- **Improve the documentation.**
- **Fix something** — issues are a good place to start; for larger changes, please open an issue first so we
  can agree on the approach before you invest time.

Security problems go through private reporting, not issues: see [SECURITY.md](SECURITY.md).

## Setup

You need Node.js 22.5 or newer and a Telegram test bot of your own. The full local setup — `.dev.vars`,
the tunnel, `/dev/*` helpers and triggering checks — is in [docs/development.md](docs/development.md).

```sh
npm ci
npx wrangler d1 migrations apply vizito-signalas --local
npm run typecheck && npm test
```

## Branches and pull requests

1. Fork the repository and create a branch from `main`, named after the change: `fix/expiry-notice-date`,
   `feat/quiet-hours`, `docs/privacy-wording`.
2. Make focused commits (see below). Add or update tests for any change in behaviour.
3. Run `npm run typecheck && npm test` — **all tests must pass**. If you touched scheduling, the request
   budget or the search logic, also run `npm run capacity` and mention the result in the pull request.
4. Open a pull request against `main` and fill in the template. Keep it small enough to review; link the issue
   it addresses.
5. CI runs the typecheck and tests on your pull request, and a check makes sure its **title** follows
   Conventional Commits (see below).
6. A maintainer reviews it. Please be patient — this is a volunteer project.
7. Pull requests are **squash-merged**: the pull request title becomes the single commit message on `main`,
   and it feeds the changelog and the next version number. Choose it with care, e.g.
   `fix(check): keep the frontier when Telegram rejects a digest`. Maintainers merge with
   `npm run merge -- <number>` (as `novio-bot[bot]`, once the required checks are green), never through the
   GitHub UI — see [docs/development.md](docs/development.md#commits).

Never commit secrets, `.dev.vars`, `.env*` files or real personal data. Use fictional names and ids in tests and
examples.

## Commit messages

We use [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/):

```text
<type>(<optional scope>): <summary in the imperative, lower case>
```

Allowed types: `feat`, `fix`, `docs`, `chore`, `test`, `refactor`, `perf`, `ci`, `build`. Examples:

```text
feat(wizard): offer "per 6 mėnesius" as an until date
fix(check): keep the frontier when Telegram rejects a digest
docs: explain the capacity numbers
```

## Lithuanian UI copy

All text people see in the bot is Lithuanian and lives in [`src/bot/texts.ts`](src/bot/texts.ts) and the
wizard ([`src/bot/wizard.ts`](src/bot/wizard.ts)). When you write or change it:

- **Plain language for older people.** Short sentences, everyday words, one idea per sentence. Say what to do
  next ("spauskite …", "parašykite …").
- **Polite and warm.** Address the person with "jūs". No jargon, no abbreviations they would have to look up.
- **Never write "IPR"** — or any other internal system name — in text a user can see. Say "e.sveikata". Admin
  texts follow the same rule.
- **Be honest about what the bot does.** It notifies; the person registers themselves in e.sveikata. Do not
  promise an appointment.
- **Use correct Lithuanian** — diacritics, „lietuviškos kabutės“, en dashes (–) and plural forms (see
  `freeSlotsAccusative` for an example).
- **Emoji sparingly**, as signposts at the start of a line, the way the existing texts do.

If you are not a native speaker, propose the change anyway and say so in the pull request; a maintainer will
help with the wording.

## Documentation

Docs ship with the change. Any change in behaviour, commands, configuration or the data stored must update
[README.md](README.md), [README.lt.md](README.lt.md) and [docs/](docs/) as needed **in the same pull
request**. In particular, a change to what is stored, kept or logged must update
[docs/privacy.md](docs/privacy.md), and user-visible changes must be reflected in the plain-language
[README.lt.md](README.lt.md).

## Code style

- TypeScript in strict mode; keep the Worker free of runtime dependencies.
- Follow the existing style (2-space indentation, double quotes in `src/`); [`.editorconfig`](.editorconfig)
  covers the basics.
- Comments explain *why*, not *what*.
- Be gentle with e.sveikata: every new outgoing request must go through the run's request budget.

## License

By contributing you agree that your contributions are licensed under the [MIT License](LICENSE).
