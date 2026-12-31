// A session (--record-session) and its replay (hackamore demo): recorded through the CLI's own path against a fake
// transport, played back with no engine, and keeping only the app's window.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hackamore-demo-'));
process.env.HACKAMORE_CACHE = tmp();
const A = await import(path.join(ROOT, 'src/ax.mjs'));
const CLI = await import(path.join(ROOT, 'src/cli.mjs'));
const D = await import(path.join(ROOT, 'src/demo.mjs'));

const APP = { name: 'Calculator', bundle: 'com.apple.calculator', pid: 5 };
const OTHER = { name: 'Mail', bundle: 'com.apple.mail', pid: 6 };
const els = [
  { i: 0, ref: 'statictext[Edit field]', full: 'w > statictext[Edit field]', role: 'statictext', label: 'Edit field', value: '0', frame: [0, 0, 200, 50] },
  { i: 1, ref: 'group[Keypad]', full: 'w > group[Keypad]', role: 'group', label: 'Keypad', frame: [0, 60, 200, 200] },
  { i: 2, ref: 'button[7]', full: 'w > group[Keypad] > button[7]', role: 'button', label: '7', frame: [10, 70, 40, 40], can: ['click'] },
];
const view = () => A.uiScreen({ host: 'far', front: APP, target: APP, window: { title: 'Calculator', frame: [0, 0, 200, 300] }, elements: els, apps: [APP, OTHER], installed: ['Calculator', 'Mail'], alerts: [{ owner: 'UserNotificationCenter', text: 'a banner' }], accessory: [{ name: 'Menu Thing', pid: 9, windows: [] }], secrets: ['bank-login'] });
const transport = async (args) => {
  const refused = args.input?.element === 'button[Nope]';
  const reply = args.cmd === 'ls' ? { ok: true } : refused ? { ok: false, refused: 'input-invalid', path: '$.element', message: "button[Nope] isn't on this screen. Fix: use one of: button[7]" } : { ok: true, action: 'click', on: 'button[7]' };
  return { ok: true, via: 'fake', stdout: JSON.stringify({ code: refused ? 2 : 0, reply, screen: { view: view() }, ms: 2 }) + '\n' };
};

test('--record-session keeps each command, its reply and exit code, and only the app\'s window', async () => {
  const f = path.join(tmp(), 's.jsonl');
  const run = (argv) => CLI.main([...argv, '--as', 'far', '--record-session', f], { print: () => {}, transport });
  assert.equal(await run(['ls', 'Calculator']), 0);
  assert.equal(await run(['do', 'click', '{"element":"button[Nope]"}']), 2);
  const { header, entries } = D.readSession(f);
  assert.equal(header.source, 'recorded');
  assert.deepEqual(entries.map((e) => [e.argv, e.exit]), [[['ls', 'Calculator', '--as', 'far'], 0], [['do', 'click', '{"element":"button[Nope]"}', '--as', 'far'], 2]]);
  assert.match(entries[1].stderr, /button\[Nope\] isn't on this screen/);
  const text = fs.readFileSync(f, 'utf8');
  for (const leak of ['Mail', 'Menu Thing', 'a banner', 'bank-login']) assert.equal(text.includes(leak), false, `${leak} is outside the window`);
  assert.equal(entries[0].reply.state.elements.length, 3, 'the window is all there');
  assert.equal(await run(['ls', 'Calculator', '--diff']), 2, 'a diff is not a window, so it is refused before anything runs');
  assert.equal(D.readSession(f).entries.length, 2);
});

test('demo plays a session with no engine: one JSON line per command when piped, and a bad file is refused with the fix', () => {
  const home = tmp();
  // A stub engine with no X-ray marker throws if anything asks for an engine, so a clean run proves none was started.
  const env = { ...process.env, HOME: home, HACKAMORE_CACHE: home, HACKAMORE_ENGINE_STUB: '/nonexistent/engine' };
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/hackamore.mjs'), 'demo'], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(lines.length >= 3);
  assert.match(lines[0].command, /^hackamore ls Calculator/);
  if (lines[0].source !== 'recorded') assert.equal(lines[0].note, D.FAKE_NOTE, 'a session not recorded from a real app says so in every line');
  assert.ok(lines.some((l) => l.exit === 2 && l.reply.error), 'the session shows a refusal too');
  const bad = spawnSync(process.execPath, [path.join(ROOT, 'bin/hackamore.mjs'), 'demo', path.join(home, 'none.jsonl')], { encoding: 'utf8', env });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /doesn't exist\. Fix: .*--record-session/);
});

test('the session that ships names nothing outside Calculator\'s window', () => {
  const { entries } = D.readSession(D.DEFAULT_SESSION);
  for (const e of entries) {
    const v = e.reply.state ? e.reply : e.reply.screen;
    assert.equal(v.state.app.name, 'Calculator');
    assert.equal(v.context.running, undefined);
    assert.equal(v.state.alerts, undefined);
    assert.deepEqual(v.actions.filter((a) => ['open_app', 'activate', 'type_secret'].includes(a.name)), []);
    for (const a of v.actions) assert.deepEqual(a.input?.properties?.app?.enum ?? ['Calculator'], ['Calculator'], `${a.name} names another app`);
  }
});

test('--tty: the screen is a tree nested by frame, and a replay shows only what changed', () => {
  const v = view();
  assert.equal(D.treeText(v), ['Calculator', '  #0 statictext[Edit field]  = "0"', '  #1 group[Keypad]', '    #2 button[7]', '  actions: click, type_text, press_key, type_secret, open_app, activate'].join('\n'));
  const after = { ...v, state: { ...v.state, elements: [{ ...v.state.elements[0], value: '7' }, ...v.state.elements.slice(1)] } };
  const text = D.replyText({ ok: true, action: 'click', on: 'button[7]', screen: after, e2e_ms: 9 }, { prev: v });
  assert.equal(text, ['✓ click button[7]', '  #0 statictext[Edit field]  = "7"', '  9 ms'].join('\n'));
  assert.match(D.replyText({ ok: false, refused: 'input-invalid', message: "the input isn't JSON" }), /^✗ input-invalid: the input isn't JSON/);
  assert.match(D.replyText({ ok: false, error: { code: 'input-invalid', problem: 'nope', fix: 'use button[7]' } }), /✗ input-invalid: nope\n {2}fix: use button\[7\]/);
  assert.match(D.replyText({ ok: false, steps: [], error: { code: 'app-not-running', problem: "Example isn't running", fix: 'open the app' } }), /✗ app-not-running: Example isn't running\n {2}fix: open the app/);
});

test('--tty --diff: what changed and what is gone, one line each, and why there was nothing to compare', () => {
  const diff = { rev: 'b', since: 'a', put: [{ ref: 'w > statictext[Edit field]', value: '7' }], del: ['w > button[Old]'] };
  assert.equal(D.replyText({ ok: true, action: 'click', on: 'button[7]', screen: { diff } }), ['✓ click button[7]', '  statictext[Edit field]  = "7"', '  gone: button[Old]'].join('\n'));
  assert.equal(D.replyText({ diff: { rev: 'a', since: 'a', same: true } }), '  the screen is the same');
  assert.match(D.replyText({ no_diff: 'no earlier screen was read here, so this is the whole screen.', ...view() }), /^ {2}no earlier screen was read here.*\nCalculator\n/);
});
