import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const current = process.env.TAG === 'v0.1.514';
let failures = 0;
function emit(record) { console.log(JSON.stringify({ release: process.env.TAG, ...record })); }
function check(name, pass, details = {}) {
  emit({ check: name, pass, ...details });
  if (!pass && current) failures++;
}
function command(executable, args, options = {}) {
  const result = spawnSync(executable, args, { encoding: 'utf8', timeout: 120000, ...options });
  if (result.error) throw result.error;
  return result;
}
function cli(args) {
  const result = command(process.execPath, ['bin/hackamore.mjs', ...args]);
  let json;
  if (result.stdout.trim().startsWith('{')) json = JSON.parse(result.stdout);
  return { code: result.status, json, out: result.stdout, err: result.stderr };
}
const action = (name, input) => cli(['do', name, JSON.stringify(input), '--app', 'TextEdit', '--why', 'isolated release verification']);
const key = (value) => action('press_key', { key: value });
const read = () => {
  const result = cli(['ls', 'TextEdit']);
  const area = result.json?.state?.elements?.find((element) => element.role === 'textarea');
  if (result.code !== 0 || !area) throw new Error(`TextEdit read failed: ${result.json?.error?.code ?? result.code}`);
  return area.value ?? '';
};
function grant(client, type) {
  const now = Math.floor(Date.now() / 1000);
  for (const db of ['/Library/Application Support/com.apple.TCC/TCC.db', path.join(process.env.HOME, 'Library/Application Support/com.apple.TCC/TCC.db')]) {
    if (!fs.existsSync(db)) continue;
    const sql = `INSERT OR REPLACE INTO access (service,client,client_type,auth_value,auth_reason,auth_version,flags,last_modified) VALUES ('kTCCServiceAccessibility','${client.replaceAll("'", "''")}',${type},2,4,1,0,${now});`;
    const result = command('sudo', ['sqlite3', db, sql]);
    if (result.status !== 0) throw new Error('Cannot grant Accessibility on the isolated runner');
  }
}
emit({ sha: process.env.SHA, node: process.version });
const first = cli(['doctor']);
check('first doctor announces compilation on stderr', /build/i.test(first.err), { exit: first.code, announcement: /build/i.test(first.err) });
grant(fs.realpathSync(process.execPath), 1);
for (const shell of ['/bin/bash', '/bin/sh', '/bin/zsh']) grant(shell, 1);
const cacheFiles = fs.readdirSync(process.env.HACKAMORE_CACHE, { recursive: true });
const engine = cacheFiles.map((file) => path.join(process.env.HACKAMORE_CACHE, file)).find((file) => fs.statSync(file).isFile() && /^ax-engine-[0-9a-f]+$/.test(path.basename(file)));
if (!engine) throw new Error('First doctor did not produce the engine');
grant(engine, 1);
const direct = cli(['doctor']);
check('direct CLI grant is available before installing agent', direct.json?.accessibility === true, { accessibility: direct.json?.accessibility });
const linked = command('npm', ['link', '--quiet']);
check('README npm link supplies the command', linked.status === 0 && command('/bin/bash', ['-c', 'command -v hackamore >/dev/null']).status === 0,
  { documented: fs.readFileSync('README.md', 'utf8').includes('npm link') });
const version = cli(['--version']);
check('version identifies released copy', version.out.trim() === process.env.TAG.slice(1), { reported: version.out.trim() });
const manifest = JSON.parse(fs.readFileSync('dist/ouro-reins-agent.json', 'utf8'));
check('downloaded agent manifest matches release', String(manifest.version) === process.env.TAG.slice(1), { version: manifest.version });
const installed = cli(['agent', 'install', '--from', 'dist']);
check('released agent installs without its grant', installed.json?.ax === false, { exit: installed.code, ax: installed.json?.ax, version: installed.json?.version });
const doctor = cli(['doctor']);
check('doctor reports the installed agent missing its grant', doctor.json?.ok === false && doctor.json?.accessibility === false && doctor.json?.next?.length > 0,
  { ok: doctor.json?.ok, accessibility: doctor.json?.accessibility, hasNext: Boolean(doctor.json?.next?.length) });
