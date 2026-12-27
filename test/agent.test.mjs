// Notarization (which credentials it uses, that it only accepts an "Accepted" verdict, that secrets stay out of errors), and
// what an update must know first: the socket in use, and whether anyone is using it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { notaryAuth, notarize, plistSocket, launchPlist, isIdle, cpuTime, IDLE, lock, fetchManifest, fetchArchive } = await import(path.join(ROOT, 'src/agent.mjs'));

test('notaryAuth: an API key wins over an Apple ID, and nothing is a null', () => {
  const key = { APPLE_API_KEY_PATH: '/k.p8', APPLE_API_KEY_ID: 'KID', APPLE_API_ISSUER: 'ISS' };
  const id = { APPLE_ID: 'a@example.com', APPLE_APP_SPECIFIC_PASSWORD: 'pw', APPLE_TEAM_ID: 'TEAM' };
  assert.deepEqual(notaryAuth({ ...key, ...id }), ['--key', '/k.p8', '--key-id', 'KID', '--issuer', 'ISS']);
  assert.deepEqual(notaryAuth(id), ['--apple-id', 'a@example.com', '--team-id', 'TEAM', '--password', 'pw']);
  assert.equal(notaryAuth({ APPLE_ID: 'a@example.com' }), null);
});

test('notarize: zips, submits with the credentials, staples only an Accepted verdict', () => {
  const calls = [];
  const run = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (args[0] === 'notarytool') return { status: 0, stdout: JSON.stringify({ id: 'sub-1', ...(args[1] === 'info' ? { status: 'Accepted' } : {}) }) };
    return { status: 0, stdout: '', stderr: '' };
  };
  const env = { APPLE_API_KEY_PATH: '/k.p8', APPLE_API_KEY_ID: 'KID', APPLE_API_ISSUER: 'ISS' };
  assert.deepEqual(notarize('/x/App.app', { run, env }), { ok: true, id: 'sub-1' });
  assert.equal(calls[0][0], '/usr/bin/ditto');
  assert.ok(calls[1].includes('--key-id') && !calls[1].includes('--wait'));
  assert.equal(calls[2][2], 'info');
  assert.deepEqual(calls[3], ['/usr/bin/xcrun', 'stapler', 'staple', '/x/App.app']);
  const rejected = (cmd, args) => (args[0] === 'notarytool' ? { status: 0, stdout: JSON.stringify({ id: 'x', status: 'Invalid' }) } : { status: 0 });
  assert.throws(() => notarize('/x/App.app', { run: rejected, env }), /notarization Invalid/);
  assert.throws(() => notarize('/x/App.app', { run, env: {} }), /APPLE_API_KEY_PATH/);
});

const env = { APPLE_API_KEY_PATH: '/k.p8', APPLE_API_KEY_ID: 'KID', APPLE_API_ISSUER: 'ISS' };
const fake = (submit, info = () => ({ status: 0, stdout: JSON.stringify({ status: 'Accepted' }) })) => {
  const calls = [];
  const run = (cmd, args) => {
    calls.push(args.slice(0, 2).join(' '));
    if (args[0] === 'notarytool' && args[1] === 'submit') return submit(calls.filter((c) => c === 'notarytool submit').length);
    if (args[0] === 'notarytool' && args[1] === 'info') return info();
    if (args[0] === 'notarytool' && args[1] === 'log') return { status: 0, stdout: '{\n"issues": [{"message": "The binary is not signed with a valid Developer ID certificate."}]\n}' };
    return { status: 0, stdout: '', stderr: '' };
  };
  return { run, calls };
};

test('notarize: no verdict retries with backoff, then fails saying what happened and what to do', () => {
  const { run, calls } = fake(() => ({ status: 1, stdout: '', stderr: 'Error: network connection was lost' }));
  const waits = [];
  assert.throws(() => notarize('/x/App.app', { run, env, sleep: (ms) => waits.push(ms) }), (e) => /no verdict from Apple/.test(e.message) && /exit 1/.test(e.message) && /network connection was lost/.test(e.message) && /tried 4 times/.test(e.message) && /Fix:/.test(e.message));
  assert.equal(calls.filter((c) => c === 'notarytool submit').length, 4);
  assert.deepEqual(waits, [5000, 15000, 45000]);
});

