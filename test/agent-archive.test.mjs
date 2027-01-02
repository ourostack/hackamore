// Run the final release archive on an older Mac, without compiling or granting Accessibility.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { SocketEngine } from '../src/ax.mjs';
import { APP_NAME, EXE, LABEL, MANIFEST_NAME, TGZ_NAME, MIN_MACOS } from '../src/agent.mjs';

const archive = process.env.HACKAMORE_TEST_ARCHIVE;
test('the shipped archive starts and answers on this Mac without an Accessibility grant', {
  skip: process.platform !== 'darwin' ? 'macOS only' : !archive && 'set HACKAMORE_TEST_ARCHIVE to the final archive directory',
  timeout: 60000,
}, async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(archive, MANIFEST_NAME), 'utf8'));
  const tgz = path.join(archive, TGZ_NAME);
  assert.equal(createHash('sha256').update(fs.readFileSync(tgz)).digest('hex'), manifest.sha256);
  const dir = fs.mkdtempSync('/tmp/hackamore-archive-');
  let child;
  let engine;
  try {
    const run = (cmd, args) => {
      const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 10000 });
      assert.equal(r.status, 0, `${cmd}: ${r.error || r.stderr}`);
      return r;
    };
    run('/usr/bin/tar', ['-xzf', tgz, '-C', dir]);
    const app = path.join(dir, `${APP_NAME}.app`);
    const bin = path.join(app, 'Contents/MacOS', EXE);
    run('/usr/bin/codesign', ['--verify', '--strict', app]);
    const signature = run('/usr/bin/codesign', ['-dv', app]).stderr;
    assert.ok(signature.includes(`Identifier=${LABEL}`), signature);
    if (manifest.signed === 'developer-id') {
      assert.ok(manifest.team, 'a Developer ID archive names its team');
      assert.ok(signature.includes(`TeamIdentifier=${manifest.team}`), signature);
    }
    const metadata = run('/usr/bin/otool', ['-l', bin]).stdout;
    assert.match(metadata, /minos 14\.0(?:\s|$)/, 'the executable must target the advertised minimum');
    assert.equal(run('/usr/libexec/PlistBuddy', ['-c', 'Print :LSMinimumSystemVersion', path.join(app, 'Contents/Info.plist')]).stdout.trim(), MIN_MACOS);
    const sock = path.join(dir, 'a.sock');
    let log = '';
    let ended = false;
    child = spawn(bin, ['--socket', sock], { stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr.on('data', (data) => { log += data; });
    child.on('error', (error) => { log += error.message; ended = true; });
    child.on('exit', () => { ended = true; });
    engine = new SocketEngine(sock);
    const deadline = Date.now() + 15000;
    let trust;
    do {
      assert.equal(ended, false, `the shipped agent exited before answering: ${log}`);
      trust = await engine.req('trust', {}, 2000);
      if (trust.ok) break;
      await sleep(100);
    } while (Date.now() < deadline);
    assert.equal(trust.ok, true, `${JSON.stringify(trust)}\n${log}`);
    assert.equal(trust.ax, false, 'the clean consumer has not granted Accessibility');
    assert.equal(trust.pid, child.pid, 'the reply comes from this archive, not another agent');
    const apps = await engine.req('apps', {}, 10000);
    assert.equal(apps.ok, true, `${JSON.stringify(apps)}\n${log}`);
    assert.ok(Array.isArray(apps.apps));
    console.log(JSON.stringify({ version: manifest.version, sha256: manifest.sha256, signed: manifest.signed, trust, apps: apps.apps.length }));
  } finally {
    engine?.stop();
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exit = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGKILL');
      await exit;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
