#!/usr/bin/env node
// Runs git, or merges a pull request (`merge <number>`), as the Novio Bot GitHub App installation.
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

// Checks that must pass before `merge` squash-merges a pull request.
const REQUIRED_CHECKS = ['Typecheck and tests', 'Conventional Commits title'];
const CHECK_TIMEOUT_MS = 5 * 60 * 1000;
const CHECK_POLL_MS = 15 * 1000;
const FAILED = new Set(['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure', 'stale']);

async function api(token, method, path, body) {
  const res = await fetch(`https://api.github.com/repos/${REPO}${path}`, {
    method,
    headers: { ...appHeaders(token), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, ok: res.ok, data: text ? JSON.parse(text) : null };
}

async function apiOk(token, method, path, body) {
  const res = await api(token, method, path, body);
  if (!res.ok) throw new Error(`${method} ${path} failed: ${res.status} ${res.data?.message ?? ''}`.trim());
  return res.data;
}

// Latest run of each required check on the commit: 'pending', 'success' or the failing conclusion.
async function checkStates(token, sha) {
  const { check_runs: runs } = await apiOk(token, 'GET', `/commits/${sha}/check-runs?per_page=100`);
  return Object.fromEntries(
    REQUIRED_CHECKS.map((name) => {
      const latest = runs.filter((r) => r.name === name).sort((a, b) => b.id - a.id)[0];
      if (!latest || latest.status !== 'completed') return [name, 'pending'];
      return [name, latest.conclusion];
    }),
  );
}

async function merge(number) {
  if (!/^\d+$/.test(number ?? '')) throw new Error('usage: npm run merge -- <pull request number>');
  const token = await getInstallationToken();
  const pr = await apiOk(token, 'GET', `/pulls/${number}`);
  if (pr.merged) throw new Error(`#${number} is already merged`);
  if (pr.state !== 'open') throw new Error(`#${number} is ${pr.state}`);
  const sha = pr.head.sha;
  console.log(`#${number}: ${pr.title}`);

  const deadline = Date.now() + CHECK_TIMEOUT_MS;
  for (;;) {
    const states = await checkStates(token, sha);
    const failed = Object.entries(states).filter(([, s]) => FAILED.has(s));
    if (failed.length) throw new Error(`checks failed: ${failed.map(([n, s]) => `${n} (${s})`).join(', ')}`);
    const waiting = Object.entries(states).filter(([, s]) => s !== 'success');
    if (!waiting.length) break;
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${waiting.map(([n, s]) => `${n} (${s})`).join(', ')}`);
    console.log(`waiting for: ${waiting.map(([n]) => n).join(', ')}`);
    await new Promise((r) => setTimeout(r, CHECK_POLL_MS));
  }
  console.log('checks passed');

  const merged = await apiOk(token, 'PUT', `/pulls/${number}/merge`, {
    merge_method: 'squash',
    sha,
    commit_title: `${pr.title} (#${number})`,
    commit_message: '',
  });
  console.log(`merged as ${merged.sha.slice(0, 7)}`);

  if (pr.head.repo?.full_name === REPO) {
    const ref = encodeURIComponent(pr.head.ref).replace(/%2F/g, '/');
    const del = await api(token, 'DELETE', `/git/refs/heads/${ref}`);
    if (del.ok) console.log(`deleted branch ${pr.head.ref}`);
    else if (del.status === 422 || del.status === 404) console.log(`branch ${pr.head.ref} already deleted`);
    else throw new Error(`deleting branch ${pr.head.ref} failed: ${del.status}`);
  }
}

const args = process.argv.slice(2);
if (args.length === 0) {
  console.error('usage: node scripts/git-bot.mjs <git args...> | merge <number>');
  process.exit(2);
}

if (args[0] === 'merge') {
  try {
    await merge(args[1]);
    process.exit(0);
  } catch (err) {
    console.error(`git-bot: ${err.message}`);
    process.exit(1);
  }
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
