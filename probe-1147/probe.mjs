// Tries the installed Ouro Reins Agent from a release, for ourostack/hackamore#1147. Never merged.
// node probe.mjs <hackamore checkout> : results as JSON lines on stdout and in results.jsonl
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const HK = path.resolve(process.argv[2]);
const SOCK = path.join(os.homedir(), 'Library/Caches/hackamore/agent.sock');
const LABEL = 'gui/' + process.getuid() + '/bot.ouro.reins.agent';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sh = (c, a, o = {}) => spawnSync(c, a, { encoding: 'utf8', timeout: 60000, ...o });
const out = (o) => { const l = JSON.stringify(o); console.log(l); fs.appendFileSync('results.jsonl', l + '\n'); };
const agentPid = () => { const m = /\bpid = (\d+)/.exec(sh('launchctl', ['print', LABEL]).stdout || ''); return m ? Number(m[1]) : null; };
function mem(pid) {
  const t = sh('sudo', ['footprint', '-p', String(pid)]);
  const m = /Footprint: ([\d.]+) (KB|MB|GB)/.exec(t.stdout || '');
  const rss = Number((sh('ps', ['-o', 'rss=', '-p', String(pid)]).stdout || '').trim());
  const f = { KB: 1 / 1024, MB: 1, GB: 1024 };
  return { footprint_mb: m ? Number((Number(m[1]) * f[m[2]]).toFixed(1)) : null, rss_mb: Number((rss / 1024).toFixed(1)) };
}
const count = (t) => (t.stdout || '').split('\n').filter((l) => /unix/.test(l)).length;
const ownSockets = (pid) => count(sh('sudo', ['lsof', '-a', '-U', '-p', String(pid)]));
const reportSockets = (pid) => count(sh('sudo', ['lsof', '-U', '-p', String(pid)]));

class Client {
  constructor(input, output) { this.n = 0; this.wait = new Map(); this.w = output; readline.createInterface({ input }).on('line', (l) => { let j; try { j = JSON.parse(l); } catch { return; } const f = this.wait.get(j.id); if (f) { this.wait.delete(j.id); f(j); } }); }
  req(op, args = {}, ms = 20000) {
    const id = ++this.n;
    return new Promise((res) => { const t = setTimeout(() => { this.wait.delete(id); res({ ok: false, error: 'timeout' }); }, ms); this.wait.set(id, (j) => { clearTimeout(t); res(j); }); this.w.write(JSON.stringify({ id, op, ...args }) + '\n'); });
  }
}
function connect() { return new Promise((res, rej) => { const s = net.createConnection(SOCK); s.on('error', rej); s.once('connect', () => { s.removeListener('error', rej); s.on('error', () => {}); const c = new Client(s, s); c.s = s; c.closed = false; s.on('close', () => { c.closed = true; for (const f of c.wait.values()) f({ ok: false, error: 'closed' }); c.wait.clear(); }); res(c); }); }); }
async function fresh() {
  sh('launchctl', ['kickstart', '-k', LABEL]);
  for (let i = 0; i < 80; i++) { await sleep(250); try { const c = await connect(); const t = await c.req('trust', {}, 2000); c.s.destroy(); if (t.ok) { await sleep(500); return agentPid(); } } catch { /* not up yet */ } }
  throw new Error('agent did not come back');
}
async function guarded(name, f) { try { await f(); } catch (e) { out({ test: name, error: String(e.stack || e).slice(0, 400) }); } }

const finder = Number((sh('pgrep', ['-x', 'Finder']).stdout || '').trim().split('\n')[0]);
const OPS = {
  trust: ['trust', {}],
  apps: ['apps', {}],
  windows: ['windows', {}],
  tree: ['tree', { pid: finder, menus: true }],
  unknown: ['no-such-op', {}],
};
async function many(c, op, args, n) { let bad = 0; let ex = null; for (let i = 0; i < n; i++) { const r = await c.req(op, args); if (!r.ok) { bad++; ex = r.error; if (r.error === 'closed') break; } } return { not_ok: bad, last_error: ex }; }

// 1. The report: one connection stays open and keeps asking. One row per kind of request, and three repeats of `trust`.
for (const [name, n] of [['trust', 5000], ['trust', 5000], ['trust', 5000], ['apps', 5000], ['windows', 5000], ['tree', 1500], ['unknown', 5000]]) await guarded('open-' + name, async () => {
  const pid = await fresh(); const c = await connect(); await c.req(...OPS[name]);
  const start = mem(pid); const r = await many(c, ...OPS[name], n);
  const end = mem(pid); c.s.destroy(); await sleep(1500);
  out({ test: 'one open connection', op: name, requests: n, ...r, start, end, after_client_left: mem(pid), same_process: agentPid() === pid });
});

// 2. A long mixed session: does it level off or keep climbing?
await guarded('long', async () => {
  const pid = await fresh(); const c = await connect(); const pts = [mem(pid).footprint_mb]; let bad = 0;
  for (let k = 0; k < 6; k++) { for (const [op, n] of [['trust', 2500], ['windows', 2000], ['tree', 300], ['apps', 200]]) bad += (await many(c, ...OPS[op], n)).not_ok; pts.push(mem(pid).footprint_mb); }
  await sleep(10000); out({ test: 'long mixed session, still open', requests: 30000, not_ok: bad, footprint_mb_every_5000: pts, after_10s_idle: mem(pid).footprint_mb, own_sockets: ownSockets(pid), same_process: agentPid() === pid }); c.s.destroy();
});

