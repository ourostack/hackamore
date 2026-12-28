#!/usr/bin/env node
// Writes a session through the CLI's own --record-session path, with a made-up Calculator behind a fake transport:
// nothing on this Mac is read or driven. The session that ships is recorded from the real Calculator
// (scripts/record-demo-session.mjs), so this one goes only where you say.
//   node scripts/fake-demo-session.mjs <out-file>
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.HACKAMORE_CACHE = fs.mkdtempSync(path.join(os.tmpdir(), 'hackamore-fake-demo-'));
await import('../src/ts-hook.mjs');
const A = await import('../src/ax.mjs');
const { main } = await import('../src/cli.mjs');
const { FAKE_NOTE } = await import('../src/demo.mjs');

if (!process.argv[2]) {
  console.error('usage: node scripts/fake-demo-session.mjs <out-file> (the session that ships is recorded from the real Calculator)');
  process.exit(2);
}
const out = path.resolve(process.argv[2]);
const APP = { name: 'Calculator', bundle: 'com.apple.calculator', pid: 501 };
const WIN = { title: 'Calculator', frame: [600, 300, 232, 390] };

// Calculator's keypad: a display over a grid of buttons, each frame inside the keypad group's.
const KEYS = [['All Clear', 'Change Sign', 'Percent', 'Divide'], ['7', '8', '9', 'Multiply'], ['4', '5', '6', 'Subtract'], ['1', '2', '3', 'Add'], ['0', 'Point', 'Equals']];
function screen(display) {
  const els = [
    { ref: 'statictext[Edit field]', role: 'statictext', label: 'Edit field', value: display, frame: [610, 330, 212, 60] },
    { ref: 'group[Keypad]', role: 'group', label: 'Keypad', frame: [604, 396, 224, 290] },
  ];
  KEYS.forEach((row, y) => row.forEach((k, x) => els.push({ ref: `button[${k}]`, role: 'button', label: k, frame: [608 + (y === 4 && x ? x + 1 : x) * 55, 400 + y * 57, k === '0' ? 106 : 51, 51], can: ['click'] })));
  els.forEach((e, i) => { e.i = i; e.full = `window[Calculator] > ${e.ref}`; });
  return A.uiScreen({ host: 'mini', front: APP, target: APP, window: WIN, elements: els, apps: [APP], installed: ['Calculator'], gate: { open: true, idle: 312, why: 'unlocked, idle 312 s' }, ms: 41, now: Date.parse('2026-12-28T01:40:00Z') });
}

let display = '0';
let pending = null;
const press = (k) => {
  if (/^\d$/.test(k)) display = display === '0' || pending?.fresh ? k : display + k;
  if (pending) pending.fresh = false;
  if (k === 'Multiply') pending = { a: Number(display), fresh: true };
  if (k === 'Equals' && pending) { display = String(pending.a * Number(display)); pending = null; }
};
const elementOf = (input) => String(input?.element || '');
const on = (ref) => ({ ok: true, action: 'click', on: ref, how: 'AXPress', ms: 38 });
const missing = (ref) => ({ ok: false, refused: 'input-invalid', path: '$.element', message: `${ref} isn't on this screen. Fix: use one of the click elements ls lists, such as button[7]` });

async function transport(args) {
  let code = 0, reply;
  if (args.cmd === 'ls') reply = { ok: true };
  else if (args.cmd === 'do') {
    const ref = elementOf(args.input);
    if (!KEYS.flat().some((k) => `button[${k}]` === ref)) { code = 2; reply = missing(ref); } else { press(ref.slice(7, -1)); reply = on(ref); }
  } else {
    const steps = args.steps.map((s, n) => { const ref = elementOf(s.input); press(ref.slice(7, -1)); return { n, action: s.action, ok: true, on: ref, how: 'AXPress', ms: 36 + n }; });
    reply = { ok: true, steps, ms: 260 };
  }
  const view = screen(display);
  return { ok: true, via: 'ssh', stdout: JSON.stringify({ code, reply, screen: { rev: A.revOf(view), view: A.pack({ ...view, rev: A.revOf(view) }) }, ms: 44 }) + '\n' };
}

fs.rmSync(out, { force: true });
const why = ['--why', 'the hackamore demo'];
const via = ['--via', 'ssh mini hackamore wire', '--as', 'mini'];
const run = (argv) => main([...argv, ...via, '--record-session', out], { print: () => {}, transport });
await run(['ls', 'Calculator']);
await run(['do', 'click', '{"element":"button[7]"}', '--app', 'Calculator', ...why]);
await run(['batch', JSON.stringify([
  { action: 'click', input: { element: 'button[Multiply]' } },
  { action: 'click', input: { element: 'button[6]' } },
  { action: 'click', input: { element: 'button[Equals]' }, until: { '@Edit field.value': '42' } },
]), '--app', 'Calculator', ...why]);
await run(['do', 'click', '{"element":"button[Launch]"}', '--app', 'Calculator', ...why]);

// Mark it as made, not recorded, so demo says so wherever it is played.
const lines = fs.readFileSync(out, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
lines[0] = { ...lines[0], source: 'fake', note: FAKE_NOTE };
for (const l of lines.slice(1)) l.at = l.at && '2026-12-28T01:40:00.000Z';
fs.writeFileSync(out, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
fs.rmSync(process.env.HACKAMORE_CACHE, { recursive: true, force: true });
console.log(`wrote ${path.relative(process.cwd(), out)}: ${lines.length - 1} commands`);