test('notarize: a transient failure that recovers is accepted', () => {
  const { run } = fake((n) => (n < 3 ? { status: 1, stdout: '', stderr: 'HTTP 503' } : { status: 0, stdout: JSON.stringify({ id: 's2' }) }));
  assert.deepEqual(notarize('/x/App.app', { run, env, sleep: () => {} }), { ok: true, id: 's2' });
});

test('notarize: Invalid includes Apple\'s log and is never retried', () => {
  const { run, calls } = fake(() => ({ status: 0, stdout: JSON.stringify({ id: 'bad-1' }) }), () => ({ status: 0, stdout: JSON.stringify({ status: 'Invalid' }) }));

  assert.throws(() => notarize('/x/App.app', { run, env, sleep: () => assert.fail('slept') }), (e) => /Invalid/.test(e.message) && /bad-1/.test(e.message) && /not signed with a valid Developer ID/.test(e.message) && /notarytool log bad-1/.test(e.message));
  assert.equal(calls.filter((c) => c === 'notarytool submit').length, 1);
});

test('notarize: refused credentials are not retried', () => {
  const { run, calls } = fake(() => ({ status: 1, stdout: '', stderr: 'Error: HTTP status code: 401. Invalid credentials' }));
  assert.throws(() => notarize('/x/App.app', { run, env, sleep: () => {} }), /refused the credentials/);
  assert.equal(calls.filter((c) => c === 'notarytool submit').length, 1);
});

test('notarize: Apple\'s daily limit is named, and not retried', () => {
  const { run, calls } = fake(() => ({ status: 1, stdout: '', stderr: 'Error: HTTP status code: 429. Too many notarizations. Exceeded daily limit for notarizations. Try again in 0:00:10.' }));
  assert.throws(() => notarize('/x/App.app', { run, env, sleep: () => assert.fail('slept') }), (e) => /daily notarization limit/.test(e.message) && !/dropped network/.test(e.message));
  assert.equal(calls.filter((c) => c === 'notarytool submit').length, 1);
});

test('notarize: polls info until Accepted without --wait, and a poll that times out names the id', () => {
  let polls = 0;
  const f = fake(() => ({ status: 0, stdout: JSON.stringify({ id: 'p1' }) }), () => ({ status: 0, stdout: JSON.stringify({ status: ++polls < 3 ? 'In Progress' : 'Accepted' }) }));
  assert.deepEqual(notarize('/x/App.app', { run: f.run, env, sleep: () => {} }), { ok: true, id: 'p1' });
  assert.equal(polls, 3);
  let t = 0;
  const slow = fake(() => ({ status: 0, stdout: JSON.stringify({ id: 'p2' }) }), () => ({ status: 0, stdout: JSON.stringify({ status: 'In Progress' }) }));
  assert.throws(() => notarize('/x/App.app', { run: slow.run, env: { ...env, HACKAMORE_NOTARIZE_MAX_MS: '100000' }, sleep: () => {}, now: () => (t += 60000) }), (e) => /still pending/.test(e.message) && /p2/.test(e.message) && /HACKAMORE_NOTARIZE_ID=p2/.test(e.message));
  const resumed = fake(() => assert.fail('resubmitted'));
  assert.deepEqual(notarize('/x/App.app', { run: resumed.run, env: { ...env, HACKAMORE_NOTARIZE_ID: 'p2' }, sleep: () => {} }), { ok: true, id: 'p2' });
});

test('an update keeps the socket sessions already use', () => {
  const at = '/Users/a/Library/Caches/mac-ui/reins-agent.sock';
  assert.equal(plistSocket(launchPlist('/a/b', at)), at);
  assert.equal(plistSocket('nothing here'), null);
});