// 3. Many sessions at once, each staying open.
await guarded('eight', async () => {
  const pid = await fresh(); const start = mem(pid); const cs = await Promise.all(Array.from({ length: 8 }, connect));
  const r = await Promise.all(cs.map((c) => many(c, ...OPS.trust, 2000)));
  const end = mem(pid); const during = ownSockets(pid); cs.forEach((c) => c.s.destroy()); await sleep(1500);
  out({ test: 'eight open connections', requests: 16000, not_ok: r.reduce((a, x) => a + x.not_ok, 0), start, end, own_sockets_during: during, own_sockets_after: ownSockets(pid), same_process: agentPid() === pid });
});

// 4. Requests sent without waiting for replies, and blank and broken lines.
await guarded('odd-lines', async () => {
  const pid = await fresh(); const c = await connect(); await c.req('trust'); const start = mem(pid);
  for (let k = 0; k < 20; k++) await Promise.all(Array.from({ length: 250 }, () => c.req('trust')));
  const burst = mem(pid);
  for (let i = 0; i < 5000; i++) c.s.write(i % 2 ? '\n' : 'not json\n');
  const r = await c.req('trust', {}, 60000);
  out({ test: 'pipelined 5000, then 5000 blank or broken lines', start, burst, end: mem(pid), still_answers: r.ok, same_process: agentPid() === pid }); c.s.destroy();
});

// 5. Reading text from a picture: the one kind of request that runs elsewhere in the engine.
await guarded('ocr', async () => {
  const pic = path.resolve('shot.png'); const shot = sh('screencapture', ['-x', pic]);
  if (!fs.existsSync(pic)) return out({ test: 'ocr', skipped: shot.stderr });
  const pid = await fresh(); const c = await connect(); const pts = [mem(pid).footprint_mb]; let bad = 0;
  for (let k = 0; k < 15; k++) { for (let i = 0; i < 100; i++) if (!(await c.req('ocr', { file: pic, fast: true }, 60000)).ok) bad++; pts.push(mem(pid).footprint_mb); }
  c.s.destroy(); out({ test: 'ocr on one open connection', requests: 1500, not_ok: bad, footprint_mb_every_100: pts, same_process: agentPid() === pid });
});

// 6. Clients that come and go: the report's socket count, counted both ways.
await guarded('come-and-go', async () => {
  const pid = await fresh(); const start = mem(pid); const s0 = ownSockets(pid); let bad = 0;
  for (let i = 0; i < 2500; i++) { const c = await connect(); if (!(await c.req('trust')).ok) bad++; c.s.end(); }
  await sleep(2000);
  out({ test: '2500 clients come and go', not_ok: bad, start, end: mem(pid), own_sockets_before: s0, own_sockets_after: ownSockets(pid), lines_from_the_reports_lsof: reportSockets(pid), same_process: agentPid() === pid });
});

// 7. A client that leaves before its reply, with another session connected at the time.
for (const [name, op, sent] of [['tree', 'tree', 1], ['trust, 20 sent at once', 'trust', 20]]) await guarded('leave-early', async () => {
  let died = 0, bystander = 0; const N = 20; let pid = await fresh(); const first = pid;
  for (let i = 0; i < N; i++) {
    const by = await connect(); await by.req('trust');
    const c = await connect(); let line = ''; for (let k = 0; k < sent; k++) line += JSON.stringify({ id: k, op: OPS[op][0], ...OPS[op][1] }) + '\n';
    await new Promise((r) => c.s.write(line, r)); c.s.destroy(); await sleep(300);
    const r = await by.req('trust', {}, 5000); if (!r.ok) bystander++; by.s.destroy();
    if (agentPid() !== pid) { died++; pid = await fresh(); }
  }
  await sleep(1000);
  out({ test: 'client leaves before its reply', request: name, tries: N, agent_ended: died, other_session_cut_off: bystander, own_sockets_after: ownSockets(pid), never_restarted: pid === first });
});

// 8. The same through the real command: `hackamore ls Finder`, and the command killed partway.
await guarded('cli', async () => {
  let pid = await fresh(); let ok = 0; let sample = null;
  for (let i = 0; i < 10; i++) { const r = sh('node', [path.join(HK, 'bin/hackamore.mjs'), 'ls', 'Finder']); if (r.status === 0) ok++; else sample = (r.stdout + r.stderr).slice(0, 300); }
  out({ test: 'hackamore ls Finder', tries: 10, ok, sample, same_process: agentPid() === pid });
  let died = 0; const N = 40;
  for (let i = 0; i < N; i++) { const p = spawn('node', [path.join(HK, 'bin/hackamore.mjs'), 'ls', 'Finder'], { stdio: 'ignore' }); const gone = new Promise((r) => p.on('exit', r)); await sleep(60 + i * 10); p.kill('SIGKILL'); await gone; await sleep(200); if (agentPid() !== pid) { died++; pid = await fresh(); } }
  out({ test: 'hackamore ls Finder killed partway (60 to 450 ms in)', tries: N, agent_ended: died });
});

// 9. No agent installed: the engine hackamore builds and runs as its own child.
await guarded('child', async () => {
  const { engineBin } = await import(path.join(HK, 'src/ax.mjs')); const bin = await engineBin();
  const p = spawn(bin, [], { stdio: ['pipe', 'pipe', 'ignore'] }); const c = new Client(p.stdout, p.stdin); await c.req('trust');
  const pts = [mem(p.pid).footprint_mb]; let bad = 0;
  for (const op of ['trust', 'windows', 'trust']) { bad += (await many(c, ...OPS[op], 5000)).not_ok; pts.push(mem(p.pid).footprint_mb); }
  out({ test: 'engine as a child, no agent', requests: 15000, not_ok: bad, footprint_mb_every_5000: pts }); p.stdin.end();
});
process.exit(0);
