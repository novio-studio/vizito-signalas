#!/usr/bin/env node
// Production setup, run after `wrangler deploy`: stores the Worker secrets and configures the Telegram bot.
// Reads TELEGRAM_BOT_TOKEN and ADMIN_CHAT_ID from .env.production and generates a fresh TELEGRAM_WEBHOOK_SECRET.
// Secret values are only ever piped to wrangler via stdin; this script prints nothing but ok/error per step.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { BotApi } from '../src/bot/api.ts';
import { profileSteps, runStep, WEBHOOK_PATH, webhookSteps } from '../src/bot/webhook.ts';

const BASE_URL = 'https://vizitosignalas.novio.studio';

function readEnvFile(path) {
  const vars = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    vars[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return vars;
}

let failed = false;
const report = (name, ok, error) => {
  if (!ok) failed = true;
  console.log(ok ? `ok     ${name}` : `error  ${name}${error ? `: ${error}` : ''}`);
};

let env;
try {
  env = readEnvFile('.env.production');
} catch {
  report('read .env.production', false, 'file not readable');
  process.exit(1);
}
const token = env.TELEGRAM_BOT_TOKEN ?? '';
const adminChatId = env.ADMIN_CHAT_ID ?? '';
if (!/^\d+:[A-Za-z0-9_-]+$/.test(token)) report('TELEGRAM_BOT_TOKEN', false, 'missing or malformed');
if (!/^-?\d+$/.test(adminChatId) || !Number.isSafeInteger(Number(adminChatId))) report('ADMIN_CHAT_ID', false, 'missing or not an integer');
if (failed) process.exit(1);
report('read .env.production', true);

// 36 random bytes → 48 base64url characters (A-Z a-z 0-9 _ -).
const webhookSecret = randomBytes(36).toString('base64url');
const secretValues = [token, adminChatId, webhookSecret];
const redact = (text) => secretValues.reduce((t, v) => t.split(v).join('[redacted]'), text);

for (const [name, value] of [
  ['TELEGRAM_BOT_TOKEN', token],
  ['ADMIN_CHAT_ID', adminChatId],
  ['TELEGRAM_WEBHOOK_SECRET', webhookSecret],
]) {
  const result = spawnSync('npx', ['wrangler', 'secret', 'put', name], { input: value, stdio: ['pipe', 'ignore', 'pipe'], encoding: 'utf8' });
  const detail = result.error ? result.error.message : redact(String(result.stderr ?? '')).trim().split('\n').slice(-3).join(' | ');
  report(`wrangler secret put ${name}`, result.status === 0, detail);
  if (result.status !== 0) process.exit(1); // never point Telegram at a Worker whose secret is not set
}

const api = new BotApi((input, init) => fetch(input, init), token);
const webhookUrl = new URL(WEBHOOK_PATH, BASE_URL).href;
for (const step of [...webhookSteps(webhookUrl, webhookSecret, Number(adminChatId), true), ...profileSteps()]) {
  let result;
  try {
    result = await runStep(api, step);
  } catch (error) {
    result = { ok: false, error: redact(String(error?.message ?? error)) };
  }
  report(step.name, result.ok, result.ok ? undefined : redact(result.error));
}
process.exit(failed ? 1 : 0);
