import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

function cmd(bin, args, env = process.env) {
  const r = spawnSync(bin, args, { env, encoding: 'utf8', timeout: 120000 });
  if (r.error) throw r.error;
  return r;
}
function cli(args, env = process.env) {
  const r = cmd(process.execPath, ['bin/hackamore.mjs', ...args], env);
  return { code: r.status, json: JSON.parse(r.stdout), err: r.stderr };
}
const emit = (record) => console.log(JSON.stringify({ tag: process.env.TAG, sha: process.env.SHA, ...record }));
await import(pathToFileURL(path.resolve('src/ts-hook.mjs')));
const ax = await import(pathToFileURL(path.resolve('src/ax.mjs')));
const engine = await ax.engineBin();
for (const client of [engine, fs.realpathSync(process.execPath), '/bin/bash', '/bin/sh', '/bin/zsh']) {
  for (const db of ['/Library/Application Support/com.apple.TCC/TCC.db', path.join(process.env.HOME, 'Library/Application Support/com.apple.TCC/TCC.db')]) {
    if (!fs.existsSync(db)) continue;
    const sql = `INSERT OR REPLACE INTO access (service,client,client_type,auth_value,auth_reason,auth_version,flags,last_modified) VALUES ('kTCCServiceAccessibility','${client.replaceAll("'", "''")}',1,2,4,1,0,${Math.floor(Date.now() / 1000)});`;
    if (cmd('sudo', ['sqlite3', db, sql]).status !== 0) throw new Error('Grant on isolated runner failed');
  }
}
const note = path.join(process.env.RUNNER_TEMP, 'trust-only-target.txt');
fs.writeFileSync(note, 'Throwaway engine-failure sentinel');
if (cmd('open', ['-a', 'TextEdit', note]).status !== 0) throw new Error('Cannot open test document');
await new Promise((resolve) => setTimeout(resolve, 2000));
const before = cli(['ls', 'TextEdit']);
if (before.code !== 0 || !before.json.state?.elements?.some((e) => e.role === 'textarea')) throw new Error('Known-open target could not be read before fault');
emit({ case: 'known-open target before fault', result: before });
const home = path.join(process.env.RUNNER_TEMP, 'trust-only-home');
fs.mkdirSync(home);
fs.writeFileSync(path.join(home, ax.XRAY_MARKER), 'isolated release proof');
const trace = path.join(home, 'requests.jsonl');
const proxy = path.join(home, 'trust-only.cjs');
fs.writeFileSync(proxy, `#!${process.execPath}
const fs=require('node:fs'), {spawn}=require('node:child_process');
const child=spawn(${JSON.stringify(engine)},[],{stdio:['pipe','pipe','inherit']});
child.stdout.pipe(process.stdout);
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const request=JSON.parse(line);
 fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify({op:request.op,forwarded:request.op==='trust'})+'\\n');
 if(request.op==='trust') child.stdin.write(line+'\\n');
 else child.kill('SIGSTOP');
});
process.on('SIGTERM',()=>{child.kill('SIGCONT');child.kill('SIGTERM');process.exit();});
`, { mode: 0o755 });
const env = { ...process.env, HOME: home, HACKAMORE_CACHE: path.join(home, 'cache'), HACKAMORE_GATE_STATE: path.join(home, 'gate.json'), HACKAMORE_ENGINE_STUB: proxy };
for (const args of [
  ['ls', 'TextEdit'],
  ['do', 'type_text', '{"text":"must not reach document"}', '--app', 'TextEdit'],
  ['batch', '[{"action":"type_text","input":{"text":"must not reach document"}}]', '--app', 'TextEdit'],
]) emit({ case: 'trust answers then nothing', operation: args[0], result: cli(args, env) });
emit({ case: 'actual proxy request trace', requests: fs.readFileSync(trace, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) });
emit({ case: 'target after fault', result: cli(['ls', 'TextEdit']) });
emit({ complete: true });
