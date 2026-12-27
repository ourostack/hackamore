// Shared by the two #1150 probes. Never merged. For a throwaway GitHub Mac only: it deletes the installed agent.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
if (!process.env.GITHUB_ACTIONS) throw new Error('only on a GitHub-hosted Mac');
export const ID = 'bot.ouro.reins.agent';
export const GUI = `gui/${process.getuid()}`;
export const APP = path.join(os.homedir(), 'Applications/Ouro Reins Agent.app');
export const PLIST = path.join(os.homedir(), `Library/LaunchAgents/${ID}.plist`);
export const NEW_SOCK = path.join(os.homedir(), 'Library/Caches/hackamore/agent.sock');
export const OLD_SOCK = path.join(os.homedir(), 'Library/Caches/mac-ui/reins-agent.sock');
export const LATEST = JSON.parse(fs.readFileSync('latest.json', 'utf8')).version;
export const OLD = JSON.parse(fs.readFileSync('rel473/ouro-reins-agent.json', 'utf8')).version;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const sh = (c, a, o = {}) => spawnSync(c, a, { encoding: 'utf8', timeout: 240000, ...o });
export const t0 = Date.now();
export const at = () => Math.round((Date.now() - t0) / 1000);
export const out = (o) => console.log('RESULT ' + JSON.stringify({ s: at(), ...o }));
export const version = () => { const r = sh('/usr/bin/plutil', ['-extract', 'CFBundleVersion', 'raw', path.join(APP, 'Contents/Info.plist')]); return r.status === 0 ? r.stdout.trim() : null; };
export const pid = () => { const m = /\bpid = (\d+)/.exec(sh('/bin/launchctl', ['print', `${GUI}/${ID}`]).stdout || ''); return m ? Number(m[1]) : null; };
export const plistSock = () => { const r = sh('/usr/bin/plutil', ['-extract', 'ProgramArguments.2', 'raw', PLIST]); return r.status !== 0 ? null : r.stdout.trim() === OLD_SOCK ? 'older path' : r.stdout.trim() === NEW_SOCK ? 'current path' : r.stdout.trim(); };
// One request on a connection of its own, straight to the socket: what the agent really answers, whatever a command says.
export const ask = (sock, op = 'trust', ms = 4000) => new Promise((res) => {
  const c = net.createConnection(sock); let b = ''; const t = setTimeout(() => { c.destroy(); res({ ok: false, error: 'timeout' }); }, ms);
  const end = (x) => { clearTimeout(t); c.destroy(); res(x); };
  c.on('error', (e) => end({ ok: false, error: e.code })); c.on('connect', () => c.write(JSON.stringify({ id: 1, op }) + '\n'));
  c.on('data', (d) => { b += d; const i = b.indexOf('\n'); if (i >= 0) try { end(JSON.parse(b.slice(0, i))); } catch { end({ ok: false, error: 'unreadable' }); } });
});
const brief = (r) => (r.ok ? { ok: true, ax: r.ax } : { ok: false, error: r.error });
export async function state() { return { version: version(), is: version() === LATEST ? 'LATEST' : version() === OLD ? 'OLD' : 'other', pid: pid(), listens_on: plistSock(), older_path: brief(await ask(OLD_SOCK)), current_path: brief(await ask(NEW_SOCK)) }; }
export function grant(on = true) {
  const db = '/Library/Application Support/com.apple.TCC/TCC.db';
  if (!on) sh('sudo', ['sqlite3', db, `DELETE FROM access WHERE client='${ID}';`]);
  else {
    const req = String(sh('/usr/bin/codesign', ['-d', '-r-', APP]).stdout).replace(/^designated => /m, '').trim();
    fs.writeFileSync('/tmp/req.txt', req); sh('/usr/bin/csreq', ['-r', '/tmp/req.txt', '-b', '/tmp/req.bin']);
    const hex = fs.readFileSync('/tmp/req.bin').toString('hex');
    const r = sh('sudo', ['sqlite3', db, `INSERT OR REPLACE INTO access (service,client,client_type,auth_value,auth_reason,auth_version,csreq,indirect_object_identifier) VALUES ('kTCCServiceAccessibility','${ID}',0,2,4,1,X'${hex}','UNUSED');`]);
    if (r.status !== 0) console.log('grant: ' + r.stderr);
  }
  sh('sudo', ['killall', 'tccd']);
}
export function wipe() {
  sh('/bin/launchctl', ['bootout', `${GUI}/${ID}`]);
  for (const p of [APP, PLIST, path.join(os.homedir(), 'Library/Caches/hackamore'), path.join(os.homedir(), 'Library/Caches/mac-ui')]) fs.rmSync(p, { recursive: true, force: true });
  for (const f of fs.readdirSync(path.dirname(APP), { withFileTypes: true }).filter((f) => /Reins/.test(f.name))) fs.rmSync(path.join(path.dirname(APP), f.name), { recursive: true, force: true });
}
// An agent as somebody has it from before: installed by the older release's own command, granted, on either socket path.
export async function oldAgent({ legacy = false, granted = true } = {}) {
  fs.mkdirSync(path.dirname(APP), { recursive: true }); wipe(); await sleep(1500);
  const r = sh('node', ['hk473/bin/hackamore.mjs', 'agent', 'install', '--from', path.resolve('rel473')]);
  if (version() !== OLD) throw new Error('old agent not installed: ' + r.stdout + r.stderr);
  grant(granted);
  if (legacy) {
    sh('/bin/launchctl', ['bootout', `${GUI}/${ID}`]); await sleep(1500); fs.rmSync(NEW_SOCK, { force: true });
    fs.mkdirSync(path.dirname(OLD_SOCK), { recursive: true });
    sh('/usr/bin/plutil', ['-replace', 'ProgramArguments.2', '-string', OLD_SOCK, PLIST]);
    for (let i = 0; i < 6; i++) { if (sh('/bin/launchctl', ['bootstrap', GUI, PLIST]).status === 0) break; await sleep(1000); }
  } else sh('/bin/launchctl', ['kickstart', '-k', `${GUI}/${ID}`]);
  await sleep(4000);
  const s = await state(); const a = legacy ? s.older_path : s.current_path;
  if (!a.ok || a.ax !== granted) throw new Error('old agent not as asked: ' + JSON.stringify(s));
  return s;
}
export async function until(f, ms, every = 1000) { const e = Date.now() + ms; while (Date.now() < e) { if (await f()) return true; await sleep(every); } return false; }
// Somebody using the agent: `hackamore ls Finder` from a checkout, again and again.
export function user(checkout, everyMs) {
  const u = { ran: 0, failed: [], on: true };
  u.done = (async () => { while (u.on) { await new Promise((res) => { let o = ''; const p = spawn('node', [`${checkout}/bin/hackamore.mjs`, 'ls', 'Finder', '--json']); p.stdout.on('data', (d) => { o += d; }); p.stderr.on('data', (d) => { o += d; }); p.on('exit', (c) => { u.ran++; if (c !== 0) u.failed.push({ s: at(), said: o.slice(0, 200) }); res(); }); }); await sleep(everyMs); } })();
  u.stop = async () => { u.on = false; await u.done; return { uses: u.ran, failed: u.failed.length, first_failure: u.failed[0] || null }; };
  return u;
}
export async function scenario(name, f) { try { out({ scenario: name, ...(await f()) }); } catch (e) { out({ scenario: name, PROBE_ERROR: String(e.stack || e).slice(0, 500) }); } }
