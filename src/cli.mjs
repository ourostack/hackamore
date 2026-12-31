// The hackamore command line: ls, do, batch and journey drive an app; wire carries them for another Mac; gate, agent and
// doctor look after the Mac that holds the grant. The commands, flags and help are the kit's (src/kit.mjs); replies are
// JSON (Reins' shape). Exit codes: 0 ok, 1 failed, 2 refused or a bad request (the reply says which).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as A from './ax.mjs';
import * as G from './gate.mjs';
import { cli, COMMAND_NAMES, planOutcome } from './kit.mjs';
import { parse } from '../lib/ouro-ui/registry/ouro/ax/ax-command.ts';
import { runCli } from '../lib/ouro-ui/registry/ouro/ax/cli.ts';
import { isAxError } from '../lib/ouro-ui/registry/ouro/ax/problem.ts';
import { outcome, outcomeText } from '../lib/ouro-ui/registry/ouro/ax/outcome.ts';
import { paint, terminalStyle } from '../lib/ouro-ui/registry/ouro/ax/terminal.ts';
import { DEFAULT_SESSION, playSession, recordSession, replyText } from './demo.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// Which code this is. Releases are git tags and package.json stays at PLACEHOLDER, so that number alone names no
// release: a clone asks git (0.1.507, or 0.1.507-2-gabc1234 two commits later), a source archive has the file git filled in
// (.gitattributes), and an npm install has what npm recorded. A copy with none of these says it can't tell.
const PLACEHOLDER = '0.1.0';
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const release = (tag) => (/^v\d/.test(tag || '') ? tag.slice(1) : null);
const commitOnly = (sha, how) => `commit ${sha.slice(0, 12)} (${how})`;
function npmRecord(root) {
  for (let dir = path.dirname(root); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (path.basename(dir) !== 'node_modules') continue;
    const at = path.relative(path.dirname(dir), root).split(path.sep).join('/');
    const from = readJson(path.join(dir, '.package-lock.json'))?.packages?.[at]?.resolved;
    if (from) return String(from);
  }
  return '';
}
export function version({ root = ROOT, run = spawnSync } = {}) {
  const own = readJson(path.join(root, 'package.json'))?.version;
  if (fs.existsSync(path.join(root, '.git'))) {
    const r = run('git', ['-C', root, 'describe', '--tags', '--always', '--match', 'v[0-9]*'], { encoding: 'utf8', timeout: 5000 });
    const at = r.status === 0 ? String(r.stdout).trim() : '';
    if (at) return release(at) ?? commitOnly(at, 'this clone has no release tags: git fetch --tags --unshallow');
  }
  if (own && own !== PLACEHOLDER) return own;
  const built = readJson(path.join(root, 'src/built-from.json'));
  const sha = /^[0-9a-f]{40,}$/.test(built?.commit || '') ? built.commit : null;
  if (sha && release(built.release)) return release(built.release);
  const from = npmRecord(root);
  const pinned = sha || from.match(/#([0-9a-f]{40,})$/)?.[1];
  if (pinned) return commitOnly(pinned, 'installed from its source, which names no release');
  if (own && /^https:\/\/registry\./.test(from)) return own;
  return 'unknown (this copy has no record of its release or commit; a clone or an install from GitHub does)';
}

// The engine that answers may be this shell's own, so an agent without its grant is said apart: other shells and
// schedules depend on it.
export function readiness({ ax, agent, down = null }) {
  if (down) return { ok: false, next: [down] };
  if (agent.running && !agent.ax) return { ok: false, next: [ax ? `the engine works from this shell, but the installed agent has no Accessibility grant: ${A.GRANT_STEP}` : A.GRANT_STEP] };
  if (!ax) return { ok: false, next: ['hackamore agent install, then grant it with a person at the Mac'] };
  return { ok: true, next: agent.running ? [] : ['the engine works from this shell; hackamore agent install makes it resident and gives it its own grant'] };
}

async function doctor() {
  const AG = await import('./agent.mjs');
  const st = await AG.status();
  const cfg = (await import('./config.mjs')).loadConfig();
  const gm = G.readMachine();
  const gate = G.verdict(gm);
  const E = await A.engine();
  const trust = await E.req('trust', {}, 3000);
  E.stop?.();
  const down = trust.ok === false || (E.agentSilent && !trust.ax) ? A.engineDown(E, trust).message : null;
  const { ok, next } = readiness({ ax: Boolean(trust.ax), agent: st, down });
  return {
    ok,
    engine: E.kind || 'child',
    accessibility: trust.ok === false ? null : Boolean(trust.ax),
    screen_capture: trust.ok === false ? null : Boolean(trust.screen_capture),
    agent: { running: st.running, installed: st.installed, accessibility: st.running ? Boolean(st.ax) : null, source: st.source },
    gate: { open: gate.open, why: gate.why },
    config: { protected_extra: cfg.protected.length, secrets: cfg.secrets.length, secret_rules: cfg.secret_rules.length, prompt_decisions: cfg.prompt_decisions.length, clients_extra: cfg.clients.length },
    protected: A.PROTECTED.map((p) => p.name),
    next,
  };
}

export async function readStdin() {
  let s = '';
  for await (const c of process.stdin) s += c;
  return s;
}

const kitIo = () => ({ stdout: process.stdout, stderr: process.stderr });

const problemLine = (o) => { if (!o || o.ok !== false) return null; const e = o.error; return e?.message || (e?.problem && `${e.problem}. Fix: ${e.fix}`) || o.message || null; };
const DRIVE = ['ls', 'do', 'batch', 'journey'];

// The command line as a session keeps it: everything but the --record-session flag that asked for the recording.
export function sessionArgv(args) {
  const out = [];
  for (let k = 0; k < args.length; k++) {
    if (args[k] === '--record-session') { k++; continue; }
    if (args[k].startsWith('--record-session=')) continue;
    out.push(args[k]);
  }
  return out;
}

export async function main(argv, { print: out = (o) => console.log(JSON.stringify(o, null, process.stdout.isTTY ? 2 : undefined)), stdin = readStdin, transport = undefined } = {}) {
  // A refused or failed reply also names its problem and fix on stderr, where a caller that watches the error stream looks.
  let print = (o) => { out(o); const m = problemLine(o); if (m) console.error(`hackamore: ${m}`); };
  if (argv[0] === '--version' || argv[0] === 'version') { console.log(version()); return 0; }
  const args = argv.length ? argv : ['help'];
  let parsed;
  try {
    parsed = parse(cli, args);
  } catch (e) {
    if (!isAxError(e)) throw e;
    // A --dry-run answers with a plan even when the target is not named yet.
    if (args.includes('--dry-run') && e.shape.code === 'missing-arg' && COMMAND_NAMES.includes(args[0])) return plan(args[0], args, print);
    return runCli(cli, args, kitIo());
  }
  if (parsed.kind === 'help') return runCli(cli, args, kitIo());
  const { input } = parsed;
  const name = parsed.command.name;
  if (input['dry-run'] === true) return plan(name, args, print, ['ls', 'do', 'batch'].includes(name) ? input.app : null);
  if (name === 'demo') {
    const file = input.session || DEFAULT_SESSION;
    try { return await playSession(file, { json: parsed.json }); } catch (e) {
      print({ ok: false, error: { code: 'input-invalid', exit: 2, thing: 'demo', problem: `${e.message}`, fix: `play the one that ships with: hackamore demo, or record one with: hackamore ls <app> --record-session <file>` } });
      return 2;
    }
  }
  try {
    if (input['record-session'] && input.diff) throw new Error("usage: --record-session keeps the whole window, so it can't be used with --diff. Fix: drop --diff");
    if (DRIVE.includes(name) && (input.tty || input['record-session'])) {
      const inner = print;
      const p = paint(terminalStyle(process.stdout, process.env));
      let last = null;
      print = (o) => { last = o; if (input.tty) { console.log(replyText(o, { p })); const m = problemLine(o); if (m) console.error(`hackamore: ${m}`); } else inner(o); };
      const t0 = Date.now();
      const code = await drive(name, input, print, transport);
      if (input['record-session'] && last) {
        try { recordSession(input['record-session'], { argv: sessionArgv(args), reply: last, exit: code, ms: Date.now() - t0, stderr: problemLine(last) }); } catch (e) { console.error(`hackamore: the session couldn't be written to ${input['record-session']}: ${e.message}. Fix: name a file in a folder you can write to`); return code || 1; }
      }
      return code;
    }
    if (DRIVE.includes(name)) return await drive(name, input, print, transport);
    if (name === 'wire') {
      const line = (await stdin()).split('\n').find((l) => l.trim());
      let a;
      try { a = JSON.parse(line); } catch { process.stdout.write(JSON.stringify({ code: 2, reply: { ok: false, refused: 'input-invalid', path: '$', message: 'wire reads one JSON request line on stdin' } }) + '\n'); console.error('hackamore: wire: the request on stdin isn\'t JSON. Fix: send one JSON line, such as {"cmd":"ls"}'); return 2; }
      const r = await A.busHandler(a);
      process.stdout.write(r.stdout);
      if (r.exit !== 0) console.error(`hackamore: wire: ${a.cmd || 'the request'} did not run. Fix: send a request that hackamore help --json lists`);
      return r.exit;
    }
    if (name === 'gate' && parsed.json && (input.action === undefined || input.action === 'check')) {
      const v = G.verdict(G.readMachine());
      const o = outcome({ action: 'gate check', state: 'done', summary: v.open ? 'The screen is open to an agent now: it is unlocked and nobody has used it for the idle time.' : `The screen is shut to an agent now: ${v.why}.` });
      print({ ...o, open: v.open, why: v.why });
      return 0;
    }
    if (name === 'agent' && parsed.json && (input.action === undefined || input.action === 'status')) {
      const AG = await import('./agent.mjs');
      const st = await AG.status();
      print({ ...outcome({ action: 'agent status', state: 'done', summary: st.running ? `The resident Ouro Reins Agent is running.${st.update ? ` Another build is published.${st.failed_update ? ` This Mac put ${st.failed_update.version} back: ${st.failed_update.why}.` : ''} Fix: ${st.next}` : ''}` : 'The resident Ouro Reins Agent is not running. Fix: hackamore agent install' }), running: st.running, installed: st.installed, published: st.published, update: st.update, ...(st.failed_update ? { failed_update: st.failed_update } : {}), source: st.source });
      return 0;
    }
    if (name === 'gate') return await G.main({ ...input, json: parsed.json });
    if (name === 'agent') return await (await import('./agent.mjs')).main(input);
    if (name === 'doctor') { const d = await doctor(); print(d); return d.ok ? 0 : 1; }
    throw new Error(`usage: unknown command "${name}". Fix: hackamore help`);
  } catch (e) {
    const usage = /^usage:/.test(e.message);
    console.error(usage ? `hackamore: ${e.message.replace(/^usage:\s*/, '')}` : `hackamore: ${e.message}`);
    return usage ? 2 : 1;
  }
}

async function drive(name, input, print, transport) {
  if (name !== 'journey') return A.cmdUiReins(name, input, { print, transport });
  let steps;
  try { steps = JSON.parse(fs.readFileSync(input.file, 'utf8')); } catch (e) { print({ ok: false, error: { code: 'input-invalid', exit: 2, thing: 'journey', problem: `${input.file} isn't a journey file (a JSON array of steps): ${e.message}`, fix: 'record one with: hackamore do <action> \'<json>\' --record <file>' } }); return 2; }
  return A.cmdUiReins('batch', { ...input, steps: JSON.stringify(steps) }, { print, transport });
}

function plan(name, args, print, app = null) {
  const o = planOutcome(name, app);
  if (args.includes('--json')) print(o); else console.log(outcomeText(o, 'hackamore'));
  return 0;
}
