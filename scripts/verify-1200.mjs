import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const emit = (record) => console.log(JSON.stringify({ release: process.env.TAG, os: process.env.TEST_OS, ...record }));
function cmd(bin, args, options = {}) {
  const result = spawnSync(bin, args, { encoding: 'utf8', timeout: 120000, ...options });
  if (result.error) throw result.error;
  return result;
}
function cli(args, env = process.env) {
  const result = cmd(process.execPath, ['bin/hackamore.mjs', ...args], { env });
  const out = result.stdout.trim();
  return { code: result.status, json: out.startsWith('{') ? JSON.parse(out) : null, out, err: result.stderr };
}
function grant(client, type = 1) {
  for (const db of ['/Library/Application Support/com.apple.TCC/TCC.db', path.join(process.env.HOME, 'Library/Application Support/com.apple.TCC/TCC.db')]) {
    if (!fs.existsSync(db)) continue;
    const sql = `INSERT OR REPLACE INTO access (service,client,client_type,auth_value,auth_reason,auth_version,flags,last_modified) VALUES ('kTCCServiceAccessibility','${client.replaceAll("'", "''")}',${type},2,4,1,0,${Math.floor(Date.now() / 1000)});`;
    if (cmd('sudo', ['sqlite3', db, sql]).status !== 0) throw new Error('Isolated runner Accessibility grant failed');
  }
}
const why = ['--why', 'isolated release comparison'];
const click = (ref) => ({ action: 'click', input: { element: ref } });
const note = path.join(process.env.RUNNER_TEMP, 'target-verification.txt');
const original = 'Throwaway target sentinel';
function documentText() {
  const r = cli(['ls', 'TextEdit']);
  const area = r.json?.state?.elements?.find((e) => e.role === 'textarea');
  if (!area) throw new Error(`Cannot read throwaway TextEdit document: ${r.out}`);
  return area.value;
}
async function frontNote() {
  fs.writeFileSync(note, original);
  if (cmd('open', ['-a', 'TextEdit', note]).status !== 0) throw new Error('Cannot open throwaway document');
  await sleep(1800);
  cli(['do', 'activate', '--app', 'TextEdit', ...why]);
}
async function cases(route) {
  emit({ route, version: cli(['--version']).out });
  cmd('osascript', ['-e', 'tell application "Stickies" to quit']);
  await frontNote();
  emit({ route, case: 'front document before missing targets', value: documentText() });
  for (const target of ['Ntoes', 'Stickies']) {
    for (const [name, args] of [
      ['read', ['ls', target]],
      ['type', ['do', 'type_text', '{"text":"misdirected text"}', '--app', target, ...why]],
      ['batch', ['batch', '[{"action":"type_text","input":{"text":"misdirected batch"}}]', '--app', target, ...why]],
      ['activate', ['do', 'activate', '--app', target, ...why]],
    ]) {
      const result = cli(args);
      emit({ route, case: 'missing target', target, operation: name, result, frontValue: documentText() });
    }
    emit({ route, case: 'terminal missing target', target, result: cli(['ls', target, '--tty']) });
  }
  cmd('open', ['-a', 'Calculator']);
  await sleep(2000);
  const screen = cli(['ls', 'Calculator']);
  const buttons = screen.json?.state?.elements?.filter((e) => e.role === 'button');
  if (!buttons) throw new Error(`Cannot read Calculator: ${screen.out}`);
  const find = (re) => buttons.find((b) => re.test(String(b.label).trim()))?.ref;
  const refs = {
    clear: find(/^(all clear|clear|ac|c)$/i), three: find(/^(3|three)$/i),
    seven: find(/^(7|seven)$/i), six: find(/^(6|six)$/i),
    times: find(/^(multiply|times|×|\*)$/i), equals: find(/^(equals|=)$/i),
  };
  if (Object.values(refs).some((v) => !v)) throw new Error(`Calculator buttons missing: ${JSON.stringify(refs)}`);
  emit({ route, case: 'read typo suggests running app', result: cli(['ls', 'Calcluator']) });
  const reset = () => cli(['do', 'click', JSON.stringify({ element: refs.clear }), '--app', 'Calculator', ...why]);
  reset();
  const readme = fs.readFileSync('README.md', 'utf8');
  const printed = readme.match(/hackamore batch '([\s\S]*?)'([^\n]*)/);
  if (!printed) throw new Error('Cannot find printed Calculator batch');
  const printedArgs = ['batch', printed[1], ...(printed[2].includes('--app Calculator') ? ['--app', 'Calculator'] : []), ...why];
  emit({ route, case: 'exact printed Calculator batch', command: printed[0], result: cli(printedArgs), after: cli(['ls', 'Calculator']) });
  reset();
  emit({ route, case: 'visible 42 condition', result: cli(['batch', JSON.stringify([
    click(refs.seven), click(refs.times), click(refs.six),
    { ...click(refs.equals), until: { $contains: '42' }, timeout_ms: 1000 },
  ]), '--app', 'Calculator', ...why]) });
  emit({ route, case: 'unmet field guidance', result: cli(['batch', JSON.stringify([
    { ...click(refs.equals), until: { '@Edit field.value': '999999' }, timeout_ms: 100 },
  ]), '--app', 'Calculator', ...why]) });
  reset();
  emit({ route, case: 'prior read for diff', result: cli(['ls', 'Calculator']) });
  emit({ route, case: 'read then click with diff', result: cli(['do', 'click', JSON.stringify({ element: refs.three }), '--app', 'Calculator', '--diff', ...why]) });
  emit({ route, case: 'click without diff', result: cli(['do', 'click', JSON.stringify({ element: refs.three }), '--app', 'Calculator', ...why]) });
  emit({ route, case: 'unchanged read diff', first: cli(['ls', 'Calculator', '--diff']), second: cli(['ls', 'Calculator', '--diff']) });
  emit({ route, case: 'terminal diff', result: cli(['do', 'click', JSON.stringify({ element: refs.three }), '--app', 'Calculator', '--diff', '--tty', ...why]) });
  const cache = process.env.HACKAMORE_CACHE;
  const fresh = path.join(process.env.RUNNER_TEMP, `fresh-${route}`);
  fs.mkdirSync(fresh, { recursive: true });
  for (const file of fs.readdirSync(cache)) {
    if (/^ax-engine-[0-9a-f]+$/.test(file)) fs.copyFileSync(path.join(cache, file), path.join(fresh, file));
  }
  const env = { ...process.env, HACKAMORE_CACHE: fresh };
  emit({ route, case: 'no prior screen', result: cli(['ls', 'Calculator', '--diff'], env) });
  emit({ route, case: 'cross app diff isolation', textEdit: cli(['ls', 'TextEdit'], env), calculator: cli(['ls', 'Calculator', '--diff'], env) });
}

