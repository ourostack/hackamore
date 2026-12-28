#!/usr/bin/env node
// Records demo/calculator.session.jsonl from the real Calculator, through the CLI's own --record-session path. It drives
// the Mac it runs on, so it runs only on a GitHub macOS runner (.github/workflows/record-demo.yml), never on a Mac a
// person uses. It finds Calculator's buttons by their labels in `ls`, because macOS versions name them differently.
//   node scripts/record-demo-session.mjs [out-file]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'hackamore.mjs');
const out = path.resolve(process.argv[2] || path.join(ROOT, 'demo', 'calculator.session.jsonl'));
const why = ['--why', 'the hackamore demo'];

function cli(args, { record = false } = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args, '--json', ...(record ? ['--record-session', out] : [])], { encoding: 'utf8', timeout: 60000 });
  if (r.stderr) process.stderr.write(r.stderr);
  let reply = null;
  try { reply = JSON.parse(r.stdout); } catch { /* not one JSON reply */ }
  return { code: r.status, reply, stdout: r.stdout };
}
const die = (msg) => { console.error(`record-demo-session: ${msg}`); process.exit(1); };

const look = cli(['ls', 'Calculator']);
const elements = look.reply?.state?.elements;
if (!Array.isArray(elements)) die(`ls Calculator gave no elements (exit ${look.code}):\n${look.stdout.slice(0, 4000)}`);
const buttons = elements.filter((e) => e.role === 'button');
const find = (re) => buttons.find((e) => re.test(String(e.label ?? '').trim()))?.ref;
const want = { clear: /^(all clear|clear|ac|c)$/i, seven: /^(7|seven)$/i, six: /^(6|six)$/i, times: /^(multiply|times|×|\*)$/i, equals: /^(equals|=)$/i };
const ref = Object.fromEntries(Object.entries(want).map(([k, re]) => [k, find(re)]));
const missing = Object.keys(ref).filter((k) => !ref[k]);
if (missing.length) die(`Calculator has no button for ${missing.join(', ')}. Its buttons: ${buttons.map((b) => JSON.stringify(b.label)).join(', ')}`);
const click = (r) => ({ action: 'click', input: { element: r } });

// Start from 0, unrecorded, so the session opens on a clean display.
const reset = cli(['do', 'click', JSON.stringify({ element: ref.clear }), '--app', 'Calculator', ...why]);
if (reset.code !== 0) die(`clearing Calculator failed (exit ${reset.code}):\n${reset.stdout.slice(0, 2000)}`);

fs.rmSync(out, { force: true });
cli(['ls', 'Calculator'], { record: true });
// Calculator wraps its display's value in invisible direction marks (U+200E), so compare values without them.
const bare = (v) => String(v ?? '').replace(/\p{Cf}/gu, '').trim();
cli(['do', 'click', JSON.stringify(click(ref.seven).input), '--app', 'Calculator', ...why], { record: true });
cli(['batch', JSON.stringify([
  click(ref.times),
  click(ref.six),
  { ...click(ref.equals), until: { $contains: '42' }, timeout_ms: 3000 },
]), '--app', 'Calculator', ...why], { record: true });
cli(['do', 'click', '{"element":"button[Launch]"}', '--app', 'Calculator', ...why], { record: true });

// The session is the demo only if every step did what the demo shows.
const lines = fs.readFileSync(out, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const exits = lines.slice(1).map((l) => l.exit);
const after = lines.at(-2)?.reply?.screen?.state?.elements ?? [];
if (lines[0].source !== 'recorded' || exits.join() !== '0,0,0,2') die(`the session isn't the demo: exits ${exits.join()}`);
if (!after.some((e) => e.role !== 'button' && bare(e.value) === '42') && !/"42"/.test(bare(JSON.stringify(lines.at(-2)?.reply ?? {})))) {
  const shown = after.filter((e) => e.role !== 'button' && e.value != null).map((e) => `${e.ref}=${JSON.stringify(e.value)}`);
  die(`the batch did not leave 42 on Calculator's display. Its values: ${shown.join(', ') || 'none'}\n${JSON.stringify(lines.at(-2)?.reply ?? {}).slice(0, 4000)}`);
}
console.log(`wrote ${path.relative(process.cwd(), out)}: ${lines.length - 1} commands from the real Calculator`);
