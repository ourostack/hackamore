// `--diff` against a real window through the real engine: a made-up engine can only hand over kinds of value its author
// thought of. It grants itself Accessibility and presses keys, so it runs only on a CI Mac.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const skip = process.platform !== 'darwin' ? 'macOS only' : !process.env.GITHUB_ACTIONS ? 'it changes this Mac\'s permissions and presses keys: CI only' : false;

// A CI Mac has System Integrity Protection off, so its permission database takes the row that System Settings would write.
function grantAccessibility(...clients) {
  const row = (c) => `INSERT OR REPLACE INTO access (service, client, client_type, auth_value, auth_reason, auth_version, flags, last_modified) VALUES ('kTCCServiceAccessibility', '${c}', 1, 2, 4, 1, 0, ${Math.floor(Date.now() / 1000)});`;
  for (const root of ['/', os.homedir()]) {
    const db = path.join(root, 'Library/Application Support/com.apple.TCC/TCC.db');
    if (fs.existsSync(db)) execFileSync('sudo', ['sqlite3', '-cmd', '.timeout 10000', db, clients.map(row).join(' ')]);
  }
}

test('--diff in a real window: dates, selected text, tabs and a value of no known kind', { skip, timeout: 600000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hackamore-window-'));
  process.env.HACKAMORE_CACHE = dir;
  const A = await import('../src/ax.mjs');
  const { replyText } = await import('../src/demo.mjs');
  const bin = await A.engineBin({ cache: dir });
  grantAccessibility(bin, fs.realpathSync(process.execPath), '/bin/bash', '/bin/sh', '/bin/zsh');
  const exe = path.join(dir, 'Fixture');
  execFileSync('swiftc', ['-o', exe, path.join(HERE, 'fixtures/diff-window.swift')]);
  const app = spawn(exe, { stdio: ['ignore', 'pipe', 'inherit'] });
  const eng = new A.Engine(bin);
  t.after(() => { eng.stop(); app.kill(); });
  await once(app.stdout, 'data');
  assert.equal((await eng.req('trust')).ax, true, 'the engine may read other apps');

  let gate = null;
  const ctx = { eng, gateRead: () => ({ idle: 300, locked: false, why: 'unlocked', now: 10000 }), gateState: () => gate, gateIO: { load: () => gate, save: (s) => { gate = s; } } };
  const run = async (sub, p) => {
    let out;
    const transport = async (args) => ({ ok: true, ...(await A.busHandler(args, { ...ctx, cache: A.newCache() })) });
    const code = await A.cmdUiReins(sub, { app: 'Fixture', as: 'window', ...p }, { transport, print: (o) => { out = o; } });
    assert.equal(code, 0, JSON.stringify(out));
    return out;
  };
  const ls = async () => (await run('ls', { diff: true })).diff;
  const press = async (action, input) => (await run('do', { action, inputJson: JSON.stringify(input), diff: true })).screen.diff;
  const click = (name) => press('click', { element: `button[${name}]` });
  const same = (d, why) => { assert.deepEqual(Object.keys(d).sort(), ['rev', 'same', 'since'], `${why}: ${JSON.stringify(d)}`); assert.match(replyText({ diff: d }), /the screen is the same/); };

  await run('ls', {});
  await click('Nothing');
  same(await ls(), 'untouched');
  same(await click('Nothing'), 'a press that changes nothing');

  const day = await click('Next day');
  assert.deepEqual(day.state?.dates?.map((e) => [e.label, e.value.slice(0, 10)]), [['Due', '2027-03-05']], JSON.stringify(day));
  same(await ls(), 'after the date');

  await press('press_key', { key: 'right' });
  for (const end of [2, 3]) {
    const d = await press('press_key', { key: 'shift+right' });
    assert.deepEqual(d.put?.map((e) => [e.ref, e.selection]), [['textarea[Note]', { start: 1, end }]], JSON.stringify(d));
    same(await ls(), 'after selecting');
  }

  const tab = await click('Second tab');
  assert.ok(tab.put.some((e) => /Two/.test(e.ref) && e.selected), JSON.stringify(tab));
  same(await ls(), 'after the tab');

  // the tiles aren't listed, so the reply can't name them, but it can't say "same" either
  for (const name of ['Pick tile', 'Disable tile', 'Move tile']) {
    const d = await click(name);
    assert.equal(d.same, undefined, `${name}: ${JSON.stringify(d)}`);
    assert.match(d.unshown, /selected, turned off/, name);
    same(await ls(), `after ${name}`);
  }

  // each of these answers a plain failure for one thing, before and after that thing changes
  for (const name of ['disclosuretriangle', 'button', 'group[Picked]', 'group[Children]']) {
    await click('Next broken');
    const d = await click('Change broken');
    assert.equal(d.same, undefined, `${name}: ${JSON.stringify(d)}`);
    assert.ok(d.unsure?.includes(name), `${name}: ${JSON.stringify(d)}`);
  }
  await click('Next broken');
  await ls();
  same(await ls(), 'without the broken ones');

  await click('Show odd');
  const odd = await click('Change odd');
  assert.equal(odd.same, undefined, JSON.stringify(odd));
  assert.match(odd.unsure, /Odd/);
});