emit({ sha: process.env.SHA, actualSha: cmd('git', ['rev-parse', 'HEAD']).stdout.trim(), node: process.version, macOS: cmd('sw_vers', ['-productVersion']).stdout.trim() });
const first = cli(['doctor']);
emit({ case: 'first doctor', result: first });
for (const client of [fs.realpathSync(process.execPath), '/bin/bash', '/bin/sh', '/bin/zsh']) grant(client);
const files = fs.readdirSync(process.env.HACKAMORE_CACHE, { recursive: true });
const engine = files.map((f) => path.join(process.env.HACKAMORE_CACHE, f)).find((f) => /^ax-engine-[0-9a-f]+$/.test(path.basename(f)) && fs.statSync(f).isFile());
if (!engine) throw new Error('Doctor did not build release engine');
grant(engine);
emit({ case: 'direct doctor after grant', result: cli(['doctor']) });
const gate = cli(['gate', 'wait', '--max-min', '5']);
if (gate.code !== 0) throw new Error('Isolated Mac did not become idle');
await cases('locally compiled exact release');

await import(pathToFileURL(path.resolve('src/ts-hook.mjs')));
const ax = await import(pathToFileURL(path.resolve('src/ax.mjs')));
const faultHome = path.join(process.env.RUNNER_TEMP, 'interrupted-engine-home');
fs.mkdirSync(faultHome, { recursive: true });
fs.writeFileSync(path.join(faultHome, ax.XRAY_MARKER), 'isolated release verification');
const proxy = path.join(faultHome, 'interrupted-engine.cjs');
fs.writeFileSync(proxy, `#!${process.execPath}
const {spawn}=require('node:child_process');
const child=spawn(${JSON.stringify(engine)},[],{stdio:['pipe','pipe','inherit']});
child.stdout.pipe(process.stdout);
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const request=JSON.parse(line);
 if(request.op==='apps'){child.kill('SIGSTOP');process.stderr.write('FAULT: real engine stopped before app list\\n');}
 else child.stdin.write(line+'\\n');
});
process.on('SIGTERM',()=>{child.kill('SIGCONT');child.kill('SIGTERM');process.exit();});
`, { mode: 0o755 });
for (const args of [
  ['ls', 'TextEdit'],
  ['do', 'type_text', '{"text":"must not reach document"}', '--app', 'TextEdit', ...why],
  ['batch', '[{"action":"type_text","input":{"text":"must not reach document"}}]', '--app', 'TextEdit', ...why],
]) {
  emit({ case: 'real engine interrupted after trust', operation: args[0], result: cli(args, {
    ...process.env, HOME: faultHome, HACKAMORE_CACHE: path.join(faultHome, 'cache'),
    HACKAMORE_GATE_STATE: path.join(faultHome, 'gate.json'), HACKAMORE_ENGINE_STUB: proxy,
  }) });
}
const manifest = JSON.parse(fs.readFileSync('dist/ouro-reins-agent.json', 'utf8'));
emit({ case: 'signed release manifest', manifest });
emit({ case: 'signed agent install', result: cli(['agent', 'install', '--from', 'dist']) });
const app = path.join(process.env.HOME, 'Applications/Ouro Reins Agent.app');
if (fs.existsSync(app)) {
  const bundle = cmd('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier', path.join(app, 'Contents/Info.plist')]).stdout.trim();
  grant(bundle, 0);
  cmd('launchctl', ['kickstart', '-k', `gui/${process.getuid()}/bot.ouro.reins.agent`]);
  await sleep(3000);
  const status = cli(['agent', 'status']);
  emit({ case: 'signed agent after grant', result: status });
  if (status.json?.running === true && status.json?.ax === true) await cases('downloaded signed release agent');
  else {
    const log = path.join(process.env.HACKAMORE_CACHE, 'agent.log');
    emit({ case: 'signed agent cannot run', log: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').slice(-6000) : 'log absent' });
  }
}
emit({ case: 'agent cleanup', result: cli(['agent', 'uninstall']) });
emit({ complete: true });
