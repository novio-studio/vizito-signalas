# Security Policy

## Reporting a vulnerability

Please **do not** open a public issue for security problems.

Report them privately through GitHub's private vulnerability reporting:
**[Report a vulnerability](https://github.com/novio-studio/vizito-signalas/security/advisories/new)**
(repository → *Security* → *Report a vulnerability*). Only the maintainers can see the report.

Please include what you found, how to reproduce it, and what impact you expect. We will acknowledge the report,
keep you updated while we investigate, and credit you in the advisory if you wish.

## Scope

In scope:

- The code in this repository: the Worker, the bot logic, the database schema and the setup scripts.
- The official instance, [@VizitoSignalasBot](https://t.me/VizitoSignalasBot) and its Worker — for example
  webhook authentication, access to another person's watches, exposure of stored data, or the `/dev/*` routes
  being reachable in production.

Out of scope:

- e.sveikata, Telegram and Cloudflare themselves. Please report issues in those services to their owners.
- Denial-of-service or load testing against the official instance or against e.sveikata.
- Social engineering and reports that require a compromised device or Telegram account.

When testing, use your own test bot and a local instance (see [docs/development.md](docs/development.md)), and
never access data that belongs to other people.

## Supported versions

Only the latest version on the `main` branch, which is what the official instance runs, receives security
fixes.