const app = path.join(process.env.HOME, 'Applications/Ouro Reins Agent.app');
if (!fs.existsSync(app)) throw new Error('Release agent did not install');
const bundle = command('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier', path.join(app, 'Contents/Info.plist')]).stdout.trim();
grant(bundle, 0);
command('launchctl', ['kickstart', '-k', `gui/${process.getuid()}/bot.ouro.reins.agent`]);
await sleep(3000);
const granted = cli(['doctor']);
check('doctor agrees after granting the release agent', granted.json?.ok === true && granted.json?.accessibility === true,
  { ok: granted.json?.ok, accessibility: granted.json?.accessibility });
const gate = cli(['gate', 'wait', '--max-min', '5']);
if (gate.code !== 0) throw new Error('Isolated runner did not become idle');

let serial = 0;
async function note(text) {
  const file = path.join(process.env.RUNNER_TEMP, `consumer-note-${serial++}.txt`);
  fs.writeFileSync(file, text);
  if (command('open', ['-a', 'TextEdit', file]).status !== 0) throw new Error('Cannot open throwaway TextEdit document');
  await sleep(1800);
  const value = read();
  return value;
}
await note('warmup');
for (const [name, value] of [
  ['middle', 'Shopping list\nmilk'], ['leading', '\nShopping list\nmilk'],
  ['trailing', 'Shopping list\nmilk\n'], ['only newline', '\n'],
  ['many lines', 'Shopping list\n\nmilk\n\n\nend\n'], ['plain', 'milk and eggs'],
]) {
  const immediate = await note(value);
  await sleep(2000);
  const later = read();
  check(`line breaks: ${name}`, immediate === value && later === value, { expected: value, immediate, later });
}
await note('milk');
key('cmd+a');
const typed = action('type_text', { text: 'Shopping list\nmilk\n' });
const typedNow = read();
await sleep(2000);
const typedLater = read();
check('typed multiline text survives immediate and delayed readback', typedNow === 'Shopping list\nmilk\n' && typedLater === typedNow,
  { actionOk: typed.json?.ok, immediate: typedNow, later: typedLater });
await note('milk');
key('cmd+a');
command('pbcopy', [], { input: 'Shopping list\nmilk\n' });
const pasted = key('cmd+v');
const pastedNow = read();
await sleep(2000);
check('pasted multiline text survives readback', pastedNow === 'Shopping list\nmilk\n' && read() === pastedNow, { actionOk: pasted.json?.ok, immediate: pastedNow });
key('cmd+a');
key('cmd+x');
const cutNow = read();
await sleep(2000);
check('cut removes multiline text', cutNow === '' && read() === '', { immediate: cutNow });
key('cmd+z');
const undoNow = read();
await sleep(2000);
check('undo restores multiline text', undoNow === 'Shopping list\nmilk\n' && read() === undoNow, { immediate: undoNow });

for (const combo of ['cmd+down', 'shift+right', 'alt+right', 'ctrl+e', 'cmd+a', 'cmd+shift+right']) {
  let passed = 0;
  const observations = [];
  for (const delay of [0, 2000]) {
    for (let repeat = 0; repeat < 3; repeat++) {
      await note('milk');
      key('cmd+down');
      key('right');
      const before = key(combo);
      if (delay) await sleep(delay);
      const result = action('type_text', { text: ' eggs' });
      const immediate = read();
      await sleep(1000);
      const later = read();
      const expected = combo === 'cmd+a' ? ' eggs' : 'milk eggs';
      const pass = immediate === expected && later === expected;
      if (pass) passed++;
      observations.push({ delay, repeat, keyOk: before.json?.ok, actionOk: result.json?.ok, immediate, later, pass });
    }
  }
  check(`keyboard delivery after ${combo}`, passed === 6, { passed, attempts: 6, observations });
}
const removed = cli(['agent', 'uninstall']);
const status = cli(['agent', 'status']);
const plist = path.join(process.env.HOME, 'Library/LaunchAgents/bot.ouro.reins.agent.plist');
check('uninstall removes app and launch job and status agrees', removed.code === 0 && !fs.existsSync(app) && !fs.existsSync(plist) && !status.json?.installed && status.json?.running === false,
  { exit: removed.code, appExists: fs.existsSync(app), plistExists: fs.existsSync(plist), installed: status.json?.installed, running: status.json?.running });
emit({ summary: { failures, baseline: !current } });
process.exitCode = failures ? 1 : 0;