test('an install takes both files from one release, though a newer one is published in between', async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'hackamore-release-'));
  const at = 'https://github.com/ourostack/hackamore/releases';
  let latest = 'v1';
  let moved = false;
  const fetchFn = async (url, { redirect }) => {
    if (moved && url.includes('ourostack/hackamore')) return new Response(null, { status: 301, headers: { location: url.replace('ourostack/hackamore', 'ourostack/renamed') } });
    const [, name] = url.match(/\/latest\/download\/(.+)$/) || [];
    const to = name ? `${at}/download/${latest}/${name}` : url;
    if (name && redirect === 'manual') return new Response(null, { status: 302, headers: { location: to } });
    const [, tag, file] = to.match(/\/download\/(v\d)\/(.+)$/);
    return new Response(file.endsWith('.json') ? JSON.stringify({ version: tag }) : `${tag}'s archive`);
  };
  const b = await fetchManifest({ released: true, fetchFn });
  latest = 'v2';
  assert.equal(b.m.version, 'v1');
  assert.equal(fs.readFileSync(await fetchArchive({ ...b, dest, fetchFn }), 'utf8'), "v1's archive");
  const next = await fetchManifest({ released: true, fetchFn });
  assert.equal(next.m.version, 'v2');
  assert.equal(fs.readFileSync(await fetchArchive({ ...next, dest, fetchFn }), 'utf8'), "v2's archive");
  moved = true;
  const after = await fetchManifest({ released: true, fetchFn });
  assert.equal(after.m.version, 'v2');
  await assert.rejects(fetchArchive({ dir: null, dest, fetchFn }), /the release its manifest came from/);
  await assert.rejects(fetchManifest({ released: true, fetchFn: async () => new Response('', { status: 503 }) }), /HTTP 503/);
});

test('idle: the agent says when it was last used; an older one is judged by its processor time', async () => {
  const sleep = async () => {};
  const never = () => assert.fail('an agent that says is not measured');
  assert.equal(await isIdle(async () => ({ ok: true, used_ms_ago: null }), { cpu: never, sleep }), true);
  assert.equal(await isIdle(async () => ({ ok: true, used_ms_ago: IDLE.seconds * 1000 }), { cpu: never, sleep }), true);
  assert.equal(await isIdle(async () => ({ ok: true, used_ms_ago: 2000 }), { cpu: never, sleep }), false);
  assert.equal(await isIdle(async () => ({ ok: false, error: 'engine-timeout' }), { cpu: never, sleep }), false, 'no answer may mean mid-action');
  const old = async () => ({ ok: true, pid: 7 });
  const cpu = (perSecond) => { let t = 90; return () => (t += perSecond); };
  assert.equal(await isIdle(old, { cpu: cpu(0.0003), sleep }), true, 'only a watcher asking every second');
  assert.equal(await isIdle(old, { cpu: cpu(0.02), sleep }), false, 'a session reading windows');
  assert.equal(await isIdle(old, { cpu: () => null, sleep }), false);
  const gone = async () => ({ ok: false, error: 'agent-down' });
  assert.equal(await isIdle(gone, { cpu: never, sleep, running: () => null }), true, 'not running');
  assert.equal(await isIdle(gone, { cpu: cpu(0.02), sleep, running: () => 7 }), false, 'nobody new can reach it, but a session still uses it');
  assert.equal(await isIdle(gone, { cpu: cpu(0.0003), sleep, running: () => 7 }), true);
  assert.equal(cpuTime('  1:33.50\n'), 93.5);
  assert.equal(cpuTime('2-01:00:01.50'), 176401.5);
});

test('the install lock goes to one at a time, and a process that ended holds nothing', { skip: process.platform !== 'darwin' ? 'macOS only' : false }, () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hackamore-lock-')), 'a.lock');
  const open = `import(${JSON.stringify(path.join(ROOT, 'src/agent.mjs'))}).then((a) => { if (a.lock(${JSON.stringify(file)}) == null) process.exit(3); process.kill(process.pid, 'SIGKILL'); })`;
  assert.equal(spawnSync(process.execPath, ['-e', open]).signal, 'SIGKILL');
  const held = lock(file);
  assert.notEqual(held, null, 'the one before was killed while it held the lock');
  assert.equal(lock(file), null);
  assert.equal(spawnSync(process.execPath, ['-e', open]).status, 3, 'another process is kept out too');
  fs.closeSync(held);
  fs.closeSync(lock(file));
});
