// Installing and updating the resident agent for real: launchd, ~/Applications and the socket. It replaces the agent of
// whoever runs it, so it runs only on a CI Mac.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const skip = process.platform !== 'darwin' ? 'macOS only' : !process.env.GITHUB_ACTIONS ? 'it replaces this Mac\'s agent: CI only' : false;
const AG = await import(path.join(ROOT, 'src/agent.mjs'));
const { SocketEngine, LEGACY_SOCK } = await import(path.join(ROOT, 'src/ax.mjs'));
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `hackamore-${name}-`));
let one;
const stopped = (pid, signal) => process.kill(pid, signal); // SIGSTOP: an agent too busy to answer

// The same app as another version; `exe` replaces its program.
function variant(version, exe = null) {
  const out = tmp(version);
  execFileSync('/usr/bin/tar', ['-xzf', path.join(one, AG.TGZ_NAME), '-C', out]);
  const app = path.join(out, `${AG.APP_NAME}.app`);
  fs.writeFileSync(path.join(app, 'Contents/Info.plist'), AG.infoPlist(version));
  if (exe) fs.copyFileSync(exe, path.join(app, 'Contents/MacOS', AG.EXE));
  execFileSync('/usr/bin/codesign', ['--force', '--identifier', AG.LABEL, '-s', '-', app], { stdio: 'ignore' });
  const tgz = path.join(out, AG.TGZ_NAME);
  execFileSync('/usr/bin/tar', ['-czf', tgz, '-C', out, `${AG.APP_NAME}.app`]);
  const cdhash = String(spawnSync('/usr/bin/codesign', ['-dvvv', app], { encoding: 'utf8' }).stderr).match(/CDHash=(\w+)/)[1];
  const m = { version, cdhash, signed: 'ad-hoc', sha256: createHash('sha256').update(fs.readFileSync(tgz)).digest('hex') };
  fs.writeFileSync(path.join(out, AG.MANIFEST_NAME), JSON.stringify(m));
  return out;
}

before(async () => {
  if (skip) return;
  assert.deepEqual(await AG.install({ whenIdle: true, from: '/nowhere' }), { ok: true, state: 'not-installed' }, 'a schedule never installs it');
  one = tmp('one');
  AG.build({ out: one, developerId: false });
  // an agent from before hackamore had its own repository: it listens at the older path
  fs.mkdirSync(path.dirname(AG.PLIST), { recursive: true });
  fs.writeFileSync(AG.PLIST, AG.launchPlist(path.join(AG.APP, 'Contents/MacOS', AG.EXE), LEGACY_SOCK));
  const r = await AG.install({ from: one });
  assert.equal(r.state, 'installed', JSON.stringify(r));
}, { timeout: 300000 });
after(() => { if (!skip) spawnSync('/bin/launchctl', ['bootout', `gui/${process.getuid()}/${AG.LABEL}`]); });

test('an update waits for a session, then reaches it on the same socket', { skip, timeout: 180000 }, async () => {
  const two = variant('two');
  const session = new SocketEngine(LEGACY_SOCK); // opened before the update, and never told about it
  const was = await session.req('trust');
  assert.equal(was.ok, true, 'the older path was kept');
  await session.req('tree', { pid: process.pid });
  assert.equal((await AG.install({ whenIdle: true, from: two })).state, 'busy');
  stopped(was.pid, 'SIGSTOP');
  try { assert.equal((await AG.install({ whenIdle: true, from: two })).state, 'busy', 'no answer means it is in the middle of something'); } finally { stopped(was.pid, 'SIGCONT'); }
  assert.equal((await session.req('trust')).pid, was.pid, 'a busy agent is left alone');
  await sleep(AG.IDLE.seconds * 1000);
  let gap = 0, last = Date.now(), stop = false;
  const watcher = (async () => { while (!stop) { if ((await session.req('trust', {}, 1000)).ok) { gap = Math.max(gap, Date.now() - last); last = Date.now(); } await sleep(20); } })();
  const r = await AG.install({ whenIdle: true, from: two });
  await sleep(500);
  stop = true;
  await watcher;
  assert.equal(r.state, 'installed', JSON.stringify(r));
  assert.equal(r.version, 'two');
  const now = await session.req('trust');
  assert.equal(now.ok, true);
  assert.notEqual(now.pid, was.pid);
  console.log(`# the agent was away for ${gap} ms`);
  assert.ok(gap < 5000, `the agent was away for ${gap} ms`);
  assert.equal((await AG.install({ whenIdle: true, from: two })).state, 'current');
  session.stop();
});

test('a build that does not answer is taken out and the old one comes back', { skip, timeout: 180000 }, async () => {
  const good = (await AG.status()).installed;
  const broken = variant('broken', '/usr/bin/false');
  const r = await AG.install({ whenIdle: true, from: broken });
  assert.equal(r.state, 'rolled-back', JSON.stringify(r));
  assert.equal(r.running, true);
  const st = await AG.status();
  assert.equal(st.running, true);
  assert.equal(st.installed, good);
  assert.equal((await AG.install({ whenIdle: true, from: broken })).state, 'failed-before', 'a schedule does not try it again');
  assert.equal((await AG.status()).pid, st.pid);
});

