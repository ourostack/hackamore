// The engine as a resident agent (--socket): it runs for weeks and many sessions come and go, so what one request or one
// client costs has to be given back (ourostack/hackamore#600). Each test runs its own copy on its own socket.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const skip = process.platform !== 'darwin' ? 'macOS only' : false;
const REQUEST = '{"id":1,"op":"front"}\n';
let bin;

before(async () => {
  if (skip) return;
  const { engineBin } = await import(path.join(ROOT, 'src/ax.mjs'));
  bin = await engineBin({ cache: fs.mkdtempSync(path.join(os.tmpdir(), 'hackamore-resident-')) });
}, { timeout: 300000 });

async function until(what, check, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > end) assert.fail(`${what} did not happen in ${ms} ms`);
    await sleep(100);
  }
}

async function agent() {
  // a Unix socket's path has room for 104 bytes, so not under the long temporary folder
  const sock = path.join(fs.mkdtempSync('/tmp/hackamore-'), 'a.sock');
  const p = spawn(bin, ['--socket', sock], { stdio: 'ignore' });
  let ended = null;
  p.on('exit', (code, signal) => { ended = signal || `exit ${code}`; });
  try {
    await until('the agent answering', async () => { const c = await connect(sock).catch(() => null); c?.destroy(); return c; });
  } catch (e) { p.kill('SIGKILL'); throw e; } // a child left running would keep the test file from ending
  return { sock, pid: p.pid, ended: () => ended, stop: () => p.kill('SIGKILL') };
}

function connect(sock) {
  return new Promise((resolve, reject) => {
    const c = net.connect(sock);
    c.once('connect', () => resolve(c));
    c.on('error', reject); // after connecting, an error only means the other end has gone
  });
}

function ask(c, request = REQUEST) {
  return new Promise((resolve, reject) => {
    let text = '';
    const read = (d) => { text += d; if (text.endsWith('\n')) { c.off('data', read); c.off('close', gone); resolve(JSON.parse(text)); } };
    const gone = () => reject(new Error('the agent closed the connection'));
    c.on('data', read);
    c.once('close', gone);
    c.write(request);
  });
}

const run = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch (e) { return e.stdout || ''; } };
const sockets = (a) => run('/usr/sbin/lsof', ['-a', '-U', '-p', String(a.pid)]).split('\n').filter((l) => l.includes(a.sock)).length;
// what the process itself holds, compressed and swapped memory included (rss leaves those out)
function megabytes(a) {
  const m = run('/usr/bin/footprint', ['-p', String(a.pid)]).match(/Footprint: ([\d.]+) (KB|MB|GB)/);
  assert.ok(m, 'footprint reports the agent');
  return Number(m[1]) * { KB: 1 / 1024, MB: 1, GB: 1024 }[m[2]];
}

test('a connection that stays open keeps no memory for the requests it has made', { skip, timeout: 120000 }, async () => {
  const a = await agent();
  try {
    const c = await connect(a.sock);
    for (let i = 0; i < 200; i++) await ask(c); // what the first requests load, they keep
    const start = megabytes(a);
    for (let i = 0; i < 2000; i++) await ask(c);
    const grew = megabytes(a) - start;
    c.destroy();
    assert.ok(grew < 8, `2,000 requests on one connection grew the agent by ${grew.toFixed(1)} MB`);
  } finally { a.stop(); }
});

test('clients that come and go leave no sockets behind', { skip, timeout: 120000 }, async () => {
  const a = await agent();
  try {
    const start = await until('only the listening socket left', () => sockets(a) === 1 && 1);
    const open = [];
    for (let i = 0; i < 100; i++) { const c = await connect(a.sock); await ask(c); open.push(c); }
    assert.equal(sockets(a), start + 100, 'each open client is one socket');
    for (const c of open) c.destroy();
    await until('every socket released', () => sockets(a) === start);
  } finally { a.stop(); }
});

test('a client that leaves before its reply does not end the agent', { skip, timeout: 120000 }, async () => {
  const a = await agent();
  try {
    for (let i = 0; i < 50 && !a.ended(); i++) {
      const c = await connect(a.sock).catch(() => null);
      if (!c) break;
      await new Promise((r) => c.write(REQUEST, r));
      c.destroy();
    }
    await sleep(500);
    assert.equal(a.ended(), null, 'the agent is still running');
    const c = await connect(a.sock);
    assert.equal((await ask(c)).ok, true);
    c.destroy();
    await until('every socket released', () => sockets(a) === 1);
  } finally { a.stop(); }
});

test('it says when a session last used it, and looking around is not use', { skip, timeout: 60000 }, async () => {
  const a = await agent();
  try {
    const c = await connect(a.sock);
    const send = (o) => ask(c, `${JSON.stringify({ id: 1, ...o })}\n`);
    for (const op of ['idle', 'front', 'apps', 'windows']) await send({ op });
    assert.equal((await send({ op: 'trust' })).used_ms_ago, null, 'a watcher that polls does not keep it busy');
    await send({ op: 'tree', pid: process.pid });
    const used = (await send({ op: 'trust' })).used_ms_ago;
    assert.ok(used >= 0 && used < 10000, `just used: ${used}`);
    c.destroy();
  } finally { a.stop(); }
});
