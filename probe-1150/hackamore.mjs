// Tries hackamore#1146 with one release's checkout in hk/. Never merged. node hackamore.mjs <tag>
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sh, sleep, out, oldAgent, state, version, pid, until, user, scenario, grant, wipe, ask, GUI, ID, APP, PLIST, OLD, LATEST, NEW_SOCK, OLD_SOCK } from './lib.mjs';
const tag = process.argv[2]; const HK = path.resolve('hk/bin/hackamore.mjs');
const hk = (...a) => { const t = Date.now(); const r = sh(process.execPath, [HK, ...a]); return { exit: r.status, secs: Math.round((Date.now() - t) / 1000), said: (r.stdout + r.stderr).trim().replaceAll(os.hostname(), '<mac>').slice(0, 700) }; };
const hkBg = (...a) => new Promise((res) => { let o = ''; const t = Date.now(); const p = spawn(process.execPath, [HK, ...a]); p.stdout.on('data', (d) => { o += d; }); p.stderr.on('data', (d) => { o += d; }); p.on('exit', (c) => res({ exit: c, secs: Math.round((Date.now() - t) / 1000), said: o.trim().replaceAll(os.hostname(), '<mac>').slice(0, 700) })); });
const idle = ['agent', 'install', '--when-idle'];
out({ tag, checkout: sh('git', ['-C', 'hk', 'describe', '--tags', '--always']).stdout.trim(), old: OLD, latest: LATEST });
sh('open', ['-a', 'Finder', os.homedir()]);

await scenario('1 what status says on an old agent', async () => { const before = await oldAgent(); return { before, plain: hk('agent', 'status'), json: hk('agent', 'status', '--json') }; });

await scenario('2 report: older socket path, nobody asks, a scheduled job every minute', async () => {
  const before = await oldAgent({ legacy: true });
  const label = 'test.reins.update'; const file = path.join(os.homedir(), `Library/LaunchAgents/${label}.plist`); const log = path.resolve('job.log');
  fs.writeFileSync(file, `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>${process.execPath}</string><string>${HK}</string><string>agent</string><string>install</string><string>--when-idle</string></array><key>StartInterval</key><integer>60</integer><key>RunAtLoad</key><true/><key>StandardOutPath</key><string>${log}</string><key>StandardErrorPath</key><string>${log}</string></dict></plist>`);
  sh('/bin/launchctl', ['bootstrap', GUI, file]); const t = Date.now();
  const moved = await until(() => version() === LATEST, 240000); const secs = Math.round((Date.now() - t) / 1000);
  await sleep(8000); const after = await state(); await sleep(150000); const later = await state();
  sh('/bin/launchctl', ['bootout', `${GUI}/${label}`]); fs.rmSync(file);
  return { before, moved, secs, after, two_more_runs_later_same_process: later.pid === after.pid, later, older_client: sh('node', ['hk473/bin/hackamore.mjs', 'ls', 'Finder']).status, job_said: fs.readFileSync(log, 'utf8').replaceAll(os.hostname(), '<mac>').slice(0, 1500), status: hk('agent', 'status', '--json') };
});

for (let i = 1; i <= 3; i++) await scenario(`3 current socket path, run once (${i} of 3)`, async () => { const before = await oldAgent(); const r = hk(...idle); await sleep(1000); const after = await state(); return { before, r, after, again: hk(...idle), same_process: pid() === after.pid }; });

for (const every of [2000, 10000, 20000]) await scenario(`4 old agent in use, ls Finder every ${every / 1000} s`, async () => {
  const before = await oldAgent(); const u = user('hk473', every); await sleep(3000);
  const r1 = await hkBg(...idle); const mid = await state(); const r2 = await hkBg(...idle); const mid2 = await state(); const use = await u.stop();
  await sleep(1000); const r3 = hk(...idle); return { r1, r2, untouched: mid2.pid === before.pid, mid: mid.is, use, once_idle: r3, after: await state() };
});

