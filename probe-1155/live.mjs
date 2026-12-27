// Runs a release's own `agent install --force` over and over against the real GitHub while a release is published (#1155).
// On Linux: the download and its check run for real, then it stops at the Mac-only steps. Never merged.
import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
const HK = path.resolve(process.argv[2]); const LOOPS = 4; const AFTER = 300000; const MAX = 150 * 60000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const latest = async () => { try { const r = await fetch('https://github.com/ourostack/hackamore/releases/latest', { redirect: 'manual' }); return (r.headers.get('location') || '').split('/').pop() || null; } catch { return null; } };
const t0 = Date.now(); const first = await latest(); let changed = null; let stop = false; const counts = {}; const mixes = [];
console.log(new Date().toISOString(), 'latest is', first);
const key = (j) => j.state + (j.state === 'bad-signature' ? ' (files matched)' : '');
function once(k) { return new Promise((res) => { let o = ''; const p = spawn('node', [path.join(HK, 'bin/hackamore.mjs'), 'agent', 'install', '--force'], { env: { ...process.env, HACKAMORE_CACHE: path.join(os.tmpdir(), 'hk-cache-' + k) } }); p.stdout.on('data', (b) => { o += b; }); p.stderr.on('data', (b) => { o += b; }); p.on('close', () => { let j; try { j = JSON.parse(o.trim().split('\n').pop()); } catch { j = { state: 'unreadable', why: o.slice(0, 300) }; } res(j); }); }); }
async function loop(k) { while (!stop) { const at = new Date().toISOString(); const j = await once(k); const phase = changed ? 'after' : 'before'; const s = key(j); const n = phase + ': ' + s; counts[n] = (counts[n] || 0) + 1; if (counts[n] <= 2 || j.state === 'bad-download' || j.state === 'no-build') console.log(at, 'loop', k, phase, s, String(j.why || '').slice(0, 220)); if (j.state === 'bad-download') mixes.push(at); await sleep(2500); } }
const loops = Array.from({ length: LOOPS }, (_, k) => loop(k));
while (!stop) { const l = await latest(); if (!changed && l && l !== first) { changed = Date.now(); console.log(new Date().toISOString(), 'latest is now', l); } if ((changed && Date.now() - changed > AFTER) || Date.now() - t0 > MAX) stop = true; await sleep(2000); }
await Promise.all(loops);
console.log('RESULT', JSON.stringify({ from: first, to: await latest(), release_seen: Boolean(changed), counts, mixed: mixes.length, first_mix: mixes[0], last_mix: mixes.at(-1) }));
