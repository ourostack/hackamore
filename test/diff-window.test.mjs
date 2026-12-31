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

// Starts a fixture and the real engine, and returns how to read and drive it with `--diff` as a caller would.
async function open(t, fixture, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hackamore-window-'));
  process.env.HACKAMORE_CACHE = dir;
  const A = await import('../src/ax.mjs');
  const { replyText } = await import('../src/demo.mjs');
  const bin = await A.engineBin({ cache: dir });
  grantAccessibility(bin, fs.realpathSync(process.execPath), '/bin/bash', '/bin/sh', '/bin/zsh');
  const exe = path.join(dir, name);
  execFileSync('swiftc', ['-o', exe, path.join(HERE, 'fixtures', fixture)]);
  const app = spawn(exe, { stdio: ['pipe', 'pipe', 'inherit'] });
  const eng = new A.Engine(bin);
  t.after(() => { eng.stop(); app.kill(); });
  await once(app.stdout, 'data');
  assert.equal((await eng.req('trust')).ax, true, 'the engine may read other apps');

  let gate = null;
  const ctx = { eng, gateRead: () => ({ idle: 300, locked: false, why: 'unlocked', now: 10000 }), gateState: () => gate, gateIO: { load: () => gate, save: (s) => { gate = s; } } };
  const run = async (sub, p) => {
    let out;
    const transport = async (args) => ({ ok: true, ...(await A.busHandler(args, { ...ctx, cache: A.newCache() })) });
    const code = await A.cmdUiReins(sub, { app: name, as: 'window', ...p }, { transport, print: (o) => { out = o; } });
    assert.equal(code, 0, JSON.stringify(out));
    return out;
  };
  const tell = async (line) => { const said = once(app.stdout, 'data'); app.stdin.write(`${line}\n`); await said; };
  return { run, tell, replyText, eng, pid: app.pid };
}

test('--diff in a real window: dates, selected text, tabs and a value of no known kind', { skip, timeout: 600000 }, async (t) => {
  const { run, replyText } = await open(t, 'diff-window.swift', 'Fixture');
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

  // each of these fails to answer for one thing, before and after that thing changes
  for (const name of ['disclosuretriangle[Value]', 'button', 'group[Picked]', 'group[Children]']) {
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

test('--diff in a real app that answers slowly or not at all', { skip, timeout: 600000 }, async (t) => {
  const { run, tell, replyText, eng, pid } = await open(t, 'slow-app.swift', 'Slow');
  const whole = () => run('ls', {});
  const diff = async () => (await run('ls', { diff: true })).diff;
  const after = async (...lines) => { for (const l of lines) await tell(l); return diff(); };
  const same = (d, why) => { assert.equal(d.same, true, `${why}: ${JSON.stringify(d)}`); assert.equal(d.unsure, undefined, why); };
  const unsure = (d, pattern, why) => {
    assert.equal(d.same, undefined, `${why}: ${JSON.stringify(d)}`);
    assert.match(d.unsure || '', pattern, `${why}: ${JSON.stringify(d)}`);
    assert.deepEqual([d.del, d.menus, d.put], [undefined, undefined, undefined], `${why}: ${JSON.stringify(d)}`);
  };
  const first = await whole();
  const count = first.state.elements.length;
  assert.deepEqual(first.actions.find((a) => a.name === 'menu')?.input.properties.item.enum, ['File > New', 'File > Close'], JSON.stringify([first.context.errors, await eng.req('menus', { pid })]));
  await diff();
  same(await diff(), 'untouched');

  // in time: a change is named
  assert.deepEqual((await after('off close')).menus, { gone: ['File > Close'] });
  assert.deepEqual((await after('on close')).menus, { added: ['File > Close'] });

  // the ten items without a title use up the time for asking again, then Close fails
  unsure(await after('slow menus', 'fail close enabled', 'off close'), /too slow to check every menu item/, 'the state of an item');
  await after('slow none', 'fail close none', 'on close');
  await diff();
  same(await diff(), 'menus answering again');
  unsure(await after('slow menus', 'fail close title'), /too slow to check every menu item/, 'the name of an item');
  await after('slow none', 'fail close none');
  await diff();

  // the same in the window, which still gives as many elements
  unsure(await after('slow window', 'fail button enabled', 'off button'), /too slow/, 'the state of a button');
  assert.equal((await whole()).state.elements.length, count);
  await after('slow none', 'fail button none', 'on button');
  await diff();
  same(await diff(), 'the window answering again');
  await tell('off button');
  assert.deepEqual((await diff()).put?.map((e) => [e.ref, e.enabled]), [['button[Send]', false]]);
  await after('on button');

  // the focus moves between two elements that are in no window and say nothing of themselves
  await after('focus one');
  unsure(await after('focus two'), /keyboard focus/, 'focus');
  await after('focus none');
  await diff();
  same(await diff(), 'focus back');

  // a description that fails matters only where nothing else says what the control is
  for (const [name, is] of [['icon', unsure], ['button', same], ['text', same]]) {
    await after(`fail ${name} desc`);
    is(await after(`describe ${name} Other`), /its name/, `${name} without its description`);
    await after(`fail ${name} none`);
  }

  await whole();
  let d = await after('remove End');
  assert.deepEqual([d.state?.dates, d.dates_gone?.map((x) => [x.label, x.value.slice(0, 10)]), d.unshown], [undefined, [['End', '2027-03-05']], undefined], JSON.stringify(d));
  assert.match(replyText({ diff: d }), /gone: date\[End\]/);
  d = await after('restore End', 'date Start');
  assert.deepEqual(d.state.dates.map((x) => [x.label, x.value.slice(0, 10)]).sort(), [['End', '2027-03-05'], ['Start', '2027-03-05']], JSON.stringify([d, (await whole()).state.dates]));
  d = await after('date End');
  assert.deepEqual([d.state.dates.map((x) => [x.label, x.value.slice(0, 10)]), d.dates_gone], [[['End', '2027-03-06']], undefined], JSON.stringify(d));
  d = await after('remove Start', 'remove End');
  assert.deepEqual([d.state?.dates, d.dates_gone?.map((x) => x.label).sort()], [undefined, ['End', 'Start']], JSON.stringify(d));
});