test('two installs at once: the second leaves it to the first', { skip, timeout: 180000 }, async () => {
  const three = variant('three');
  const both = await Promise.all([AG.install({ from: three }), AG.install({ whenIdle: true, from: three })]);
  assert.deepEqual(both.map((r) => r.state), ['installed', 'busy']);
});

// Kill an install as soon as `when` is true.
async function cutShort(from, when) {
  const p = spawn(process.execPath, [path.join(ROOT, 'bin/hackamore.mjs'), 'agent', 'install', '--from', from], { stdio: 'ignore' });
  const ended = new Promise((r) => p.on('exit', (code, signal) => r(signal || code)));
  const end = Date.now() + 60000;
  while (!when() && Date.now() < end) await sleep(2);
  p.kill('SIGKILL');
  assert.equal(await ended, 'SIGKILL', 'the install ended before it could be cut short');
}
const version = () => String(spawnSync('/usr/bin/defaults', ['read', path.join(AG.APP, 'Contents/Info'), 'CFBundleVersion'], { encoding: 'utf8' }).stdout).trim();

test('an update that was cut short with a broken build in place is undone by the next pass', { skip, timeout: 240000 }, async () => {
  const good = version();
  await cutShort(variant('cut', '/usr/bin/false'), () => version() === 'cut');
  assert.equal(version(), 'cut');
  const r = await AG.install({ whenIdle: true, from: variant('later') });
  assert.equal(r.state, 'rolled-back', JSON.stringify(r));
  assert.equal(version(), good);
  assert.equal((await AG.status()).running, true);
});

test('a rollback that was cut short is carried through, whichever step it reached', { skip, timeout: 300000 }, async () => {
  const good = version();
  const journal = path.join(os.homedir(), 'Library/Caches/hackamore/agent-swap.json');
  // killed before the old app was back, and killed after it but before it was started
  for (const back of [false, true]) {
    const aside = tmp('aside');
    const previous = path.join(aside, 'previous.app');
    const was = (await AG.status()).pid;
    if (!back) {
      fs.cpSync(AG.APP, previous, { recursive: true });
      const bad = variant('half', '/usr/bin/false');
      fs.renameSync(AG.APP, path.join(aside, 'was.app'));
      execFileSync('/usr/bin/tar', ['-xzf', path.join(bad, AG.TGZ_NAME), '-C', path.dirname(AG.APP)]);
    }
    fs.writeFileSync(journal, JSON.stringify({ version: 'half', from: good, previous, undo: 'the new build has no Accessibility grant' }));
    const r = await AG.install({ whenIdle: true, from: variant('later') });
    assert.equal(r.state, 'rolled-back', JSON.stringify(r));
    assert.equal(r.running, true);
    assert.equal(version(), good);
    const st = await AG.status();
    assert.notEqual(st.pid, was, 'the old app was started again');
    assert.equal(st.failed_update.version, 'half');
    assert.equal(fs.existsSync(journal), false);
  }
});

test('an update that was cut short with a good build in place is finished by the next pass', { skip, timeout: 240000 }, async () => {
  await cutShort(variant('fine'), () => version() === 'fine');
  const r = await AG.install({ whenIdle: true, from: variant('later-still') });
  assert.equal(r.state, 'installed', JSON.stringify(r));
  assert.equal(r.version, 'fine');
});

test('an agent whose app has gone is installed again', { skip, timeout: 180000 }, async () => {
  fs.renameSync(AG.APP, path.join(tmp('gone'), 'gone.app'));
  const r = await AG.install({ whenIdle: true, from: variant('four') });
  assert.equal(r.state, 'installed', JSON.stringify(r));
});

test('an install by hand puts the old build back too', { skip, timeout: 180000 }, async () => {
  const r = await AG.install({ from: variant('broken-by-hand', '/usr/bin/false') });
  assert.equal(r.state, 'rolled-back', JSON.stringify(r));
  assert.equal(r.running, true);
  assert.equal(version(), 'four');
});

test('uninstall takes it off the Mac, and a schedule does not bring it back', { skip, timeout: 120000 }, async () => {
  const cli = () => { const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/hackamore.mjs'), 'agent', 'uninstall'], { encoding: 'utf8' }); return { code: r.status, ...JSON.parse(r.stdout) }; };
  assert.equal((await AG.status()).running, true);
  const r = cli();
  assert.equal(r.state, 'uninstalled', JSON.stringify(r));
  assert.equal(r.code, 0);
  assert.equal(r.stopped, true);
  assert.match(r.next, /System Settings.*until a person removes it/);
  for (const f of [AG.APP, AG.PLIST, LEGACY_SOCK]) assert.equal(fs.existsSync(f), false, f);
  assert.notEqual(spawnSync('/bin/launchctl', ['print', `gui/${process.getuid()}/${AG.LABEL}`]).status, 0, 'launchd has let it go');
  assert.equal(cli().state, 'not-installed', 'a second time is no error');
  assert.equal((await AG.install({ whenIdle: true, from: '/nowhere' })).state, 'not-installed');
  // the app thrown away by hand leaves its job running
  assert.equal((await AG.install({ from: one })).state, 'installed');
  fs.rmSync(AG.APP, { recursive: true });
  fs.rmSync(AG.PLIST);
  assert.equal(cli().stopped, true);
});
