import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

function run(args) {
  const r = spawnSync(process.execPath, ['bin/hackamore.mjs', ...args, '--json'], { encoding: 'utf8', timeout: 60000 });
  assert.equal(r.error, undefined);
  return { code: r.status, body: JSON.parse(r.stdout) };
}
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hackamore-proof-')), 'targeting.txt');
fs.writeFileSync(file, 'targeting sentinel');
const opened = spawnSync('open', ['-a', 'TextEdit', file], { encoding: 'utf8', timeout: 30000 });
assert.equal(opened.status, 0, opened.stderr);
const content = (r) => (r.body.state?.elements ?? []).filter((e) => ['textarea', 'textfield'].includes(e.role)).map((e) => e.value ?? e.label);
let before;
for (let n = 0; n < 30; n++) {
  before = run(['ls', 'TextEdit']);
  if (before.code === 0 && before.body.state.app.front && content(before).some((s) => s?.includes('targeting sentinel'))) break;
  await sleep(500);
}
assert.equal(before.code, 0, JSON.stringify(before));
assert.ok(before.body.state.app.front, JSON.stringify(before));
assert.ok(content(before).some((s) => s?.includes('targeting sentinel')), JSON.stringify(before));
assert.equal(spawnSync('pgrep', ['-x', 'Stickies']).status, 1, 'Stickies must be closed for this proof');
for (const app of ['Ntoes', 'Stickies']) {
  for (const args of [
    ['ls', app],
    ['do', 'type_text', '{"text":"must not be typed"}', '--app', app],
    ['do', 'activate', JSON.stringify({ app })],
    ['batch', '[{"action":"type_text","input":{"text":"must not be typed"}}]', '--app', app],
  ]) {
    const r = run(args);
    assert.equal(r.code, 2, JSON.stringify(r));
    assert.equal(r.body.error.code, 'app-not-running', JSON.stringify(r));
    assert.ok(r.body.error.fix);
    assert.ok(!r.body.screen);
    console.log(JSON.stringify({ args, code: r.code, error: r.body.error }));
  }
}
const typo = run(['ls', 'Calcluator']);
assert.equal(typo.code, 2);
assert.match(typo.body.error.fix, /Calculator/);
assert.deepEqual(content(run(['ls', 'TextEdit'])), content(before), 'the front document must be unchanged');
const read = run(['ls', 'Calculator']);
assert.equal(read.code, 0, JSON.stringify(read));
const clear = read.body.state.elements.find((e) => e.role === 'button' && /^(all clear|clear|ac|c)$/i.test(e.label));
assert.ok(clear, JSON.stringify(read.body.state.elements));
assert.equal(run(['do', 'click', JSON.stringify({ element: clear.ref }), '--app', 'Calculator']).code, 0);
const example = fs.readFileSync('README.md', 'utf8').match(/hackamore batch '(\[[\s\S]*?\])' --app Calculator/);
assert.ok(example);
const result = run(['batch', example[1], '--app', 'Calculator']);
console.log(JSON.stringify({ calculator: result }));
assert.equal(result.code, 0);
assert.equal(result.body.steps.length, 4);
const visible = (s) => String(s ?? '').replace(/\p{Cf}/gu, '').trim();
assert.ok(result.body.screen.state.elements.some((e) => e.role !== 'button' && [e.label, e.value].some((v) => visible(v) === '42')));
const unmet = run(['batch', '[{"until":{"@Edit field.value":"not the answer"},"timeout_ms":0}]', '--app', 'Calculator']);
console.log(JSON.stringify({ unmet }));
assert.equal(unmet.code, 1);
assert.equal(unmet.body.error.code, 'until-not-met');
assert.match(unmet.body.error.problem, /no value|was /);
assert.match(unmet.body.error.fix, /hackamore ls/);
console.log('Live named-target refusal, unchanged front document, printed 7 * 6 = 42, and observed unmet-condition guidance verified.');