await scenario('5 a session left open across the update', async () => {
  await oldAgent(); const { SocketEngine } = await import(path.resolve('hk473/src/ax.mjs')); const e = new SocketEngine(NEW_SOCK);
  const b = await e.req('windows', {}, 5000); const r = await hkBg(...idle); const asks = [];
  for (let i = 0; i < 3; i++) { const a = await e.req('windows', {}, 5000); asks.push({ ok: a.ok, error: a.error }); await sleep(500); }
  e.stop(); return { before_ok: b.ok, r, after: (await state()).is, asks_after: asks };
});

// The newest agent as the installed one: what the next release will meet. An older signed release stands in for the next one.
await scenario('6 newest agent in use, another build offered', async () => {
  await oldAgent(); const first = hk('agent', 'install', '--force'); await sleep(2000); const start = await state(); const other = path.resolve('rel474'); const res = [];
  for (const every of [2000, 10000, 20000]) { const u = user('hk', every); await sleep(3000); const r = await hkBg(...idle, '--from', other); res.push({ every_s: every / 1000, r, same_process: pid() === start.pid, use: await u.stop() }); }
  await sleep(35000); return { first, start, res, once_idle: hk(...idle, '--from', other), after: await state() };
});

await scenario('7 no Accessibility grant yet', async () => { const before = await oldAgent({ granted: false }); return { before, r: hk(...idle), after: await state() }; });
await scenario('8 agent stopped (unloaded), app still here', async () => { await oldAgent(); sh('/bin/launchctl', ['bootout', `${GUI}/${ID}`]); await sleep(1500); return { before: await state(), r: hk(...idle), after: await state() }; });
await scenario('9 agent app gone, its job still here', async () => { await oldAgent(); fs.rmSync(APP, { recursive: true }); sh('/bin/launchctl', ['kickstart', '-k', `${GUI}/${ID}`]); await sleep(2000); return { before: await state(), r: hk(...idle), after: await state() }; });
await scenario('10 agent hung', async () => { await oldAgent(); const p = pid(); process.kill(p, 'SIGSTOP'); const r = hk(...idle); const mid = { is: version(), same: pid() === p }; process.kill(p, 'SIGCONT'); await sleep(1000); return { r, mid, let_go: hk(...idle), after: await state() }; });
await scenario('11 no agent on this Mac', async () => { wipe(); await sleep(1000); return { r: hk(...idle), app: fs.existsSync(APP), job: fs.existsSync(PLIST) }; });
await scenario('12 GitHub out of reach, then back', async () => {
  const before = await oldAgent(); sh('sudo', ['sh', '-c', 'cp /etc/hosts /tmp/hosts.bak; echo "127.0.0.1 github.com" >> /etc/hosts; echo "::1 github.com" >> /etc/hosts; dscacheutil -flushcache; killall -HUP mDNSResponder']); await sleep(2000);
  const off = hk(...idle); const mid = await state(); const status = hk('agent', 'status', '--json');
  sh('sudo', ['sh', '-c', 'cp /tmp/hosts.bak /etc/hosts; dscacheutil -flushcache; killall -HUP mDNSResponder']); await sleep(2000);
  return { off, status, untouched: mid.pid === before.pid, mid: mid.is, back: hk(...idle), after: await state() };
});
for (let i = 1; i <= 4; i++) await scenario(`13 the update killed part way (${i} of 4)`, async () => {
  await oldAgent({ legacy: i % 2 === 0 }); const ino = fs.statSync(APP).ino; const p = spawn(process.execPath, [HK, ...idle], { stdio: 'ignore' }); let gone = false; p.on('exit', () => { gone = true; });
  while (!gone) { let now = null; try { now = fs.statSync(APP).ino; } catch { /* moved away */ } if (now !== ino) break; await sleep(2); }
  if (i > 2) await sleep(60 * i); const ended_first = gone; p.kill('SIGKILL'); await sleep(1500); const cut = await state();
  const r = hk(...idle); return { ended_first, cut, next_run: r, after: await state() };
});
if (tag === 'v0.1.474') await scenario('14 the only way before: agent install by hand, older socket path', async () => { const before = await oldAgent({ legacy: true }); return { before, r: hk('agent', 'install'), after: await state() }; });
process.exit(0);
