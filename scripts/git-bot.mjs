#!/usr/bin/env node
// Runs git authenticated as the Novio Bot GitHub App installation.
// The installation token lives only in memory and in the child process args.
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const APP_ID = '5852220';
const REPO = 'novio-studio/vizito-signalas';
const KEY_PATH = process.env.NOVIO_BOT_KEY || join(homedir(), '.config', 'novio-bot', 'novio-bot.pem');

const b64url = (buf) => Buffer.from(buf).toString('base64url');

function makeJwt() {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: APP_ID }));
  const data = `${header}.${payload}`;
  const signature = createSign('RSA-SHA256').update(data).sign(readFileSync(KEY_PATH, 'utf8'));
  return `${data}.${b64url(signature)}`;
}

const appHeaders = (jwt) => ({
  Authorization: `Bearer ${jwt}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'novio-bot-git-helper',
});

// Looks up the app's installation on the repo; falls back to GITHUB_APP_INSTALLATION_ID if that fails.
async function getInstallationId(jwt) {
  const fallback = process.env.GITHUB_APP_INSTALLATION_ID;
  try {
    const res = await fetch(`https://api.github.com/repos/${REPO}/installation`, { headers: appHeaders(jwt) });
    if (!res.ok) throw new Error(`installation lookup for ${REPO} failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
    const { id } = await res.json();
    if (!id) throw new Error('installation lookup response did not contain an id');
    return String(id);
  } catch (err) {
    if (fallback) return fallback;
    throw err;
  }
}

async function getInstallationToken() {
  const jwt = makeJwt();
  const installationId = await getInstallationId(jwt);
  const res = await fetch(`https://api.github.com/app/installations/${installationId}/access_tokens`, {
    method: 'POST',
    headers: appHeaders(jwt),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`GitHub token request failed: ${res.status} ${body.slice(0, 300)}`);
  }
  const { token } = await res.json();
  if (!token) throw new Error('GitHub token response did not contain a token');
  return token;
}

const args = process.argv.slice(2);
if (args.length === 0) {
  console.error('usage: node scripts/git-bot.mjs <git args...>');
  process.exit(2);
}

try {
  const token = await getInstallationToken();
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  const result = spawnSync(
    'git',
    ['-c', 'credential.helper=', '-c', `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`, ...args],
    { stdio: 'inherit', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
  );
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
} catch (err) {
  console.error(`git-bot: ${err.message}`);
  process.exit(1);
}
