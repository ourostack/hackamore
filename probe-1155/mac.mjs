// Real installs on a throwaway Mac while "latest" moves on. node mac.mjs <checkout> <files> <ca>
import { spawnSync } from 'node:child_process';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const [hk, files, ca] = process.argv.slice(2).map((x) => path.resolve(x)); const CA = fs.readFileSync(ca);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = (p) => new Promise((res, rej) => https.get({ host: '127.0.0.1', port: 443, path: p, servername: 'github.com', headers: { host: 'github.com' }, ca: CA }, (r) => { let o = ''; r.on('data', (b) => { o += b; }); r.on('end', () => res(o)); }).on('error', rej));
const hack = (...a) => { const r = spawnSync('node', [path.join(hk, 'bin/hackamore.mjs'), 'agent', ...a], { encoding: 'utf8', timeout: 240000, env: { ...process.env, NODE_EXTRA_CA_CERTS: ca } }); try { return JSON.parse(r.stdout.trim().split('\n').pop()); } catch { return { state: 'unreadable', why: (r.stdout + r.stderr).slice(0, 300) }; } };
const OLD = path.join(files, 'v0.1.474'); const A = 'v0.1.475', B = 'v0.1.476';
const APP = path.join(os.homedir(), 'Applications/Ouro Reins Agent.app');
const clear = () => { spawnSync('launchctl', ['bootout', 'gui/' + process.getuid() + '/bot.ouro.reins.agent']); fs.rmSync(APP, { recursive: true, force: true }); fs.rmSync(path.join(os.homedir(), 'Library/LaunchAgents/bot.ouro.reins.agent.plist'), { force: true }); fs.rmSync(path.join(os.homedir(), 'Library/Caches/hackamore'), { recursive: true, force: true }); };
const CASES = [
  ['nothing published during it (control)', 3, [B], {}, ['install'], true],
  ['published between the two downloads', 10, [A, B], {}, ['install'], true],
  ['the same, nothing installed before', 5, [A, B], {}, ['install'], false],
  ['the same, --when-idle', 5, [A, B], {}, ['install', '--when-idle'], true],
  ['GitHub answers with the new release, then the old one', 5, [B, A], {}, ['install'], true],
  ['two releases during it', 3, [A, B, 'v0.1.477'], {}, ['install'], true],
  ['the archive is missing', 2, [A], { gone: 1 }, ['install'], true],
  ['one release\'s files are replaced between the two downloads', 2, [A], { swapped: B }, ['install'], true],
];
for (const [name, n, tags, extra, cmd, had] of CASES) {
  const states = {}; let sample = null; let log = null; let kept = 0; let grant = 0;
  for (let i = 0; i < n; i++) {
    clear(); await sleep(1500);
    if (had) { const s = hack('install', '--from', OLD, '--force'); if (!s.ok) { console.log('SETUP', JSON.stringify(s)); } await sleep(1000); }
    await get('/_plan?' + new URLSearchParams({ tags: tags.join(','), ...extra }));
    const r = hack(...cmd); states[r.state] = (states[r.state] || 0) + 1; if (!sample || r.state !== 'installed') { sample = r; } if (!log) log = JSON.parse(await get('/_log'));
    const s = hack('status'); if (s.running) kept++; if (s.ax) grant++;
  }
  console.log('RESULT', JSON.stringify({ case: name, tries: n, states, agent_running_after: kept, grant_after: grant, sample: { state: sample.state, version: sample.version, from: sample.from, why: sample.why }, requests: log }));
}
