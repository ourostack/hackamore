// hackamore ls, do and batch: any Mac app's UI as Reins state and actions, with no model in the loop.
//   hackamore ls [app] [--layer auto|ax|pixels] [--no-menus]
//       the screen: frontmost app and window (or [app]), blocking alerts, an indexed and pruned accessibility tree
//       (role, label, value, enabled/focused, frame) and the actions available now, each with a JSON Schema narrowed
//       to exact values (click's `element` is an enum of the current refs and #indexes)
//   hackamore do <action> '<json>' [--record <file>] [--idle 90]
//       run one; the reply carries the new screen.
// Elements have two addresses: `#12`, this screen's index (volatile), and a ref such as `button[Back]` or
// `toolbar > button[Back]`, the shortest role[label] path that is unique on the screen. Refs survive replays: a ref
// that no longer matches exactly is matched by suffix against every element's full path, and used if that is unique.
// Layers: "ax" reads and drives the accessibility tree through swift/ax-engine.swift, kept warm in a resident agent
// (src/agent.mjs), so a call is milliseconds. "pixels" (src/pixels.mjs) is the fallback when there is no usable tree
// (before login, FileVault, canvas/Electron surfaces, a hung WindowServer): a screenshot, OCR text boxes as elements,
// and clicks/keys through a pixel driver (this Mac's own screen, or a KVM through housesitter).
// Refusals, in Reins' vocabulary plus three of ours: action-unavailable, input-invalid, action-failed,
// person-active (someone is using that Mac: the idle gate, src/gate.mjs), app-protected (an app agents never drive;
// the list is in PROTECTED and the owner's config) and permission-missing (this Mac's engine has no Accessibility
// permission; a person grants it once).
// Never: type a password given on the command line (type_secret takes a Keychain item name the owner's config allows,
// read on the Mac that types), click a consent the owner didn't allow, or change security settings.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.mjs';
import { validate as validateSchema, holds } from './validate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CACHE = process.env.HACKAMORE_CACHE || path.join(os.homedir(), 'Library/Caches/hackamore');
// Where the agent listened before hackamore had its own repository; an agent installed then still holds its grant.
export const LEGACY_SOCK = path.join(os.homedir(), 'Library/Caches/mac-ui/reins-agent.sock');
export const MAX_ELEMENTS = 150;
export const SETTLE_MS = 250;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- the engine (resident, one per process) ----------

// The X-ray's fixture engine (test/fixtures/engine-stub.mjs). Its guard (scripts/assert-mock.mjs) writes this marker into
// the isolated home once it has proved the home is one; without the marker the variable is refused, never read.
export const XRAY_MARKER = '.hackamore-xray-guard';
export function stubEngineBin({ env = process.env, home = os.homedir() } = {}) {
  const stub = env.HACKAMORE_ENGINE_STUB;
  if (stub === undefined || stub === '') return null;
  const refuse = (problem, fix) => { throw new Error(`HACKAMORE_ENGINE_STUB ${problem}. Fix: ${fix}`); };
  if (!fs.existsSync(path.join(home, XRAY_MARKER))) refuse('is set, but this home has no X-ray guard marker', 'run it only through the Ouro AX X-ray with its --guard, or unset HACKAMORE_ENGINE_STUB');
  if (!path.isAbsolute(stub)) refuse(`(${stub}) is not an absolute path`, 'give the stub its full path');
  let st;
  try { st = fs.lstatSync(stub); } catch { refuse(`(${stub}) does not exist`, 'point it at the stub file'); }
  if (st.isSymbolicLink()) refuse(`(${stub}) is a symlink`, 'point it at the stub file itself');
  if (!st.isFile()) refuse(`(${stub}) is not a regular file`, 'point it at the stub file');
  try { fs.accessSync(stub, fs.constants.X_OK); } catch { refuse(`(${stub}) is not executable`, `chmod +x ${stub}`); }
  return stub;
}

export async function engineBin({ src = path.join(HERE, '..', 'swift', 'ax-engine.swift'), cache = CACHE, compile = compileSwift, say = console.error } = {}) {
  const h = createHash('sha256').update(fs.readFileSync(src)).digest('hex').slice(0, 12);
  const bin = path.join(cache, `ax-engine-${h}`);
  if (fs.existsSync(bin)) return bin;
  fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
  const tmp = `${bin}.new-${process.pid}`;
  say('hackamore: building the Mac engine, once for this version. It can take a minute.');
  const r = await compile(src, tmp);
  if (r.code !== 0) throw new Error(`ax-engine did not compile: ${String(r.stderr || '').slice(0, 400)}`);
  fs.renameSync(tmp, bin);
  return bin;
}

function compileSwift(src, out) {
  return new Promise((resolve) => {
    const p = spawn('/usr/bin/swiftc', ['-O', src, '-o', out], { stdio: ['ignore', 'ignore', 'pipe'] });
    let se = '';
    p.stderr.on('data', (b) => { se += b; });
    p.on('close', (code) => resolve({ code, stderr: se }));
    p.on('error', (e) => resolve({ code: 127, stderr: e.message }));
  });
}

// A new engine's first answer also waits for the process to start, which a busy Mac can hold up for many seconds. Later
// ones are timed by the request alone. 15 s is a guess: longer than a slow start has been seen to take, short enough to
// wait for. An engine that stays silent that long fails every request for the next 10 s, so a command waits once.
const FIRST_ANSWER_MS = 15000;
const SILENT_FOR_MS = 10000;
const START_NOTE_MS = 3000;
export class Engine {
  constructor(bin, { spawnFn = spawn, say = console.error } = {}) { this.bin = bin; this.spawnFn = spawnFn; this.say = say; this.p = null; this.n = 0; this.wait = new Map(); this.silentAt = 0; }
  start() {
    const p = this.spawnFn(this.bin, [], { stdio: ['pipe', 'pipe', 'ignore'] });
    this.p = p;
    this.answered = false;
    const gone = (message) => { if (this.p !== p) return; this.p = null; clearTimeout(this.note); for (const w of this.wait.values()) { clearTimeout(w.t); w.resolve({ ok: false, error: 'engine-exited', message }); } this.wait.clear(); };
    readline.createInterface({ input: p.stdout }).on('line', (l) => {
      let j; try { j = JSON.parse(l); } catch { return; }
      if (this.p !== p) return;
      const w = this.wait.get(j.id);
      if (w) { this.wait.delete(j.id); clearTimeout(w.t); }
      if (!this.answered) { // it is up: whatever else waits is timed from here
        this.answered = true; this.silentAt = 0; clearTimeout(this.note);
        for (const [id, x] of this.wait) { clearTimeout(x.t); this.arm(id, x, x.timeoutMs); }
      }
      w?.resolve(j);
    });
    p.on('exit', () => gone('it stopped'));
    p.on('error', (e) => gone(e.message));
    p.stdin.on?.('error', () => {}); // it stopped while being written to: `exit` says so
    this.note = setTimeout(() => this.say('hackamore: waiting for the Mac engine to start (this Mac may be busy)'), START_NOTE_MS);
    this.note.unref?.();
  }
  // A hung app can stall an AX call past its own messaging timeout; the engine is restarted, not waited on.
  arm(id, w, ms) {
    w.t = setTimeout(() => {
      this.wait.delete(id);
      const p = this.p, silent = !this.answered;
      this.p = null;
      clearTimeout(this.note);
      if (silent) this.silentAt = Date.now();
      try { p?.kill('SIGKILL'); } catch { /* gone */ }
      const dead = [...this.wait.values()];
      this.wait.clear();
      for (const x of dead) { clearTimeout(x.t); x.resolve({ ok: false, error: silent ? 'engine-silent' : 'engine-exited', message: `restarted while ${w.op} was waited for` }); }
      w.resolve({ ok: false, error: silent ? 'engine-silent' : 'engine-timeout', message: `${w.op} took over ${ms} ms` });
    }, ms);
  }
  send(op, args, timeoutMs) {
    const id = ++this.n;
    return new Promise((resolve) => {
      const w = { op, resolve, timeoutMs };
      this.wait.set(id, w);
      this.arm(id, w, this.answered ? timeoutMs : Math.max(timeoutMs, FIRST_ANSWER_MS));
      this.p.stdin.write(JSON.stringify({ id, op, ...args }) + '\n');
    });
  }
  req(op, args = {}, timeoutMs = 5000) {
    if (this.silentAt && Date.now() - this.silentAt < SILENT_FOR_MS) return Promise.resolve({ ok: false, error: 'engine-silent', message: `no answer to ${op}: the engine isn't answering` });
    if (!this.p) {
      const again = this.n > 0;
      this.start();
      // Asked first after a restart, so a request a hung app stalls isn't given the time a start may take.
      if (again && op !== 'trust') this.send('trust', {}, timeoutMs);
    }
    return this.send(op, args, timeoutMs);
  }
  stop() { const p = this.p; this.p = null; clearTimeout(this.note); try { p?.stdin.end(); } catch { /* gone */ } }
}

// The resident Ouro Reins Agent (src/agent.mjs): the same engine, run by its own LaunchAgent as a signed app so the
// Accessibility grant is its own; this process talks to it over a Unix socket.
export const AGENT_SOCK = path.join(CACHE, 'agent.sock');
export class SocketEngine {
  constructor(sock = AGENT_SOCK, { connect = net.createConnection } = {}) { this.sock = sock; this.connect = connect; this.c = null; this.n = 0; this.wait = new Map(); this.kind = 'agent'; }
  open() {
    return new Promise((resolve, reject) => {
      const c = this.connect(this.sock);
      c.once('connect', () => {
        this.c = c;
        // readline re-emits socket errors, so it is attached only once connected (and handles them itself)
        const rl = readline.createInterface({ input: c });
        rl.on('error', () => {});
        rl.on('line', (l) => {
          let j; try { j = JSON.parse(l); } catch { return; }
          const w = this.wait.get(j.id);
          if (w) { this.wait.delete(j.id); clearTimeout(w.t); w.resolve(j); }
        });
        resolve();
      });
      c.on('error', (e) => { if (this.c === c) this.c = null; reject(e); });
      c.on('close', () => { if (this.c === c) this.c = null; for (const [id, w] of this.wait) { clearTimeout(w.t); w.resolve({ ok: false, error: 'agent-closed' }); this.wait.delete(id); } });
    });
  }
  async req(op, args = {}, timeoutMs = 5000) {
    if (!this.c) { try { await this.open(); } catch (e) { return { ok: false, error: 'agent-down', message: e.message }; } }
    const id = ++this.n;
    return new Promise((resolve) => {
      const t = setTimeout(() => { this.wait.delete(id); resolve({ ok: false, error: 'engine-timeout', message: `${op} took over ${timeoutMs} ms` }); }, timeoutMs);
      this.wait.set(id, { resolve, t });
      this.c.write(JSON.stringify({ id, op, ...args }) + '\n');
    });
  }
  stop() { try { this.c?.end(); } catch { /* gone */ } this.c = null; }
}

// Prefer whichever engine holds Accessibility: the agent (production), else a child of this process (a shell that
// already has the grant, e.g. a developer's terminal). Re-chosen every 10 s while neither has it, so a grant made
// by a person takes effect without a restart.
let shared = null;
export async function engine({ socks = [AGENT_SOCK, LEGACY_SOCK] } = {}) {
  if (shared && (shared.trusted || Date.now() - shared.at < 10000)) return shared.e;
  const pick = async () => {
    const cands = [];
    let agentSilent = false;
    for (const sock of socks) {
      if (!fs.existsSync(sock)) continue;
      const a = new SocketEngine(sock);
      const t = await a.req('trust', {}, 2000);
      if (t.ok) cands.push([a, t]); else a.stop();
      if (t.error === 'engine-timeout' || t.error === 'engine-silent') agentSilent = true;
      if (t.ok && t.ax) break;
    }
    if (!cands.some(([, t]) => t.ax)) { const c = new Engine(stubEngineBin() ?? await engineBin()); c.kind = 'child'; const t = await c.req('trust', {}, 3000); cands.push([c, t]); }
    const best = cands.find(([, t]) => t.ax) || cands[0];
    for (const [e] of cands) if (e !== best[0]) e.stop();
    best[0].agentSilent = agentSilent && !best[1].ax;
    return { e: best[0], trusted: Boolean(best[1].ax), at: Date.now() };
  };
  const old = shared;
  shared = await pick();
  if (old && old.e !== shared.e) old.e.stop();
  return shared.e;
}

// What to say when the engine gave no answer about itself. That says nothing about its permission.
export function engineDown(E, t = {}) {
  const agent = E.kind === 'agent' || E.agentSilent;
  const who = agent ? "this Mac's installed agent" : 'the Mac engine';
  const how = t.error === 'engine-exited' || t.error === 'agent-closed' || t.error === 'agent-down' ? `stopped before it answered${t.message ? ` (${t.message})` : ''}` : `didn't answer${agent ? '' : ` within ${FIRST_ANSWER_MS / 1000} s`}`;
  const fix = `run it again once this Mac is less busy; if it still doesn't answer, ${agent ? 'restart the agent: hackamore agent install --force' : `delete ${path.join(CACHE, 'ax-engine-*')} and the next command builds it again`}`;
  return Object.assign(new Error(`${who} ${how}. Fix: ${fix}`), { engineDown: true });
}
// What to say when a list the engine was asked for didn't come. An app missing from an unread list may well be running.
const listRead = (reply, key) => reply.ok !== false && !reply.unread && Array.isArray(reply[key]);
function listUnread(E, what, reply) {
  const why = [reply.error, reply.message].filter(Boolean).join(': ') || 'no list in its answer';
  const restart = E.kind === 'agent' || E.agentSilent ? "; if it still doesn't, restart the agent: hackamore agent install --force" : '';
  return Object.assign(new Error(`the Mac engine didn't answer with the ${what} list (${why}). Fix: run it again once this Mac is less busy${restart}`), { engineDown: true });
}

// The engine's word on its permissions; throws when it has none to give.
export async function trustOf(E) {
  const t = await E.req('trust');
  if (t.ok === false || (E.agentSilent && !t.ax)) throw engineDown(E, t);
  return t;
}

// ---------- protection ----------

// read: false means not even read (ls). The owner's config adds more (src/config.mjs).
export const DEFAULT_PROTECTED = [
  { match: '^com\\.apple\\.SecurityAgent$', name: 'SecurityAgent', read: false, why: 'a password or administrator prompt: agents never type passwords or approve administrator rights' },
  { match: '^com\\.apple\\.keychainaccess$', name: 'Keychain Access', read: false, why: 'passwords and keys' },
  { match: '^com\\.apple\\.Passwords', name: 'Passwords', read: false, why: 'passwords and keys' },
  { match: '^com\\.okta\\.mobile|^com\\.okta\\.OktaVerify', name: 'Okta Verify', read: true, why: 'sign-in approvals belong to a person' },
];
export function protectedApps(cfg = loadConfig()) {
  return [...DEFAULT_PROTECTED, ...cfg.protected].map((p) => ({ ...p, match: new RegExp(p.match, 'i') }));
}
export const PROTECTED = protectedApps();
// System Settings is drivable except where a change would touch security, MDM or accounts.
export const SENSITIVE_PANES = /privacy|security|device management|profile|password|users? & groups|lock screen|touch id|login items|firewall|filevault|sharing|general.*management|desktop & dock.*mission/i;

export function protection(app, windowTitle = '') {
  if (!app) return null;
  const p = PROTECTED.find((x) => x.match.test(app.bundle || '') || x.name === app.name);
  if (p) return { app: app.name, read: p.read, why: p.why };
  if (/^com\.apple\.(systempreferences|Settings)/i.test(app.bundle || '') && SENSITIVE_PANES.test(windowTitle || '')) {
    return { app: app.name, read: true, why: `the "${windowTitle}" pane changes security, MDM or account settings: no changes by agents` };
  }
  return null;
}

// Prompts raised by the tools that drive this Mac, which an agent may Allow; the owner's config adds more tools.
export const OUR_CLIENTS = ['node', 'osascript', 'hackamore', 'Ouro Reins Agent', 'Terminal', 'bash', ...loadConfig().clients];
export function alertClickAllowed({ alertText = '', button = '', hasSecureField = false, owner = '', decisions = [] }) {
  if (owner !== 'UserNotificationCenter') return { ok: false, why: `${owner || 'this'} prompt isn't one agents answer` };
  if (hasSecureField || /password|administrator|admin rights|unidentified developer|malware|damaged/i.test(alertText)) return { ok: false, why: 'the prompt asks for a password, administrator rights or a security override' };
  // A prompt for something other than our own tools is answered only as the owner's config recorded it
  // (prompt_decisions: the prompt's exact words, the one button decided, who decided and why).
  const norm = (t) => String(t).replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim();
  const d = decisions.find((x) => x && x.prompt && x.button && norm(alertText).includes(norm(x.prompt)));
  if (d) return norm(button) === norm(d.button) ? { ok: true, who: `recorded decision (${d.by})` } : { ok: false, why: `for this prompt the recorded decision is "${d.button}" (${d.by}), not "${button}"` };
  if (!/^(allow|ok)$/i.test(String(button).trim())) return { ok: false, why: `only "Allow" or "OK" is answered for a prompt (not "${button}")` };
  const who = OUR_CLIENTS.find((c) => new RegExp(`(^|[^\\w])${c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^\\w]|$)`, 'i').test(alertText));
  if (!who) return { ok: false, why: 'the prompt doesn\'t name one of our own tools' };
  return { ok: true, who };
}

// ---------- pruning (pure) ----------

const CTRL_SUB = { AXCloseButton: 'close', AXMinimizeButton: 'minimize', AXZoomButton: 'zoom', AXFullScreenButton: 'full screen' };
export function roleOf(n) {
  const r = String(n.role || '').replace(/^AX/, '').toLowerCase();
  const sr = String(n.subrole || '');
  if (CTRL_SUB[sr]) return 'button';
  if (r === 'window' && /Dialog/.test(sr)) return 'dialog';
  if (sr === 'AXSearchField') return 'searchfield';
  if (n.secure || r === 'securetextfield') return 'securetextfield';
  return r || 'unknown';
}
const TEXTY = new Set(['statictext', 'heading', 'textfield', 'textarea', 'searchfield', 'combobox', 'cell']);
const KEEP = new Set(['button', 'checkbox', 'radiobutton', 'textfield', 'textarea', 'searchfield', 'securetextfield', 'combobox', 'popupbutton', 'menubutton', 'slider', 'link', 'row', 'menuitem', 'statictext', 'heading', 'incrementor', 'disclosuretriangle', 'colorwell', 'tab', 'dockitem', 'stepper', 'switch', 'segmentedcontrol']);
const SCROLLERS = new Set(['scrollarea', 'table', 'outline', 'list', 'webarea', 'browser', 'collection']);
const LANDMARK = new Set(['window', 'dialog', 'sheet', 'toolbar', 'tabgroup', 'table', 'outline', 'list', 'popover', 'webarea', 'group', 'scrollarea', 'splitgroup', 'browser']);
const NAMED_LANDMARK = new Set(['group', 'scrollarea', 'splitgroup', 'list', 'table', 'outline']);
const PRESSY = ['AXPress', 'AXConfirm', 'AXPick', 'AXOpen'];

const clean = (s, max = 60) => { if (s == null) return null; const t = String(s).replace(/\s+/g, ' ').trim(); return t ? (t.length > max ? `${t.slice(0, max - 1)}…` : t) : null; };
// A value keeps its line breaks, wherever they are, so an agent can check the text it wrote. One-line values are as clean
// has them. A field holding only line breaks reads as those; an empty one has no value.
function valueOf(n, editable, max = 120) {
  if (n.value == null && !editable) return null;
  const t = String(rawText(n, 'value') ?? '').replace(/\r\n?|[\u2028\u2029]/g, '\n');
  if (!t.includes('\n')) return clean(n.value, max);
  const v = t.replace(/[^\S\n]+/g, ' ').replace(/^ +| +$/g, '');
  return v.length > max ? `${v.slice(0, max - 1)}…` : v;
}
function textOf(n, depth = 0) {
  if (!n || depth > 3) return null;
  for (const k of n.children || []) {
    const r = roleOf(k);
    const t = clean(k.title || (TEXTY.has(r) ? k.value : null) || k.desc);
    if (t && (r === 'statictext' || r === 'textfield' || r === 'heading' || r === 'cell' || r === 'image')) return t;
    const d = textOf(k, depth + 1);
    if (d) return d;
  }
  return null;
}
// An editable field is never named by its own value: its ref would change as it is typed into. AppKit's generated
// identifiers ("_NS:122") say nothing and change between builds, so they never name anything.
const EDITABLE = new Set(['textfield', 'textarea', 'searchfield', 'combobox', 'securetextfield']);
// An identifier names a control only up to any state an app appends to it (Calculator: "StandardInputView;value:0.1").
const realIdent = (x) => (x && !/^_/.test(String(x)) ? String(x).split(';')[0].trim() || null : null);
export function labelOf(n) {
  if (CTRL_SUB[n.subrole]) return CTRL_SUB[n.subrole];
  const r = roleOf(n);
  return clean(n.title) || clean(n.desc) || (TEXTY.has(r) && !EDITABLE.has(r) ? clean(n.value) : null) || clean(n.placeholder) || ((r === 'row' || r === 'button' || r === 'cell' || r === 'link' || r === 'menubutton' || r === 'popupbutton') ? textOf(n) : null) || clean(n.help) || clean(realIdent(n.ident), 40);
}
export function textsOf(nodes, out = []) {
  for (const n of nodes || []) {
    for (const k of ['title', 'value', 'desc']) if (typeof n[k] === 'string' && n[k].length >= 3 && !out.includes(n[k])) out.push(n[k]);
    textsOf(n.children, out);
  }
  return out;
}
// A node's text as the app has it, breaks and end spaces included. The engine sends title, desc, value, help and
// placeholder trimmed and cut, and adds `whole` where that isn't the text exactly; `…` stands for what is past 300.
export const rawText = (n, k) => { const w = n.whole?.[k]; return w ? w.text + (w.hash ? '…' : '') : n[k] ?? null; };
const seg = (role, label) => (label ? `${role}[${label.replace(/[[\]]/g, '')}]` : role);
const intersects = (a, b) => !a || !b || (a[0] < b[0] + b[2] && a[0] + a[2] > b[0] && a[1] < b[1] + b[3] && a[1] + a[3] > b[1]);
const center = (f) => [f[0] + f[2] / 2, f[1] + f[3] / 2];

// ---------- text the screen doesn't show exactly (pure) ----------
// Labels and values are cut and tidied, and some texts (a tooltip, a group's name) aren't shown at all. Each of those is
// hashed, so a change in one is still a change to --diff.

export const sha12 = (x) => createHash('sha256').update(typeof x === 'string' ? x : JSON.stringify(x)).digest('hex').slice(0, 12);
const TEXT_KEYS = ['title', 'desc', 'value', 'placeholder', 'help'];
const exactText = (n, k) => { const w = n.whole?.[k]; return w ? w.text + (w.hash ? `\0${w.hash}` : '') : n[k] == null ? '' : String(n[k]); };
const SEALED = 'AXSecureTextField';
// `whole`: the element's mark when its label or value isn't the text exactly. `rest`: the texts of this node nothing shows.
// What a password field holds goes into neither, not even as a hash.
function hiddenText(n, e, { parentLabel, skipTitle = false, chars = true }) {
  const label = e?.label || null;
  const keys = TEXT_KEYS.filter((k) => exactText(n, k) && !(k === 'value' && (n.secure || n.subrole === SEALED)) && !(k === 'title' && skipTitle));
  const labelKey = label && keys.find((k) => (k !== 'value' || (TEXTY.has(e.role) && !EDITABLE.has(e.role))) && clean(n[k]) === label);
  const valueKey = e && labelKey !== 'value' && keys.includes('value') && (e.value != null || EDITABLE.has(e.role)) ? 'value' : null;
  const cut = [labelKey && exactText(n, labelKey) !== label && labelKey, valueKey && exactText(n, valueKey) !== String(e.value ?? '') && valueKey].filter(Boolean);
  const of = cut.at(-1);
  return {
    whole: of ? { ...(chars ? { chars: n.whole?.[of]?.chars ?? String(n[of]).length } : {}), hash: sha12(cut.map((k) => exactText(n, k))) } : null,
    // a text shown elsewhere on the element or its parent is only noted as there, so that going away is a change too
    rest: keys.filter((k) => k !== labelKey && k !== valueKey).map((k) => { const t = exactText(n, k); return [k, t === label ? { as: 'label' } : t === e?.value ? { as: 'value' } : t === parentLabel ? { as: 'parent' } : t]; }),
  };
}

// The engine's keys come in a new order each time it starts, and a different order would look like a change.
const inOrder = (o) => Object.fromEntries(Object.entries(o).sort(([x], [y]) => (x < y ? -1 : 1)));

// What an element that isn't listed is: a change in one of these is a change on the screen, shown or not.
const stateOf = (n, framed = true) => ({ ...(framed && n.frame ? { frame: n.frame } : {}), ...(n.enabled === false ? { enabled: false } : {}), ...(n.focused ? { focused: true } : {}), ...(n.selected ? { selected: true } : {}), ...(n.rows ? { rows: n.rows } : {}) });
const ATTR_NAMES = { AXDescription: 'description', AXValue: 'value', AXActions: 'actions' };

// What the engine didn't get from an element (`unread`), or had no time to ask about again (`unchecked`).
const missedOf = (n) => new Set([...(n.unread || []), ...(n.unchecked || [])]);
const missedAny = (missed, names) => missed.has('everything') || names.some((a) => missed.has(a));
// These decide whether an element is there and what is in it.
const PLACING = ['AXRole', 'AXSubrole', 'AXChildren', 'AXVisibleRows', 'AXPosition', 'AXSize', 'AXActions', 'AXFocused'];
// True when a text that comes before the one naming the element (labelOf) is missing, so it may carry another name than its own.
function nameMissed(n, missed) {
  if (CTRL_SUB[n.subrole]) return false;
  const r = roleOf(n), isText = TEXTY.has(r) && !EDITABLE.has(r);
  for (const [a, k] of [['AXTitle', 'title'], ['AXDescription', 'desc'], ...(isText ? [['AXValue', 'value']] : []), ['AXPlaceholderValue', 'placeholder'], ['AXHelp', 'help']]) {
    if (missedAny(missed, [a])) return true;
    if (clean(n[k])) return false;
  }
  return false;
}
// A state that is a bare number, true or false doesn't tell one control from another.
const tells = (v) => clean(v) != null && !/^(true|false|[\d.,%-]+)$/i.test(clean(v));
// A control whose description the app fails to give, with nothing else that says what it is: "Mute" could have become "Unmute".
const nameless = (n) => (n.not_given || []).includes('AXDescription') && !CTRL_SUB[n.subrole] && !EDITABLE.has(roleOf(n)) && !clean(n.title) && !tells(n.value) && !clean(n.placeholder) && !clean(n.help) && !textOf(n);
// The parts of a listed element that went unread, by the names it has here. A caller must not act on those.
const PARTS = [['enabled', ['AXEnabled']], ['value', ['AXValue']], ['selected', ['AXSelected']], ['focused', ['AXFocused']], ['frame', ['AXPosition', 'AXSize']], ['actions', ['AXActions']]];
const partsMissed = (n, missed) => [...(nameMissed(n, missed) || nameless(n) ? ['name'] : []), ...PARTS.filter(([, names]) => missedAny(missed, names)).map(([part]) => part)];
// Which keys of an element each of those parts decides.
const PART_KEYS = { value: ['value', 'whole_text'], frame: ['frame', 'can'], actions: ['actions', 'can'] };

// Raw engine windows (+ optional alert windows) → the screen's elements, each { i, ref, role, label, ... } plus a
// hidden `at` ({ pid, p }) that only the Mac running the engine uses. Pure, so tests drive it with fixtures. `unshown`
// lists what is on the screen but not in the elements, `unread` what holds something the engine couldn't read, `mayMiss` the
// roles that could be here without being listed under their own name ('*': any); `whole: false`
// says the engine is too old to know a text's length. `dates`: every date field in view. They are kept apart
// because an element more would rename and renumber the ones saved journeys name. `notGiven`: what the app holds back
// even when nothing is wrong ("description of image").
export function prune(windows, { pid = 0, max = MAX_ELEMENTS, scope = '', whole = true } = {}) {
  const out = [], unshown = [], unread = [], dates = [], notGiven = new Set(), mayMiss = new Set(), nth = new Map();
  const dateOf = (n, { label, value }, cut, missed) => { const parts = partsMissed(n, missed); return { label, value, ...stateOf(n), ...(n.app_focus ? { focused: true } : {}), ...(cut ? { whole_text: cut } : {}), ...(parts.length ? { unread: parts } : {}) }; };
  // named by what it is, not by its path or place, so a new window title or element isn't a change here
  const leaveOut = (name, rest) => { const n = (nth.get(name) || 0) + 1; nth.set(name, n); if (rest.length) unshown.push([name, n, ...rest]); };
  // `bare`: inside something of no size. What is visible there isn't listed, only compared.
  const walk = (n, trail, clip, parentLabel, bare = false, inControl = false) => {
    const role = roleOf(n);
    const label = labelOf(n);
    const f = Array.isArray(n.frame) ? n.frame : null;
    const zero = f && (f[2] <= 0 || f[3] <= 0);
    const visible = !zero && intersects(f, clip);
    const acts = (n.actions || []).filter((a) => a !== 'AXShowMenu' || n.role !== 'AXGroup');
    const pressy = acts.some((a) => PRESSY.includes(a));
    const isWindow = trail.length === 0;
    let keep = false;
    if (visible && !isWindow && !bare) {
      if (KEEP.has(role)) keep = role === 'statictext' || role === 'heading' ? Boolean(label) && label !== parentLabel : true;
      else if (pressy || n.settable || n.focused) keep = true;
      else if (role === 'image' && label && acts.length) keep = true;
      else if (SCROLLERS.has(role) && f && f[2] > 40 && f[3] > 40) keep = true;
    }
    const mySeg = seg(role, label);
    const full = [...trail, mySeg];
    const secret = n.secure || n.subrole === SEALED;
    if (visible && (n.unread || (secret && !keep))) unread.push(mySeg);
    const missed = missedOf(n);
    if (visible && missed.size) {
      const unnamed = nameMissed(n, missed);
      if (missedAny(missed, PLACING) || (unnamed && LANDMARK.has(role))) mayMiss.add('*');
      else if (unnamed) mayMiss.add(role);
    }
    // without its actions, something that can be pressed may not be listed, though it is still there
    if ((n.not_given || []).includes('AXActions')) { missed.add('AXActions'); if (visible && !keep) mayMiss.add(role); }
    if (keep && nameless(n) && (pressy || !SCROLLERS.has(role))) { unread.push(`${mySeg} (its name)`); mayMiss.add(role); }
    if (visible) for (const a of n.not_given || []) notGiven.add(`${ATTR_NAMES[a] || a} of ${role}`);
    // what the app gives in another form than text (a date), and the focus when only the app says where it is
    const other = secret ? {} : { ...(n.other || {}) };
    const extra = () => [...Object.keys(other).sort().map((k) => [`other ${k}`, other[k]]), ...(n.app_focus ? [['app_focus']] : [])];
    if (keep) {
      const can = [];
      if (f && role !== 'statictext' && role !== 'heading' || pressy) can.push('click');
      if (n.settable && !n.secure) can.push('set_value');
      if (SCROLLERS.has(role)) can.push('scroll');
      const more = acts.filter((a) => !['AXPress', 'AXRaise'].includes(a));
      if (more.length) can.push('perform');
      if (['textfield', 'textarea', 'searchfield', 'combobox'].includes(role)) can.push('type_text');
      if (role === 'securetextfield') can.push('type_secret');
      const e = { role, label: label || null, full: full.join(' > '), at: { pid, p: n.p } };
      // a text's value is its label, unless it's named apart from what it shows (Calculator's display: "Edit field")
      const field = role === 'textfield' || role === 'textarea' || role === 'searchfield' || role === 'combobox';
      if (field || (n.value != null && (!TEXTY.has(role) || (label && clean(n.value) !== label && !EDITABLE.has(role))) && role !== 'row')) {
        const v = n.secure || n.subrole === 'AXSecureTextField' ? clean(n.value, 120) : valueOf(n, field);
        if (v != null) e.value = v;
        // the same text on one line, cut after its breaks are gone: what waits and secret rules match, so breaks never push words past the cut
        const flat = clean(n.value, 120);
        if (v != null && flat != null && flat !== v) e.flat = flat;
      }
      if (e.value == null && n.value == null && other.AXValue != null) {
        e.value = clean(other.AXValue, 120);
        if (e.value === other.AXValue) delete other.AXValue;
      }
      if (n.enabled === false) e.enabled = false;
      if (n.focused) e.focused = true;
      if (n.selected) e.selected = true;
      if (n.selection) e.selection = inOrder(n.selection);
      if (f) e.frame = f;
      if (can.length) e.can = can;
      if (n.rows) e.rows = n.rows; // a table or outline shows only its visible rows: scroll it for the rest
      if (more.length) e.actions = more;
      if (n.subrole === SEALED && role !== 'securetextfield') e.unread = true; // a password field AppKit calls a text field
      else { const parts = partsMissed(n, missed); if (parts.length) e.unread = parts; }
      const hidden = hiddenText(n, e, { parentLabel, chars: whole });
      if (hidden.whole) e.whole_text = hidden.whole;
      leaveOut(mySeg, [...hidden.rest, ...extra()]);
      out.push(e);
      // a date field is an element only while it has the focus, so it is told as a date all the same
      if (role === 'datetimearea' && !secret) dates.push(dateOf(n, { label: e.label, value: e.value ?? null }, hidden.whole, missed));
    } else if (visible) {
      const front = n === windows[0] && !scope; // its title and frame are the screen's `window`
      const date = role === 'datetimearea' && !secret ? { role, label: label || null, value: clean(other.AXValue ?? rawText(n, 'value'), 120) } : null;
      const { rest, whole: cut } = hiddenText(n, date, { parentLabel, skipTitle: front && !n.whole?.title, chars: whole });
      if (date) {
        if (date.value === other.AXValue) delete other.AXValue;
        dates.push(dateOf(n, date, cut, missed));
      }
      const said = [...rest, ...extra().filter(([k]) => !date || k !== 'app_focus'), ...(n.selection ? [['selection', inOrder(n.selection)]] : [])];
      // macOS adds an empty group inside a title bar button once something has read the window: no change in the app
      const empty = inControl && !said.length && !missedOf(n).size && !Object.keys(stateOf(n, false)).length;
      if (!empty) leaveOut(role, [...said, ...(date ? [] : [['state', stateOf(n, !front)]])]);
    }
    // Landmarks name the path; unnamed plain containers don't, so a ref doesn't change when a group is added.
    const landmark = isWindow || (LANDMARK.has(role) && (!NAMED_LANDMARK.has(role) || label));
    const nextTrail = landmark && !keep ? full : keep ? full : trail;
    const nextClip = SCROLLERS.has(role) && f ? f : clip;
    const nextParentLabel = keep || landmark ? label : parentLabel;
    for (const k of n.children || []) walk(k, nextTrail, nextClip, nextParentLabel, bare || Boolean(zero && !isWindow), inControl || Boolean(CTRL_SUB[n.subrole]));
  };
  for (const w of windows || []) walk(w, [], null, null);
  // Shortest unique ref: the last segment, then more of the path, then an occurrence number.
  const segsOf = (e) => e.full.split(' > ');
  const refFor = (e, k) => segsOf(e).slice(-k).join(' > ');
  for (const e of out) {
    const segs = segsOf(e);
    let k = 1;
    const clash = (n) => out.some((o) => o !== e && refFor(o, n) === refFor(e, n));
    while (k < segs.length && clash(k)) k++;
    // identical all the way up (two "OK" buttons side by side): the short ref plus an occurrence number
    if (clash(k)) k = 1;
    e.ref = (scope ? `${scope} > ` : '') + refFor(e, k);
  }
  const counts = new Map();
  for (const e of out) {
    const c = (counts.get(e.ref) || 0) + 1;
    counts.set(e.ref, c);
    if (c > 1) e.ref = `${e.ref}#${c}`;
  }
  const kept = out.slice(0, max);
  kept.forEach((e, i) => { e.i = i; });
  const past = out.slice(max);
  unread.push(...past.filter((e) => e.unread === true || e.role === 'securetextfield').map((e) => e.ref));
  return { elements: kept, dropped: past.length, unshown: [...unshown, ...past.map(publicEl)], unread, dates, notGiven: [...notGiven], mayMiss: [...mayMiss] };
}

// The element an input names: "#12", an exact ref, or (replays) a unique suffix match on the full path.
export function findElement(elements, want) {
  if (want == null) return { error: 'no element named' };
  const w = String(want).trim();
  const m = w.match(/^#(\d+)$/);
  if (m) { const e = elements.find((x) => x.i === Number(m[1])); return e ? { e } : { error: `#${m[1]} isn't on this screen (0-${elements.length - 1})` }; }
  const exact = elements.find((x) => x.ref === w);
  if (exact) return { e: exact };
  const base = w.replace(/#\d+$/, '');
  const nth = Number((w.match(/#(\d+)$/) || [])[1] || 1);
  const hits = elements.filter((x) => x.full === base || x.full.endsWith(` > ${base}`) || x.ref.replace(/#\d+$/, '') === base);
  if (hits.length === 1 || (hits.length > 1 && /#\d+$/.test(w) && hits[nth - 1])) return { e: hits.length === 1 ? hits[0] : hits[nth - 1], fuzzy: true };
  if (hits.length > 1) return { error: `"${w}" matches ${hits.length} elements: ${hits.slice(0, 5).map((x) => x.ref).join(', ')}` };
  // a bare label ("Edit field") names the one element that carries it
  const named = elements.filter((x) => x.label === w);
  if (named.length === 1) return { e: named[0], fuzzy: true };
  if (named.length > 1) return { error: `"${w}" labels ${named.length} elements: ${named.slice(0, 5).map((x) => x.ref).join(', ')}` };
  return { error: `"${w}" isn't on this screen` };
}

// ---------- the screen (pure) ----------

const obj = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
export const KEY_PATTERN = '^((cmd|command|shift|alt|option|opt|ctrl|control|fn)\\+)*([a-z0-9]|return|enter|tab|space|delete|backspace|escape|esc|forwarddelete|home|end|pageup|pagedown|left|right|up|down|f[1-9]|f1[0-2]|[-=\\[\\];\',./`\\\\])$';
const publicEl = ({ at: _a, full: _f, flat: _l, ...e }) => e;

const firstFew = (all) => (all.length > 5 ? [...all.slice(0, 5), `${all.length - 5} more`] : all);

export function uiScreen({ host, layer = 'ax', front = null, target = null, window = null, alerts = [], elements = [], dropped = 0, menus = [], apps = [], installed = [], gate = null, ax = null, prot = null, secrets = [], truncated = false, ms = null, errors = [], now = Date.now(), note = null, accessory = [], unshown = null, unread = [], cutShort = false, menusRead = true, dates = [], notGiven = [], hidden = false, slow = false, mayMiss = [], windowUnread = [] }) {
  const pub = elements.map(publicEl);
  const refsWith = (c) => elements.filter((e) => (e.can || []).includes(c)).map((e) => e.ref);
  const idx = (c) => elements.filter((e) => (e.can || []).includes(c)).map((e) => `#${e.i}`);
  const enumOf = (c) => [...refsWith(c), ...idx(c)];
  const appName = target?.name || front?.name || null;
  const state = {
    layer,
    app: target ? { name: target.name, bundle: target.bundle || null, pid: target.pid, front: Boolean(front && target.pid === front.pid), ...(hidden ? { hidden: true } : {}) } : null,
    window: window ? { title: window.title || null, frame: window.frame || null, ...(window.minimized ? { minimized: true } : {}) } : null,
    alerts,
    elements: pub,
  };
  if (dates.length) state.dates = dates; // date fields that can't be pressed or typed into as they are
  if (prot) state.protected = prot;
  // Windows of menu-bar and agent apps on the screen (not in the app list): `hackamore ls <app>` drives them.
  if (accessory.length) state.accessory = accessory.map((a) => ({ app: a.name, pid: a.pid, windows: a.windows.map((w) => ({ title: w.title, frame: w.frame })) }));
  if (ax) state.ax = ax;
  if (note) state.note = note;
  // One hash for all that is on the screen but not above. Missing: this read can't tell a change there.
  if (unshown) state.unshown_text = sha12(unshown);
  if (menus.length) state.menus = [...new Set(menus.map((m) => m.split(' > ')[0]))];
  const actions = [];
  // Reins' action shape: { name, title, input, from }. `from` is the node that offers it: the window (or app) for
  // what acts on the screen, the app for its menus, and "mac" for switching apps.
  const here = window?.title || appName || 'screen';
  const fromOf = (name) => (name === 'menu' ? appName || 'app' : name === 'open_app' || name === 'activate' ? 'mac' : here);
  const add = (name, input, title) => actions.push({ name, title, input, from: fromOf(name) });
  const appScope = { app: { type: 'string', enum: apps.map((a) => a.name) } };
  const drivable = layer !== 'none' && !(prot && !prot.read);
  if (drivable && elements.length) {
    add('click', obj({ element: { type: 'string', enum: enumOf('click') }, count: { type: 'integer', minimum: 1, maximum: 3 }, button: { type: 'string', enum: ['left', 'right'] }, ...appScope }, ['element']), 'press it (AXPress), or click its centre when it has no press action; count 2 opens');
    const sv = enumOf('set_value');
    if (sv.length) add('set_value', obj({ element: { type: 'string', enum: sv }, value: { type: 'string' }, ...appScope }, ['element', 'value']), 'set a text field, checkbox or slider directly');
    const pf = elements.filter((e) => (e.can || []).includes('perform'));
    if (pf.length) add('perform', obj({ element: { type: 'string', enum: enumOf('perform') }, action: { type: 'string', enum: [...new Set(pf.flatMap((e) => e.actions))] }, ...appScope }, ['element', 'action']), 'an accessibility action other than press (AXShowMenu, AXIncrement, AXOpen, …)');
    const sc = enumOf('scroll');
    if (sc.length) add('scroll', obj({ element: { type: 'string', enum: sc }, direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] }, amount: { type: 'integer', minimum: 1, maximum: 50 }, ...appScope }, ['element', 'direction']), 'scroll a list, table or page (lines)');
  }
  if (layer === 'pixels' && elements.length) {
    // pixels: click also takes raw coordinates in the screenshot's pixel space
    const c = actions.find((a) => a.name === 'click');
    if (c) { c.input.properties.x = { type: 'integer', minimum: 0, maximum: 20000 }; c.input.properties.y = { type: 'integer', minimum: 0, maximum: 20000 }; c.input.required = []; }
  }
  if (drivable && !(prot && prot.read === false)) {
    add('type_text', obj({ text: { type: 'string', minLength: 1 }, element: { type: 'string', enum: enumOf('type_text') }, ...appScope }, ['text']), 'type into the focused field, or into `element` after focusing it (never a password: see type_secret)');
    add('press_key', obj({ key: { type: 'string', pattern: KEY_PATTERN }, ...appScope }, ['key']), 'one key or combination, e.g. "cmd+w", "return", "shift+tab"');
    if (secrets.length) add('type_secret', obj({ keychain_item: { type: 'string', enum: secrets }, keychain_account: { type: 'string', minLength: 1, maxLength: 256 }, element: { type: 'string', enum: enumOf('type_secret') } }, ['keychain_item']), 'type a secret read on that Mac from its Keychain by item name (named in the owner\'s config), and by `keychain_account` where one service holds several accounts; the value never leaves that Mac');
  }
  if (drivable && menus.length) add('menu', obj({ item: { type: 'string', enum: menus }, ...appScope }, ['item']), 'choose a menu-bar item (Menu > Item) without opening the menu');
  if (layer !== 'none') {
    const inst = installed.filter((n) => !PROTECTED.some((p) => p.name === n && !p.read));
    if (inst.length) add('open_app', obj({ app: { type: 'string', enum: inst } }, ['app']), 'open (or bring forward) an installed app');
    const others = apps.filter((a) => a.pid !== front?.pid && !PROTECTED.some((p) => (p.match.test(a.bundle || '') || p.name === a.name) && !p.read)).map((a) => a.name);
    if (others.length) add('activate', obj({ app: { type: 'string', enum: others } }, ['app']), 'bring a running app to the front');
  }
  const winTitle = window?.title || null;
  return {
    focus: winTitle || appName || 'screen',
    path: ['mac', host, ...(appName ? [appName] : []), ...(winTitle ? [winTitle] : [])],
    state,
    // person is context, not state: its idle seconds tick, and state changes only when the screen does
    context: { as_of: new Date(now).toISOString(), ms, person: gate ? { active: !gate.open, idle_s: gate.idle ?? null, why: gate.why } : null, truncated: truncated || dropped > 0 || undefined, dropped: dropped || undefined, ...(cutShort ? { cut_short: true } : {}), ...(slow ? { too_slow: true } : {}), ...(unread.length ? { unread: firstFew([...new Set(unread)]) } : {}), ...(mayMiss.length ? { may_miss: [...new Set(mayMiss)].sort() } : {}), ...(windowUnread.length ? { window_unread: windowUnread } : {}), ...(notGiven.length ? { not_given: [...new Set(notGiven)].sort() } : {}), ...(menusRead ? {} : { menus_read: false }), front: front ? front.name : null, running: apps.map((a) => a.name), errors },
    actions,
  };
}

// ---------- validation ----------

export async function validateInput(schema, input) {
  for (const [k, sub] of Object.entries(schema.properties || {})) {
    if (sub.pattern && typeof input[k] === 'string' && !new RegExp(sub.pattern, 'i').test(input[k])) return { path: `$.${k}`, message: `$.${k}: ${JSON.stringify(input[k])} isn't a key or combination like "cmd+w"` };
  }
  // `element` is checked against the live screen (findElement), so a replayed ref may match by suffix.
  const loose = { ...schema, properties: Object.fromEntries(Object.entries(schema.properties || {}).map(([k, v]) => [k, k === 'element' ? { type: 'string' } : v])) };
  return validateSchema(loose, input);
}

// ---------- revisions, packing and diffs (pure) ----------
// What crosses the bus is small: element enums are sent as {"$from":"<capability>"} and rebuilt from the elements
// (pack/unpack), and after the first screen only what changed is sent (diffView/applyDiff against the rev the
// caller already holds). Each Hub message is one HTTP post, so bytes are time.

const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export function revOf(view) {
  const { context: _c, rev: _r, ...rest } = view;
  return createHash('sha256').update(JSON.stringify(rest)).digest('hex').slice(0, 12);
}

export function pack(view) {
  const actions = view.actions.map((a) => {
    const e = a.input?.properties?.element;
    if (!e?.enum) return a;
    const cap = a.name === 'type_text' || a.name === 'type_secret' || a.name === 'set_value' || a.name === 'perform' || a.name === 'scroll' ? a.name : 'click';
    return { ...a, input: { ...a.input, properties: { ...a.input.properties, element: { type: 'string', $from: cap } } } };
  });
  return { ...view, actions };
}

export function unpack(view) {
  const els = view.state?.elements || [];
  const enumOf = (c) => [...els.filter((e) => (e.can || []).includes(c)).map((e) => e.ref), ...els.filter((e) => (e.can || []).includes(c)).map((e) => `#${e.i}`)];
  const actions = (view.actions || []).map((a) => {
    const e = a.input?.properties?.element;
    if (!e?.$from) return a;
    return { ...a, input: { ...a.input, properties: { ...a.input.properties, element: { type: 'string', enum: enumOf(e.$from) } } } };
  });
  return { ...view, actions };
}

export function diffView(prev, next) {
  const d = { rev: next.rev, since: prev.rev };
  for (const k of ['focus', 'path', 'context']) if (!eq(prev[k], next[k])) d[k] = next[k];
  const ps = prev.state || {}, ns = next.state || {};
  const st = {}, gone = [];
  for (const k of new Set([...Object.keys(ps), ...Object.keys(ns)])) {
    if (k === 'elements') continue;
    if (!(k in ns)) gone.push(k); else if (!eq(ps[k], ns[k])) st[k] = ns[k];
  }
  if (Object.keys(st).length) d.state = st;
  if (gone.length) d.state_del = gone;
  const strip = ({ i: _i, ...e }) => e;
  const pm = new Map((ps.elements || []).map((e) => [e.ref, e]));
  const nm = new Map((ns.elements || []).map((e) => [e.ref, e]));
  const put = [...nm.values()].filter((e) => !pm.has(e.ref) || !eq(strip(pm.get(e.ref)), strip(e))).map(strip);
  const del = [...pm.keys()].filter((r) => !nm.has(r));
  const order = (ns.elements || []).map((e) => e.ref);
  if (put.length) d.put = put;
  if (del.length) d.del = del;
  if (!eq((ps.elements || []).map((e) => e.ref), order)) d.order = order;
  const pa = new Map((prev.actions || []).map((a) => [a.name, a]));
  const aput = (next.actions || []).filter((a) => !eq(pa.get(a.name), a));
  const names = (next.actions || []).map((a) => a.name);
  if (aput.length) d.actions_put = aput;
  if (!eq([...pa.keys()], names)) d.actions_order = names;
  return d;
}

export function applyDiff(prev, d) {
  if (d.since !== prev.rev) throw new Error(`diff is against ${d.since}, have ${prev.rev}`);
  const state = { ...(prev.state || {}), ...(d.state || {}) };
  for (const k of d.state_del || []) delete state[k];
  const m = new Map((prev.state?.elements || []).map((e) => [e.ref, e]));
  for (const r of d.del || []) m.delete(r);
  for (const e of d.put || []) m.set(e.ref, e);
  const order = d.order || (prev.state?.elements || []).map((e) => e.ref);
  state.elements = order.map((r, i) => ({ i, ...m.get(r), i }));
  const am = new Map((prev.actions || []).map((a) => [a.name, a]));
  for (const a of d.actions_put || []) am.set(a.name, a);
  const actions = (d.actions_order || (prev.actions || []).map((a) => a.name)).map((n) => am.get(n));
  return { focus: d.focus ?? prev.focus, path: d.path ?? prev.path, state, context: d.context ?? prev.context, actions, rev: d.rev };
}

// The parts of the screen's `window` a read can miss, and the actions that are offered only for what the elements are.
const WINDOW_PARTS = { title: ['AXTitle'], frame: ['AXPosition', 'AXSize'] };
const ELEMENT_ACTIONS = ['click', 'set_value', 'perform', 'scroll'];
const NO_ELEMENTS = 'this window exposes no accessibility elements (canvas or Electron?): try --layer pixels';
const MENUS_SLOW = 'menus: the app was too slow to check every item';
// Why a change could be there without this screen showing it, or null when nothing on it goes unread.
function unreadPart(view) {
  const s = view.state || {};
  if (s.layer === 'none') return "this Mac's screen can't be read";
  if (s.layer === 'ax' && s.protected?.read === false) return `${s.app?.name || 'this app'} is protected, so it isn't read`;
  const c = view.context || {}, errors = c.errors || [];
  if (errors.some((e) => /^(tree|front|windows|apps|extras):/.test(e))) return "the app or this Mac didn't answer in time";
  const menus = errors.find((e) => /^menus:/.test(e));
  if (menus) return menus === MENUS_SLOW ? 'the app was too slow to check every menu item' : 'not every menu item could be read';
  if (c.cut_short) return 'the window holds more than one read covers, or the app was too slow to read all of it';
  if (c.unread?.length) return `the app didn't give everything in a form this read can take: ${c.unread.join(', ')}`;
  if (c.too_slow) return 'the app was too slow to check every answer it left empty';
  if ((s.alerts || []).some((a) => a.text === undefined)) return "a system alert is up, and its text isn't read";
  if ((s.elements || []).some((e) => e.role === 'securetextfield' || e.unread === true)) return 'what a password field holds is never read';
  if (s.layer === 'ax' && s.window && !(s.elements || []).length) return 'this window gives no elements to read';
  if (!s.unshown_text) return 'this read came from an older hackamore that leaves things out without saying so, such as dates and selected text (update it there: hackamore agent install)';
  return null;
}
const menuItemsOf = (v) => (v.actions || []).find((a) => a.name === 'menu')?.input?.properties?.item?.enum || [];

// Whether two reads of one element differ in what both of them got.
function differs(a, b) {
  const skip = new Set(['i', 'unread', ...[a, b].flatMap((e) => (Array.isArray(e.unread) ? e.unread : [])).flatMap((k) => PART_KEYS[k] || [k])]);
  const known = (e) => Object.entries(e).filter(([k]) => !skip.has(k)).sort(([x], [y]) => (x < y ? -1 : 1));
  return !eq(known(a), known(b)) || (a.unread === true) !== (b.unread === true);
}

// Date fields have no ref, so they are matched here: first the ones that are just as they were, then the ones that only
// moved, then by name in order. `changed` are new or different, `gone` had no match.
export function dateChanges(was = [], now = []) {
  const old = [...was], left = [...now], changed = new Set();
  const take = (alike, isChange) => {
    for (const d of [...left]) {
      const k = old.findIndex((o) => alike(o, d));
      if (k < 0) continue;
      if (isChange(old[k], d)) changed.add(d);
      old.splice(k, 1);
      left.splice(left.indexOf(d), 1);
    }
  };
  const still = ({ frame: _f, ...d }) => d;
  take(eq, () => false);
  take((o, d) => eq(still(o), still(d)), differs);
  take((o, d) => o.label === d.label, differs);
  return { changed: now.filter((d) => changed.has(d) || left.includes(d)), gone: old };
}

// Two reads with different hashes and nothing to tell: true only when what the reply names as not compared (`reason`:
// menus, or what the app doesn't give) is all they differ in.
function explained(held, next, reason) {
  const rest = (v) => { const { elements = [], menus: _m, dates: _d, ...state } = v.state || {}; return [v.focus, v.path, state, elements.map((e) => e.ref), (v.actions || []).filter((a) => a.name !== 'menu')]; };
  const [a, b] = [held, next].map((v) => v.state?.dates || []);
  return reason && eq(rest(held), rest(next)) && a.length === b.length && a.every((x, i) => !differs(x, b[i]));
}

// What `--diff` prints: `held` is the last screen this caller read, `next` the screen now, both packed. Each command is
// its own process, so the comparison is made here, against the screen kept on disk, and never needs the Mac to
// remember an earlier one. Context that ticks on every read (as_of, ms, the person's idle seconds) is left out.
// `same` is said only when nothing differs and both reads could have told. `unsure` says what they couldn't tell.
// What went unread is never told as a change: an element that isn't listed now may still be there (`not_found`).
export function screenChanges(held, next) {
  if (!held?.rev || !next?.rev) return { why: 'no earlier screen was read here' };
  const what = (v) => (v.state?.layer === 'none' ? 'one that could not be read' : `${v.state?.app?.name || 'no app'}${v.state?.layer === 'pixels' ? ' (pixels)' : ''}`);
  if (what(held) !== what(next)) return { why: `the last screen read here was ${what(held)}, and this one is ${what(next)}` };
  const { context: _c, rev, since, ...d } = diffView(held, next);
  const drop = (o, k) => { if (d[o]) { delete d[o][k]; if (!Object.keys(d[o]).length) delete d[o]; } };

  // Menus: only a difference between two reads that both have them is a change, and it is told item by item.
  const noMenus = [held, next].some((v) => v.context?.menus_read === false);
  const was = menuItemsOf(held), now = menuItemsOf(next);
  drop('state', 'menus');
  const missable = new Set([held, next].flatMap((v) => v.context?.may_miss || []));
  // elements past the last one listed were read, so they only keep an element that isn't found from being called gone
  const past = [held, next].some((v) => v.context?.dropped);
  const mayBeThere = (role) => past || missable.has('*') || missable.has(role);
  const roleIn = (ref) => ref.split(' > ').at(-1).split(/[[#]/)[0];
  if (d.put) {
    const was = new Map((held.state?.elements || []).map((e) => [e.ref, e]));
    d.put = d.put.filter((e) => !was.has(e.ref) || differs(was.get(e.ref), e));
    if (!d.put.length) delete d.put;
  }
  // a date field that lost the focus is no longer an element, but it is still there
  if (d.del) { d.del = d.del.filter((ref) => !(next.state?.dates || []).some((x) => ref.split(' > ').at(-1).replace(/#\d+$/, '') === seg('datetimearea', x.label))); if (!d.del.length) delete d.del; }
  let lost = (d.del || []).filter((ref) => mayBeThere(roleIn(ref)));
  // an unnamed container that is listed in one read only is in the refs of what it holds, so those may only be renamed
  const listed = new Set((held.state?.elements || []).map((e) => e.ref));
  const fresh = (d.put || []).map((e) => e.ref).filter((ref) => !listed.has(ref) && mayBeThere(roleIn(ref)));
  if ([...lost, ...fresh].some((ref) => !ref.split(' > ').at(-1).includes('['))) lost = [...(d.del || [])];
  if (lost.length) { d.del = d.del.filter((ref) => !lost.includes(ref)); if (!d.del.length) delete d.del; }
  const partial = past || lost.length > 0 || missable.has('*');
  if (d.order && partial) {
    const [a, b] = [held, next].map((v) => (v.state?.elements || []).map((e) => e.ref));
    const both = new Set(a.filter((ref) => b.includes(ref)));
    if (missable.has('*') || eq(a.filter((ref) => both.has(ref)), b.filter((ref) => both.has(ref)))) delete d.order;
  }
  drop('state', 'dates');
  const dates = dateChanges(held.state?.dates, next.state?.dates);
  if (dates.changed.length) d.state = { ...d.state, dates: dates.changed };
  if (dates.gone.length) { if (mayBeThere('datetimearea')) lost.push(...dates.gone.map((x) => seg('date', x.label))); else d.dates_gone = dates.gone.map(({ label, value }) => ({ label, value })); }
  if (lost.length) d.not_found = lost;
  // a window, alert or app list one of the reads didn't get is no change either
  const failed = (v, what) => (v.context?.errors || []).some((e) => e.startsWith(`${what}:`));
  const noAnswer = (what) => failed(held, what) || failed(next, what);
  const windowMissed = new Set([held, next].flatMap((v) => v.context?.window_unread || []));
  const forget = (k) => { drop('state', k); if (d.state_del) d.state_del = d.state_del.filter((x) => x !== k); };
  if (windowMissed.has('title')) {
    delete d.focus; delete d.path;
    // a pane is protected by its title; an app that is never read is protected whatever its windows say
    if (![held, next].some((v) => v.state?.protected?.read === false)) forget('protected');
  }
  if (windowMissed.has('all') || (missable.has('*') && [held, next].every((v) => [undefined, NO_ELEMENTS].includes(v.state?.note)))) forget('note');
  if (windowMissed.has('all')) {
    drop('state', 'window');
    const app = ({ hidden: _h, ...x } = {}) => x;
    if (noAnswer('tree') && eq(app(held.state?.app), app(next.state?.app))) drop('state', 'app');
  } else if (windowMissed.size && d.state?.window) {
    const [a, b] = [held, next].map((v) => v.state?.window && Object.fromEntries(Object.entries(v.state.window).filter(([k]) => !windowMissed.has(k))));
    if (eq(a, b)) drop('state', 'window'); else d.state.window = b;
  }
  if (noAnswer('windows')) { drop('state', 'alerts'); forget('accessory'); }
  if (d.state_del) { d.state_del = d.state_del.filter((k) => !['menus', 'unshown_text', 'dates'].includes(k)); if (!d.state_del.length) delete d.state_del; }
  // told elsewhere (menus; the elements themselves), or not known in one of the reads
  const untold = new Set(['menu', ...(partial ? ELEMENT_ACTIONS : []), ...(noAnswer('apps') || noAnswer('front') ? ['activate'] : [])]);
  const named = (v) => (v.actions || []).map((a) => a.name).filter((n) => !untold.has(n));
  // An action names its window, the elements it takes and the apps it can go to. What one of the reads missed of those is
  // left out of the comparison, and out of an action that is told because something else in it changed.
  const unseenApps = new Set(noAnswer('windows') ? [held, next].flatMap((v) => (v.state?.accessory || []).map((a) => a.app)) : []);
  const seenApps = (names) => names.filter((n) => !unseenApps.has(n));
  const known = (a) => {
    if (a.name === 'open_app') return a; // the installed apps, whatever the windows say
    const { element, app, ...properties } = a.input?.properties || {};
    if (element && !missable.size) properties.element = element;
    if (app && !noAnswer('apps')) properties.app = app.enum ? { ...app, enum: seenApps(app.enum) } : app;
    const { from, ...rest } = a;
    return { ...rest, ...(windowMissed.has('title') && a.name !== 'activate' ? {} : { from }), input: { ...a.input, properties } };
  };
  if (d.actions_put) {
    const old = new Map((held.actions || []).map((a) => [a.name, a]));
    d.actions_put = d.actions_put.filter((a) => !untold.has(a.name)).map((a) => (old.has(a.name) ? known(a) : a)).filter((a) => !old.has(a.name) || !eq(a, known(old.get(a.name))));
    if (!d.actions_put.length) delete d.actions_put;
  }
  if (eq(named(held), named(next))) delete d.actions_order;
  if (!noMenus && !eq(was, now)) {
    const added = now.filter((m) => !was.includes(m)), gone = was.filter((m) => !now.includes(m));
    d.menus = { ...(added.length ? { added } : {}), ...(gone.length ? { gone } : {}), ...(added.length || gone.length ? {} : { reordered: true }) };
  }

  const hashes = [held, next].map((v) => v.state?.unshown_text);
  drop('state', 'unshown_text');
  if (hashes[0] && hashes[1] && hashes[0] !== hashes[1]) d.unshown = missable.size || [held, next].some((v) => v.context?.unread || v.context?.too_slow) ? 'something this screen leaves out changed, or went unread in one of the reads' : next.state.layer === 'pixels' ? `text this screen leaves out changed: too faint to be sure of, or past the first ${MAX_ELEMENTS}` : `something this screen leaves out changed: a tooltip, a progress or scroll bar, the name, place or state (selected, turned off) of something that isn't listed, or an element past the first ${MAX_ELEMENTS}`;

  const { as_of: _a, ms: _m, person: pp, cut_short: _s, unread: _v, too_slow: _x, may_miss: _y, window_unread: _wu, not_given: ng1 = [], menus_read: _r, ...before } = held.context || {};
  const { as_of: _b, ms: _n, person: np, cut_short: _t, unread: _w, too_slow: _z, may_miss: _q, window_unread: _wv, not_given: ng2 = [], menus_read: _u, ...after } = next.context || {};
  const context = {};
  if (pp?.active !== np?.active) context.person = np ?? null;
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) if (!eq(before[k], after[k])) context[k] = after[k] ?? null;

  if (noAnswer('apps') || (context.running && eq(...[held, next].map((v) => seenApps(v.context?.running || []))))) delete context.running;
  if (noAnswer('front')) delete context.front;

  const now1 = unreadPart(next), then = unreadPart(held);
  // what the app holds back even when all is well doesn't make a screen uncertain, but it is what `same` doesn't cover
  const notGiven = [...new Set([...ng1, ...ng2])].sort();
  const quiet = !Object.keys(d).length && !Object.keys(context).length;
  const unsure = now1 ?? (then ? `in the earlier read, ${then}` : quiet && rev !== since && !explained(held, next, noMenus || notGiven.length > 0) ? "the two reads differ in something this reply can't name" : null);
  const same = !unsure && quiet;
  return { diff: { rev, since, ...d, ...(same ? { same: true } : {}), ...(same && notGiven.length ? { not_given: notGiven } : {}), ...(same && next.state?.layer === 'pixels' ? { compared: 'the text found in the picture' } : {}), ...(unsure ? { unsure } : {}), ...(noMenus ? { left_out: ['menus'] } : {}), ...(Object.keys(context).length ? { context } : {}) } };
}

// ---------- reading this Mac (runs next to the engine) ----------

export function installedApps(dirs = ['/Applications', '/System/Applications', '/System/Applications/Utilities', path.join(os.homedir(), 'Applications')]) {
  const out = new Map();
  for (const d of dirs) {
    let names = [];
    try { names = fs.readdirSync(d); } catch { continue; }
    for (const n of names) if (n.endsWith('.app') && !out.has(n.slice(0, -4))) out.set(n.slice(0, -4), path.join(d, n));
  }
  return out;
}

// Accessory and agent apps (menu-bar apps, LSUIElement apps such as OneDrive) aren't in the regular app list; a
// window of theirs on the screen makes them visible and drivable (a first-run window of such an app sat on the screen
// where `ls` couldn't see it). Not the system's own chrome, and not menu-bar items (layer 25+).
export const SYSTEM_OWNERS = new Set(['Window Server', 'Dock', 'Control Center', 'ControlCenter', 'SystemUIServer', 'Notification Center', 'NotificationCenter', 'TextInputMenuAgent', 'TextInputSwitcher', 'Spotlight', 'loginwindow', 'WindowManager', 'Wallpaper', 'UserNotificationCenter', 'universalAccessAuthWarn', 'SecurityAgent', 'CoreServicesUIAgent', 'screencaptureui', 'Screenshot', 'Siri', 'AirPlayUIAgent', 'Menu Bar', 'Accessibility', 'talagent', 'ViewBridgeAuxiliary', 'Open and Save Panel Service', 'CursorUIViewService', 'AutoFill', 'universalcontrol', 'Universal Control', 'Ouro Reins Agent']);
export function accessoryApps(windows = [], apps = []) {
  const regular = new Set(apps.map((a) => a.pid));
  const by = new Map();
  for (const w of windows) {
    if (regular.has(w.pid) || SYSTEM_OWNERS.has(w.owner) || !w.owner || (w.layer || 0) >= 25 || (w.layer || 0) < 0) continue;
    const f = w.frame || [];
    if (!(f[2] >= 120 && f[3] >= 60)) continue;
    if (!by.has(w.pid)) by.set(w.pid, { pid: w.pid, name: w.owner, accessory: true, windows: [] });
    by.get(w.pid).windows.push({ title: w.title || null, frame: f, layer: w.layer || 0 });
  }
  return [...by.values()];
}

export const isAlert = (w) => (w.owner === 'UserNotificationCenter' && w.layer >= 8) || ['SecurityAgent', 'universalAccessAuthWarn', 'CoreServicesUIAgent'].includes(w.owner);

export function pickApp(apps, want) {
  if (!want) return null;
  const w = String(want).toLowerCase();
  return apps.find((a) => (a.bundle || '').toLowerCase() === w) || apps.find((a) => a.name.toLowerCase() === w) || apps.find((a) => a.name.toLowerCase().startsWith(w)) || null;
}

function missingApp(app, apps, installed) {
  const distance = (a, b) => {
    let row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (const [i, c] of [...a].entries()) {
      const next = [i + 1];
      for (let j = 0; j < b.length; j++) next.push(Math.min(next[j] + 1, row[j + 1] + 1, row[j] + (c === b[j] ? 0 : 1)));
      row = next;
    }
    return row[b.length];
  };
  const installedName = installed.find((name) => name.toLowerCase() === String(app).toLowerCase());
  const nearest = apps.map((a) => ({ name: a.name, d: distance(String(app).toLowerCase(), a.name.toLowerCase()) })).sort((a, b) => a.d - b.d)[0];
  const command = `hackamore do open_app '${JSON.stringify({ app: installedName || app }).replace(/'/g, "'\\''")}'`;
  const fix = installedName || !nearest || nearest.d > 2
    ? `open it with ${command}, then try again`
    : `use the running app ${JSON.stringify(nearest.name)}, or open the intended app with ${command}`;
  return { ok: false, refused: 'app-not-running', message: `${app} isn't running. Fix: ${fix}` };
}

export const promptDecisionsFor = () => loadConfig().prompt_decisions;
export const secretRulesFor = () => loadConfig().secret_rules;
// What type_secret may name on the accessibility layer: the plain items and the scoped ones.
export const secretsFor = () => { const c = loadConfig(); return [...new Set([...c.secrets, ...c.secret_rules.map((r) => r.item)])]; };
// A KVM's pixel layer never gets a scoped secret: a scoped secret is typed only where this Mac's accessibility tree
// shows which dialog asks for it.
export const pixelSecretsFor = () => { const c = loadConfig(); return c.secrets.filter((i) => !c.secret_rules.some((r) => r.item === i)); };

// May a scoped secret be typed here? null when it may, otherwise the reason it may not. Pure: `state` is a screen's
// `state` (src/ax.mjs uiScreen), `el` the field named. The dialog must be in front, nothing else may be asking for
// attention on top of it, the field must be a password field, the app must be the rule's app, and the dialog must say
// what the rule expects. `elements` are the screen's own, with each text on one line (`flat`), which is what a rule matches.
export function secretRuleVerdict(rule, state, el, elements = state?.elements) {
  const app = state?.app;
  if (!app || !new RegExp(rule.app, 'i').test(app.bundle || '')) return `${rule.item} is scoped to one dialog, and ${app?.name || 'this app'} isn't it`;
  if (!app.front) return `${rule.item} is typed only into ${app.name} while it is in front`;
  if (state.protected) return `${app.name}: ${state.protected.why}`;
  if ((state.alerts || []).length) return `${rule.item} is not typed while a system alert is on the screen`;
  if (!el || el.role !== 'securetextfield' || el.alert) return `${rule.item} is typed only into a password field of that dialog`;
  if (rule.window && !new RegExp(rule.window, 'i').test(state.window?.title || '')) return `${rule.item} is scoped to a window titled like ${rule.window}`;
  const re = new RegExp(rule.text, 'i');
  const said = [state.window?.title, ...(elements || []).filter((e) => ['statictext', 'heading'].includes(e.role)).flatMap((e) => [e.label, e.flat ?? clean(e.value, 120)])].filter(Boolean);
  if (!said.some((t) => re.test(String(t)))) return `${rule.item} is scoped to a dialog that says "${rule.text}", and this one doesn't say it in the part that is checked: its title and the start of each text and heading`;
  return null;
}

export const GRANT_STEP = 'a person turns on "Ouro Reins Agent" in System Settings > Privacy & Security > Accessibility: hackamore agent grant --person-here';
export const PERMISSION_FIX = 'once per Mac, a person turns on "Ouro Reins Agent" in System Settings > Privacy & Security > Accessibility (and Screen & System Audio Recording for its pixel layer); `hackamore agent grant --person-here` raises the macOS dialog that opens that page. macOS asks for the Mac\'s password there, which agents never type, and agents never flip this setting themselves';

// Per-process warm state: a resident process keeps it between requests, which is most of why a call is fast.
export function newCache() { return { trust: null, trustAt: 0, installed: null, installedAt: 0, secrets: null, menus: new Map(), last: null, views: new Map() }; }
let CACHED = newCache();
export function resetCache() { CACHED = newCache(); }

// The gate's facts from the engine (one in-process call) instead of two ioreg spawns; ioreg if the engine can't.
export async function gateMachine(E) {
  const r = await E.req('idle').catch(() => null);
  if (r?.ok) return { idle: r.idle, locked: r.locked, why: r.why, user: r.user, now: r.now };
  const G = await import('./gate.mjs');
  return G.readMachine();
}

export function rememberView(view, cache = CACHED, keep = 24) {
  cache.views.set(view.rev, view);
  while (cache.views.size > keep) cache.views.delete(cache.views.keys().next().value);
}

// Everything a look learns, including the hidden element addresses. deps are injected by tests.
export async function look({ app = null, menus = true, host = 'local', me = null, eng = null, gateRead = null, gateState = null, installed = installedApps, menuAgeMs = 5000, cache = CACHED } = {}) {
  const t0 = Date.now();
  const E = eng || (await engine());
  const G = await import('./gate.mjs');
  const now = Date.now();
  if (!cache.trust || now - cache.trustAt > 10000 || cache.trustOf !== E) { cache.trust = await trustOf(E); cache.trustAt = now; cache.trustOf = E; }
  if (!cache.installed || now - cache.installedAt > 60000) { cache.installed = installed(); cache.installedAt = now; }
  cache.secrets ??= secretsFor(me);
  const trust = { ...cache.trust, engine: E.kind || 'child' };
  const gm = gateRead ? gateRead() : await gateMachine(E);
  const gv = G.ownedVerdict(gm, gateState ? gateState() : G.loadState());
  const gate = { ...gv, idle: gm.idle };
  // The app list changes rarely; the front app is one cheap call every time.
  const errors = [];
  const answer = (what, r) => { if (r.ok === false || r.unread) errors.push(`${what}: ${r.error || 'not all of it could be read'}${r.message ? ` (${r.message})` : ''}`); return r; };
  const askApps = async () => {
    cache.apps = answer('apps', await E.req('apps')); cache.appsAt = cache.apps.ok === false ? 0 : now;
    // A named app is looked up in this list, with the bundle its protection goes by: without the list, stop here.
    if (app && !listRead(cache.apps, 'apps')) throw listUnread(E, 'app', cache.apps);
  };
  if (app || !cache.apps || now - cache.appsAt > 2000) await askApps();
  const frontR = answer('front', await E.req('front'));
  const winsR = answer('windows', await E.req('windows'));
  const apps = [...(cache.apps.apps || [])];
  const front = frontR.front || cache.apps.front || null;
  if (front && !apps.some((a) => a.pid === front.pid)) await askApps();
  const accessory = accessoryApps(winsR.windows || [], cache.apps.apps || []);
  if (accessory.length) apps.push(...accessory.filter((x) => !apps.some((a) => a.pid === x.pid)));
  const inst = [...cache.installed.keys()].sort();
  const alertWins = (winsR.windows || []).filter(isAlert);
  const base = { host, front, apps, installed: inst, gate, errors, secrets: cache.secrets, accessory };
  const finish = (view, extra) => { view.rev = revOf(view); view.context.ms = Date.now() - t0; return { trust, base, view, apps, front, gate, installedMap: cache.installed, ...extra }; };
  if (!trust.ax) {
    return finish(uiScreen({ ...base, layer: 'none', ax: { trusted: false, engine: trust.engine, screen_capture: Boolean(trust.screen_capture), fix: PERMISSION_FIX }, note: 'no accessibility tree here: hackamore ls --layer pixels works where a pixel driver exists (this Mac\'s own screen once the agent may record it, or a KVM through housesitter)' }), { elements: [], menuMap: new Map() });
  }
  // A menu-bar app with no window on the screen (OneDrive signed out) is found by its process name.
  if (app && !pickApp(apps, app) && /^[\w .-]{1,60}$/.test(app)) {
    const { spawnSync } = await import('node:child_process');
    const pid = Number(String(spawnSync('/usr/bin/pgrep', ['-x', app], { encoding: 'utf8', timeout: 2000 }).stdout || '').split('\n')[0]);
    if (pid > 0) apps.push({ pid, name: app, accessory: true, windows: [] });
  }
  const target = app ? pickApp(apps, app) : front;
  if (app && !target) {
    // menu-bar apps are only in the window list
    if (!listRead(winsR, 'windows')) throw listUnread(E, 'window', winsR);
    const refusal = missingApp(app, apps, inst);
    return finish(uiScreen({ ...base, layer: 'ax', ax: { trusted: true, engine: trust.engine }, note: refusal.message }), { elements: [], menuMap: new Map(), target: null, refusal });
  }
  const prot0 = protection(target);
  const elements = [];
  let dropped = 0, window = null, truncated = false, prot = prot0, menuItems = [], menuMap = new Map();
  const alerts = [];
  const unshown = [], unread = [], dates = [], notGiven = [], mayMiss = [];
  let hidden = false, slow = false, windowUnread = [];
  let exact = true, cutShort = false, menusRead = Boolean(menus);
  // Blocking alerts first: they are what a person would see on top.
  for (const aw of alertWins) {
    const a = { owner: aw.owner, title: aw.title || null };
    if (aw.owner === 'UserNotificationCenter') {
      const t = await E.req('tree', { pid: aw.pid, maxDepth: 12, budgetMs: 600 });
      if (!t.ok) { answer('tree', t); mayMiss.push('*'); }
      const text = textsOf(t.windows || []).join(' · ');
      a.text = text.slice(0, 400);
      const pr = prune(t.windows || [], { pid: aw.pid, scope: 'alert', whole: Boolean(t.whole_text) });
      unshown.push(...pr.unshown, ...pr.dates); unread.push(...(t.unread || []), ...pr.unread); notGiven.push(...pr.notGiven); mayMiss.push(...pr.mayMiss);
      slow ||= Boolean(t.unchecked);
      exact &&= Boolean(t.whole_text && t.all_values);
      cutShort ||= Boolean(t.truncated);
      const hasSecure = pr.elements.some((e) => e.role === 'securetextfield');
      elements.push(...pr.elements.map((e) => ({ ...e, alert: { owner: aw.owner, text: a.text, hasSecure } })));
    }
    alerts.push(a);
  }
  if (target && (!prot0 || prot0.read)) {
    const t = await E.req('tree', { pid: target.pid, maxDepth: 40, maxChildren: 120, maxNodes: 3000, budgetMs: 1500 });
    if (!t.ok) base.errors.push(`tree: ${t.error}${t.message ? ` (${t.message})` : ''}`);
    truncated = Boolean(t.truncated);
    const w0 = (t.windows || [])[0];
    window = w0 ? { title: w0.title || null, frame: w0.frame || null, minimized: Boolean(w0.minimized) } : null;
    hidden = Boolean(t.hidden);
    if (!t.ok || (t.unread || []).includes("the app's windows")) windowUnread = ['all', 'title'];
    else if (w0) {
      const missedIn = (list) => Object.keys(WINDOW_PARTS).filter((k) => missedAny(new Set(list), WINDOW_PARTS[k]));
      windowUnread = [...missedIn(missedOf(w0)), ...((t.unread || []).includes('whether a window is minimized') ? ['minimized'] : [])];
      unread.push(...missedIn(w0.unread || []).map((k) => `the window's ${k === 'frame' ? 'place' : k}`));
    }
    prot = protection(target, window?.title) || prot0;
    const pr = prune(t.windows || [], { pid: target.pid, max: MAX_ELEMENTS - elements.length, whole: Boolean(t.whole_text) });
    elements.push(...pr.elements);
    unshown.push(...pr.unshown, ...(t.focus_outside ? [['focus', t.focus_outside]] : []));
    unread.push(...(t.unread || []), ...pr.unread); notGiven.push(...pr.notGiven); dates.push(...pr.dates); mayMiss.push(...pr.mayMiss);
    slow ||= Boolean(t.unchecked || w0?.unchecked);
    // nothing or not all of it was read
    if (!t.ok || truncated || (t.unread || []).includes("the app's windows")) mayMiss.push('*');
    exact &&= Boolean(t.whole_text && t.all_values);
    cutShort ||= truncated;
    // A menu-bar app's status items (AXExtrasMenuBar): pressing one opens its menu or panel, no pointer.
    if (target.accessory) {
      const x = await E.req('extras', { pid: target.pid }).catch((e) => ({ ok: false, error: e.message }));
      if (!x.ok) errors.push(`extras: ${x.error || 'no answer'}`);
      if (x.unread) unread.push(`the status items of ${target.name}`);
      if (!x.ok || x.unread) mayMiss.push('menubaritem');
      slow ||= Boolean(x.unchecked);
      for (const it of x.extras || []) {
        const missed = missedOf(it), parts = partsMissed(it, missed);
        const label = it.title || it.desc || target.name;
        unshown.push([...['title', 'desc', 'value', 'help'].map((k) => exactText(it, k)), inOrder(it.other || {}), stateOf(it, false)]);
        for (const a of it.not_given || []) notGiven.push(`${ATTR_NAMES[a] || a} of menubaritem`);
        if (it.unread) unread.push(`menubaritem[${label}]`);
        if (nameless(it)) unread.push(`menubaritem[${label}] (its name)`);
        if (nameless(it) || nameMissed(it, missed)) mayMiss.push('menubaritem');
        elements.push({ role: 'menubaritem', label, full: `menu bar > menubaritem[${label}]`, ref: `menu bar > menubaritem[${label}]`, at: { pid: target.pid, p: it.p }, ...(it.frame ? { frame: it.frame } : {}), can: ['click'], ...(parts.length ? { unread: parts } : {}) });
      }
    }
    dropped = pr.dropped;
    if (menus) {
      let mc = cache.menus.get(target.pid);
      if (!mc || now - mc.at >= menuAgeMs) {
        const m = await E.req('menus', { pid: target.pid, depth: 1 });
        const items = [], map = new Map();
        let missed = false;
        for (const top of m.menus || []) {
          if (/^apple$/i.test(top.title)) continue;
          missed ||= Boolean(top.unread) || (top.items || []).some((it) => it.unread);
          if (!top.title) continue;
          for (const it of top.items || []) {
            if (it.enabled === false || it.submenu || it.unread || !it.title) continue;
            const k = `${top.title} > ${it.title}`;
            if (!map.has(k)) { map.set(k, { pid: target.pid, p: it.p }); items.push(k); }
          }
        }
        const failed = m.ok === false ? `menus: ${m.error}${m.message ? ` (${m.message})` : ''}` : !missed ? null : m.unchecked ? MENUS_SLOW : 'menus: not every menu item could be read';
        mc = { at: now, items, map, failed };
        cache.menus.set(target.pid, mc);
      }
      menuItems = mc.items; menuMap = mc.map;
      if (mc.failed) { base.errors.push(mc.failed); menusRead = false; }
    }
  }
  elements.forEach((e, i) => { e.i = i; });
  const note = prot && !prot.read ? `not read: ${prot.why}`
    : !window && target ? `${target.name} has no window on this screen (none open, minimized, or on another Space): open one with menu/press_key, or activate it`
      : !elements.length ? NO_ELEMENTS : null;
  const view = uiScreen({ ...base, layer: 'ax', target, window, alerts, elements, dropped, menus: menuItems, prot, truncated, note, unshown: exact ? unshown : null, unread, cutShort, menusRead, dates, notGiven, hidden, slow, mayMiss, windowUnread, ax: { trusted: true, engine: trust.engine, screen_capture: Boolean(trust.screen_capture) } });
  // The screen's identity (front app, window, alerts), without the elements, values and frames, which can keep
  // streaming (a folder filling in, a window animating) long after the action has landed.
  const sig = createHash('sha256').update(JSON.stringify([view.focus, window?.title, front?.pid, alerts.map((a) => a.owner)])).digest('hex').slice(0, 12);
  const L = finish(view, { elements, menuMap, target, prot, window, at: Date.now(), sig });
  cache.last = L;
  return L;
}

// ---------- acting ----------

// The gate around one action, with src/gate.mjs's own rules (ownedVerdict, init/pre/post): open only when nobody but us
// has touched the Mac for idleMin seconds; our own marked input doesn't count, a person's does and stops us.
// `background` (the background class): an action that moves no pointer and changes no focus or front app (an AXPress
// on a dialog of an app that isn't in front, an AX value set there) runs while a person is active, without marks,
// since it makes no input event, so it is never blocked on a human. fn gets { background: true } then.
export async function gated(fn, { idleMin = 90, read, io, ours = null, background = false }) {
  const G = await import('./gate.mjs');
  const m = await read();
  let s = G.mergeOurs(io.load(), ours, m.now);
  const v = G.ownedVerdict(m, s, { idleMin });
  // A locked screen isn't a person at it: its own refusal, so the caller can unlock it and retry (the `onLocked` hook).
  if (m.locked) return { refused: 'screen-locked', message: `the screen is locked (${m.why || 'locked'}). Fix: unlock the screen; hackamore never types a password.` };
  if (!v.open && background) return { r: await fn({ background: true }), background: true };
  if (!v.open) return { refused: 'person-active', message: `someone is using this Mac: ${v.why}. Fix: wait until it has been idle ${idleMin} s (hackamore gate check); never drive a screen a person is using. What runs anyway: an AX press or value set in an app that isn't in front (the background class).` };
  if (!s || s.stop || s.mark == null || G.verdict(m, { idleMin }).open) {
    const i = G.step('init', m, null, { idleMin });
    if (!i.ok) return { refused: 'person-active', message: i.msg };
    s = i.state;
  }
  const pre = G.step('pre', m, s, { idleMin });
  io.save(pre.state);
  if (!pre.ok) return { refused: 'person-active', message: pre.msg };
  const r = await fn({ background: false });
  io.save(G.step('post', await read(), pre.state, { idleMin }).state);
  return { r };
}

// The Keychain lookup for an item: its rule's service and account, else the item name as the service. `account` picks
// one of several accounts a service holds; a rule's own account can't be swapped for another (secretAccountRefusal).
export function keychainArgs(item, { account = null, rules = secretRulesFor() } = {}) {
  const rule = rules.find((r) => r.item === item);
  const acct = rule?.account || account || null;
  return ['find-generic-password', '-s', rule ? rule.service : item, ...(acct ? ['-a', acct] : []), '-w'];
}
export function secretAccountRefusal(item, account, rules = secretRulesFor()) {
  const rule = rules.find((r) => r.item === item);
  return account && rule?.account && rule.account !== account ? `${item} is pinned to one Keychain account in the owner's config; keychain_account can't name another` : null;
}

function keychainSecret(item, { account = null, rules = secretRulesFor() } = {}) {
  return new Promise((resolve) => {
    const args = keychainArgs(item, { account, rules });
    const p = spawn('/usr/bin/security', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    p.stdout.on('data', (b) => { out += b; });
    p.on('close', (code) => resolve(code === 0 ? out.replace(/\n$/, '') : null));
    p.on('error', () => resolve(null));
  });
}

// After an action: read until the screen stops changing. A press is synchronous in AX, so most screens are final
// on the first read; one confirming read 30 ms later catches a second wave. Nothing changed: poll up to quietMs.
// Done when the action shows: the identity (sig: front app, window, alerts) changed and holds for one more read, or
// only the content changed (a value, a toggle), which needs no confirming. Nothing yet: poll until quietMs.
// Elements may keep streaming in after that; the reply has the latest read, and the next ls has the rest.
// probeFn, when given, confirms a changed identity cheaply (the window server's list: front app and its windows, no
// question to the app, ~1 ms) instead of a second full read, which waits on an app still busy animating.
export async function settle(lookFn, pre, { quietMs = 100, maxMs = 800, waitFor = null, sleepFn = sleep, now = Date.now, probeFn = null } = {}) {
  const t0 = now();
  const preSig = typeof pre === 'object' ? pre.sig ?? pre.view?.rev : pre;
  const preRev = typeof pre === 'object' ? pre.view?.rev : pre;
  const sigOf = (L) => L.sig ?? L.view.rev;
  let cur = await lookFn();
  for (;;) {
    if (now() - t0 > maxMs) return cur;
    if (waitFor && !waitFor(cur)) { await sleepFn(40); cur = await lookFn(); continue; }
    if (sigOf(cur) !== preSig) {
      const p1 = probeFn ? await probeFn() : null;
      await sleepFn(30);
      if (probeFn && p1 === (await probeFn())) return cur;
      const nx = await lookFn();
      if (sigOf(nx) === sigOf(cur)) return nx;
      cur = nx; continue;
    }
    if (cur.view.rev !== preRev) return cur;
    if (now() - t0 >= quietMs) return cur;
    await sleepFn(30);
    cur = await lookFn();
  }
}

// The window server's view of the screen: the front app and every normal window's owner and frame.
export async function windowProbe(E) {
  const [f, w] = await Promise.all([E.req('front'), E.req('windows')]);
  return JSON.stringify([f.front?.pid, (w.windows || []).filter((x) => x.layer === 0).map((x) => [x.pid, x.frame])]);
}

// One action on this Mac. Returns { code, reply } with Reins' exit codes (0 ok, 2 refused, 1 failed) and the look
// after it (L), so a batch can chain without reading the screen twice.
export async function act(action, input = {}, opts = {}) {
  const { app = null, idleMin = 90, eng = null, gateRead = null, gateIO = null, me = null, host = 'local', installed = installedApps, secret = keychainSecret, cache = CACHED, settleMode = 'full', gateState = null, ours = null, menuAgeMs } = opts;
  const E = eng || (await engine());
  const G = await import('./gate.mjs');
  const T0 = Date.now();
  const ms = {};
  const target = action === 'open_app' ? app : input.app || app;
  const lookOpts = { host, me, eng: E, gateRead, gateState, installed, menuAgeMs, cache };
  // The screen we act on: the last look if it is this app's and fresh (a batch's previous step, or the ls just
  // before), otherwise a new one. A stale path is caught below and read again.
  const fresh = async () => look({ ...lookOpts, app: target });
  let L = cache.last;
  const front = L ? (await E.req('front')).front : null;
  const usable = !target && L && !L.refusal && Date.now() - L.at < 5000 && L.front?.pid === front?.pid;
  if (!usable) L = await fresh();
  ms.read = Date.now() - T0;
  const refuse = (refused, message, extra = {}) => ({ code: 2, L, reply: { ok: false, refused, message, ...extra } });
  if (L.view.state.layer === 'none') return refuse('permission-missing', `no accessibility permission on this Mac. Fix: ${PERMISSION_FIX}.`);
  if (L.refusal) return { code: 2, L, reply: L.refusal };
  const reqApp = pickApp(L.apps || [], input.app || target);
  if ((action === 'open_app' || action === 'activate') && input.app) {
    const p = PROTECTED.find((x) => x.name === input.app || x.match.test(reqApp?.bundle || ''));
    if (p && !p.read) return refuse('app-protected', `${input.app}: ${p.why}`);
  }
  const offered = L.view.actions.find((a) => a.name === action);
  if (!offered) {
    const pr = L.prot || (reqApp && protection(reqApp));
    if (pr && !pr.read) return refuse('app-protected', `${pr.app}: ${pr.why}`);
    const names = L.view.actions.map((a) => a.name);
    return refuse('action-unavailable', `${action} isn't available on ${L.view.focus}. Fix: use one of: ${names.join(', ') || '(none)'}.`, { available: names });
  }
  const { settle_ms: settleIn, ...rest } = input;
  const bad = await validateInput(offered.input, rest);
  if (bad) return refuse('input-invalid', bad.message, { path: bad.path, schema: offered.input });
  const resolveEl = () => {
    if (input.element == null) return { e: null };
    const f = findElement(L.elements, input.element);
    if (f.error) return f;
    const el = f.e;
    const need = action === 'type_text' ? ['type_text', 'set_value'] : [action];
    if (!need.some((c) => (el.can || []).includes(c)) && !(action === 'click' && el.frame)) return { error: `${el.ref} can't ${action} (it can: ${(el.can || []).join(', ') || 'nothing'})` };
    return f;
  };
  let f = resolveEl();
  if (f.error && usable) { L = await fresh(); f = resolveEl(); }
  if (f.error) return refuse('input-invalid', `$.element: ${f.error}`, { path: '$.element' });
  let el = f.e;
  // A caller that has its own policy for the prompts it raised (opts.promptVerdict) may let a click run while a
  // person is active: it is a press, and the policy answers only what it would answer by itself.
  let promptClass = false;
  if (el?.alert) {
    const decisions = opts.decisions ?? promptDecisionsFor();
    const ok = alertClickAllowed({ alertText: el.alert.text, button: el.label, hasSecureField: el.alert.hasSecure, owner: el.alert.owner, decisions });
    const pv = opts.promptVerdict ? opts.promptVerdict({ owner: el.alert.owner, text: el.alert.text, buttons: L.elements.filter((e) => e.alert && e.alert.text === el.alert.text && e.role === 'button').map((e) => e.label), hasSecure: el.alert.hasSecure, decisions }) : null;
    promptClass = action === 'click' && Boolean(pv) && pv.answer === el.label;
    if (action !== 'click' || !(ok.ok || promptClass)) return refuse('app-protected', `alert: ${pv?.answer && pv.answer !== el.label ? `for this prompt agents answer "${pv.answer}" (${pv.why})` : ok.why || pv?.why || 'only clicks answer an alert'}`);
  } else if (L.prot && !['open_app', 'activate'].includes(action)) {
    return refuse('app-protected', `${L.prot.app}: ${L.prot.why}`);
  }
  if (action === 'type_secret') {
    const rules = opts.secretRules ?? secretRulesFor();
    const pinned = secretAccountRefusal(input.keychain_item, input.keychain_account, rules);
    if (pinned) return refuse('input-invalid', `$.keychain_account: ${pinned}`, { path: '$.keychain_account' });
    const rule = rules.find((r) => r.item === input.keychain_item);
    const why = rule ? secretRuleVerdict(rule, L.view.state, el, L.elements) : null;
    if (why) return refuse('app-protected', why);
  }
  if (action === 'type_text' && el?.role === 'securetextfield') return refuse('input-invalid', '$.element: a password field takes type_secret (a Keychain item name), never text', { path: '$.element' });
  let pid = el?.at?.pid || L.target?.pid;
  const background = L.target && L.front && L.target.pid !== L.front.pid;
  const BG_PERFORM = [...PRESSY, 'AXCancel', 'AXIncrement', 'AXDecrement'];
  const bgClass = promptClass || (background && !el?.alert && (
    (action === 'click' && el && input.button !== 'right' && ((input.count || 1) === 1 || (input.count === 2 && (el.actions || []).includes('AXOpen'))))
    || (action === 'perform' && BG_PERFORM.includes(input.action))
    || (action === 'set_value' && el && el.role !== 'securetextfield')));
  // The pointer never moves for an app that isn't in front, whatever the gate says: a click or scroll at its
  // coordinates lands on whatever is in front there (a background double-click once fell back to a pointer click
  // on the live screen). Such actions are AX-only or they fail.
  const pointer = (op, a) => (background && !el?.alert
    ? { ok: false, error: 'pointer-in-background', message: `${el?.ref || action}: ${L.target?.name || 'this app'} isn't in front, so this would move the pointer over another app. Fix: use an AX action (click with count 1 presses it; perform), or activate the app first when nobody is at the Mac` }
    : E.req(op, a));
  const run = async ({ background: quiet = false } = {}) => {
    switch (action) {
      case 'click': {
        const acts = el.actions || [];
        const count = input.count || 1;
        if (input.button === 'right') return el.frame ? pointer('click', { x: center(el.frame)[0], y: center(el.frame)[1], button: 'right' }) : { ok: false, error: 'no-frame' };
        if (count === 2 && acts.includes('AXOpen')) return { ...(await E.req('perform', { pid, path: el.at.p, action: 'AXOpen' })), how: 'AXOpen' };
        if (count === 1 && el.alert) {
          // A prompt: press it first (no pointer); the pointer only when nobody is at the Mac and macOS ignored the press.
          const viaAx = await E.req('perform', { pid, path: el.at.p, action: 'AXPress' });
          await sleep(300);
          const still = ((await E.req('windows')).windows || []).some((w) => w.pid === el.at.pid && isAlert(w));
          if (viaAx.ok && !still) return { ...viaAx, how: 'AXPress' };
          if (quiet) return { ok: false, error: 'needs-hardware', message: `macOS ignored the press on ${el.ref} and a person is at the Mac, so it isn't clicked with the pointer` };
        }
        if (count === 1 && !el.alert) {
          const viaAx = await E.req('perform', { pid, path: el.at.p, action: 'AXPress' });
          if (viaAx.ok) return { ...viaAx, how: 'AXPress' };
          if (quiet) return { ...viaAx, how: 'AXPress' };
        }
        if (!el.frame) return { ok: false, error: 'no-press-no-frame', message: `${el.ref} has no press action and no frame to click` };
        const [x, y] = center(el.frame);
        if (quiet) return { ok: false, error: 'person-active', message: `${el.ref} has no AX press here, and a pointer click needs nobody at the Mac` };
        const pc = await pointer('click', { x, y, count });
        return pc.ok ? { ...pc, how: `click at ${Math.round(x)},${Math.round(y)}` } : pc;
      }
      case 'perform': return E.req('perform', { pid, path: el.at.p, action: input.action });
      case 'set_value': {
        const v = el.role === 'checkbox' || el.role === 'switch' ? /^(1|true|on|yes)$/i.test(input.value) : input.value;
        return E.req('set', { pid, path: el.at.p, value: v });
      }
      case 'scroll': {
        const [x, y] = center(el.frame);
        const n = input.amount || 5;
        return pointer('scroll', { x, y, dy: input.direction === 'up' ? n : input.direction === 'down' ? -n : 0, dx: input.direction === 'left' ? n : input.direction === 'right' ? -n : 0 });
      }
      case 'type_text': {
        if (el) { const fo = await E.req('focus', { pid, path: el.at.p }); if (!fo.ok) await E.req('perform', { pid, path: el.at.p, action: 'AXPress' }); }
        return E.req('type', { text: input.text, ...(background ? { pid } : {}) }, 15000);
      }
      case 'type_secret': {
        if (!(L.base.secrets || []).includes(input.keychain_item)) return { ok: false, error: 'not-allowed' };
        const s = await secret(input.keychain_item, { account: input.keychain_account ?? null, ...(opts.secretRules ? { rules: opts.secretRules } : {}) });
        if (s == null) return { ok: false, error: 'no-keychain-item', message: `no Keychain item "${input.keychain_item}"${input.keychain_account ? ` for account "${input.keychain_account}"` : ''} on this Mac` };
        if (el) await E.req('focus', { pid, path: el.at.p });
        const r = await E.req('type', { text: s }, 15000);
        return { ok: r.ok, error: r.error };
      }
      case 'press_key': return E.req('key', { combo: input.key, ...(background ? { pid } : {}) });
      case 'menu': {
        const m = L.menuMap.get(input.item);
        return m ? E.req('perform', { pid: m.pid, path: m.p, action: 'AXPress' }) : { ok: false, error: 'no-menu-item' };
      }
      case 'open_app': {
        const p = L.installedMap.get(input.app);
        return p ? E.req('open', { path: p }, 10000) : { ok: false, error: 'not-installed' };
      }
      case 'activate': {
        const a = pickApp(L.apps, input.app);
        return a ? E.req('raise', { pid: a.pid }) : { ok: false, error: 'not-running' };
      }
      default: return { ok: false, error: 'unknown-action' };
    }
  };
  const io = gateIO || { load: G.loadState, save: G.saveState };
  const t1 = Date.now();
  let tRun = 0;
  // The element moved between the read and the act (a list refilling under a search): read again, act once more.
  const runFresh = async (mode) => {
    let x = await run(mode);
    if (x.error === 'no-element' && el) {
      L = await fresh();
      const f2 = resolveEl();
      if (!f2.error && !f2.e.alert) { el = f2.e; pid = el.at?.pid || L.target?.pid; x = await run(mode); }
    }
    return x;
  };
  const g = await gated(async (mode) => { const t = Date.now(); const x = await runFresh(mode); tRun = Date.now() - t; return x; }, { idleMin, read: gateRead ? async () => gateRead() : () => gateMachine(E), io, ours, background: bgClass });
  if (g.refused) return refuse(g.refused, g.message);
  const r = g.r;
  ms.act = tRun; ms.gate = Date.now() - t1 - tRun;
  const t2 = Date.now();
  const switching = action === 'open_app' || action === 'activate';
  const nextApp = switching ? null : (target || (L.target?.pid !== L.front?.pid ? L.target?.pid && L.target.name : null));
  const wantFront = switching ? input.app : null;
  if (switching) cache.menus.clear();
  const after = await (settleMode === 'none' ? look({ ...lookOpts, app: nextApp })
    : settle(() => look({ ...lookOpts, app: nextApp }), L, {
      quietMs: settleIn ?? (switching ? 300 : 100),
      maxMs: switching ? 4000 : 800,
      waitFor: wantFront ? (x) => x.front?.name === wantFront || x.front?.name?.toLowerCase().startsWith(String(wantFront).toLowerCase()) : null,
      probeFn: () => windowProbe(E),
    })).catch((e) => { if (e.engineDown) e.message = `${action} may have run, but then ${e.message}`; throw e; });
  ms.settle = Date.now() - t2; ms.total = Date.now() - T0;
  const bg = g.background ? { background: true } : {};
  if (!r.ok) return { code: 1, L: after, reply: { ok: false, failed: 'action-failed', action, message: r.message || r.error || 'failed', on: el?.ref || null, ms, ...bg } };
  return { code: 0, L: after, reply: { ok: true, action, on: el?.ref || null, how: r.how || null, ms, ...bg } };
}

// A batch step's `until`: Reins' dotted paths into the screen, plus `@<element>.<field>` (`@<element>` alone: it's
// on the screen), which names an element the way `element` does (ref, label or #index), so a condition survives
// the indexes moving as a screen fills in. A value with line breaks matches as it is, or with each break written as a
// space: journeys saved before values kept their breaks have it that way.
const visibleText = (s) => String(s).replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
const visibleElement = (elements, name) => {
  const found = findElement(elements, name);
  if (!found.error) return found;
  return findElement(elements.map((e) => ({ ...e, ref: visibleText(e.ref ?? ''), full: visibleText(e.full ?? ''), label: e.label == null ? e.label : visibleText(e.label) })), visibleText(name));
};

export function uiHolds(until, L, holds) {
  if (!until) return true;
  const plain = {};
  for (const [k, want] of Object.entries(until)) {
    // "$contains": "<text>": the screen shows it (a label or value, OCR's lines on the pixel layer). Case and
    // symbols count, so a typed field can be checked character for character.
    if (k === '$contains') {
      const norm = (t) => visibleText(t ?? '').replace(/\s+/g, ' ').trim();
      const w = norm(want);
      const texts = (L.elements || []).flatMap((e) => [e.label, e.flat ?? e.value]).filter((t) => t != null).map(norm).filter(Boolean);
      if (!(texts.some((t) => t.includes(w)) || texts.join(' ').includes(w))) return false;
      continue;
    }
    if (!k.startsWith('@')) { plain[k] = want; continue; }
    const m = k.slice(1).match(/^(.*?)(?:\.(value|label|enabled|focused|selected|role|frame))?$/);
    const f = visibleElement(L.elements || [], m[1]);
    const got = !m[2] ? !f.error : f.error ? undefined : m[2] === 'enabled' ? f.e.enabled !== false : m[2] === 'focused' || m[2] === 'selected' ? Boolean(f.e[m[2]]) : f.e[m[2]];
    const comparable = (v) => typeof v === 'string' ? visibleText(v) : v;
    if (JSON.stringify(comparable(got)) !== JSON.stringify(comparable(want)) && !(m[2] === 'value' && f.e?.flat !== undefined && comparable(f.e.flat) === comparable(want))) return false;
  }
  if (holds(plain, L.view)) return true;
  if (!(L.elements || []).some((e) => e.flat !== undefined)) return false;
  const elements = (L.view.state?.elements || []).map((e, i) => (L.elements[i]?.flat === undefined ? e : { ...e, value: L.elements[i].flat }));
  const oneLine = { ...L.view, state: { ...L.view.state, elements } };
  return Object.entries(plain).every(([k, want]) => holds({ [k]: want }, L.view) || holds({ [k]: want }, oneLine));
}

export function untilMessage(until, L, holds) {
  const [key, want] = Object.entries(until).find(([k, v]) => !uiHolds({ [k]: v }, L, holds)) || [];
  let observed;
  if (key === '$contains') {
    const texts = (L.elements || []).flatMap((e) => [e.label, e.value]).filter((v) => typeof v === 'string').slice(0, 8).map((v) => v.slice(0, 120));
    observed = `the screen showed ${texts.length ? JSON.stringify(texts) : 'no text'}`;
  } else if (key?.startsWith('@')) {
    const m = key.slice(1).match(/^(.*?)(?:\.(value|label|enabled|focused|selected|role|frame))?$/);
    const f = visibleElement(L.elements || [], m[1]);
    if (f.error) observed = f.error;
    else if (!m[2]) observed = `${m[1]} is present`;
    else {
      const got = m[2] === 'enabled' ? f.e.enabled !== false : m[2] === 'focused' || m[2] === 'selected' ? Boolean(f.e[m[2]]) : f.e[m[2]];
      observed = got == null ? `${m[1]} has no ${m[2]}` : `${key} was ${JSON.stringify(got)}`;
    }
  } else {
    const got = key?.split('.').reduce((o, k) => o == null ? undefined : o[k], L.view);
    observed = `${key} was ${got === undefined ? 'absent' : JSON.stringify(got)}`;
  }
  return `until ${key} expected ${JSON.stringify(want)}; ${observed}. Earlier steps may have run. Fix: inspect the screen with hackamore ls and adjust the condition`;
}

// Many steps in one call: each { action, input, app?, until?, timeout_ms? }, or only { until } to wait. A step's
// `until` ({ "<dotted path into the screen>": value }, as in Reins' journeys) is polled here on the Mac, so a form
// fill or a whole journey is one round trip. Stops at the first refusal, failure or unmet until.
export async function batch(steps, opts = {}) {
  const E = opts.eng || (await engine());
  const t0 = Date.now();
  const results = [];
  let L = null, code = 0, reply = null, at = null;
  try {
    if (opts.app) {
      L = await look({ ...opts, eng: E });
      if (L.refusal) return { code: 2, L, reply: { ...L.refusal, steps: results, ms: Date.now() - t0 } };
    }
    for (const [n, s] of (steps || []).entries()) {
      const ts = Date.now();
      at = { n, ...(s.action ? { action: s.action } : { until: s.until }) };
      if (s.action) {
        const last = n === (steps.length - 1);
        const r = await act(s.action, s.input || {}, { ...opts, eng: E, app: s.app || opts.app, settleMode: last || s.until ? 'full' : 'none' });
        L = r.L || L;
        results.push({ n, action: s.action, ok: r.code === 0, on: r.reply.on ?? null, how: r.reply.how ?? undefined, ms: Date.now() - ts, ...(r.code ? { refused: r.reply.refused, failed: r.reply.failed, message: r.reply.message, path: r.reply.path } : {}) });
        if (r.code) { code = r.code; reply = r.reply; break; }
      }
      if (s.until) {
        const end = Date.now() + (s.timeout_ms ?? 2000);
        const target = s.app || opts.app;
        if (!L || (target && pickApp(L.apps || [], target)?.pid !== L.target?.pid)) L = await look({ ...opts, eng: E, app: target });
        if (L.refusal) { code = 2; reply = L.refusal; break; }
        const ok = (x) => uiHolds(s.until, x, holds);
        while (!ok(L) && Date.now() < end) { await sleep(20); L = await look({ ...opts, eng: E, app: target }); if (L.refusal) break; }
        if (L.refusal) { code = 2; reply = L.refusal; break; }
        if (!ok(L)) {
          code = 1;
          const message = untilMessage(s.until, L, holds);
          results.push({ n, until: s.until, ok: false, failed: 'until-not-met', message, ms: Date.now() - ts });
          reply = { ok: false, failed: 'until-not-met', message, step: n, until: s.until };
          break;
        }
        if (!s.action) results.push({ n, until: s.until, ok: true, ms: Date.now() - ts });
      }
    }
    L = L || (await look({ ...opts, eng: E }));
  } catch (e) {
    if (!e.engineDown) throw e;
    // the steps that ran are still told, without a screen: there is none to read
    const failed = { ok: false, failed: 'action-failed', message: e.message };
    if (at && results.at(-1)?.n !== at.n) results.push({ ...at, ...failed });
    return { code: 1, L: null, reply: { ...failed, steps: results, ms: Date.now() - t0 } };
  }
  return { code, L, reply: { ok: code === 0, ...(reply || {}), steps: results, ms: Date.now() - t0 } };
}

// ---------- the wire op (what a transport carries) ----------
// args: { cmd: ls|do|batch, app, menus, action, input, steps, idle, since, layer, host }. The reply (stdout, one
// JSON line) is { code, reply, screen } where screen is { rev, view } or { rev, diff } against `since`.

export function wireScreen(view, since, cache = CACHED) {
  const p = pack(view);
  rememberView(p, cache);
  const prev = since && cache.views.get(since);
  if (prev && prev.rev !== p.rev) return { rev: p.rev, diff: diffView(prev, p) };
  if (prev) return { rev: p.rev, same: true, context: p.context };
  return { rev: p.rev, view: p };
}

// Where the keyboard's focus is on this Mac: the front app and the role of its focused element (never its value or
// text), read even for apps whose content is protected, because it only decides whether keystrokes may be sent.
export async function focusFacts(E) {
  const f = (await E.req('front')).front;
  if (!f) return { ok: false, front: null, focused_role: null };
  const t = f.pid ? await E.req('tree', { pid: f.pid, maxNodes: 1500, maxDepth: 40, budgetMs: 1200 }, 4000) : {};
  // The focused node's subrole tells a password field (AXSecureTextField) from a plain one.
  // The app's AXFocusedUIElement decides the role; among nodes flagged focused (a window's last focus keeps its flag), the
  // one with that role, latest in reading order (a sheet comes after its window), gives the subrole.
  const focused = [];
  const walk = (n) => { if (!n) return; if (n.focused) focused.push(n); for (const c of n.children || []) walk(c); };
  for (const w of t.windows || []) walk(w);
  const role = t.focused_role || null;
  const node = [...focused].reverse().find((n) => n.role === role) || null;
  // An authentication sheet draws its fields in another process, so the app reports the sheet itself as focused; the
  // frames of its password fields let the pixel layer confirm the focus ring on the one meant (ui-pixels).
  const sheetSecure = [];
  const inSheet = (n, sheet) => { if (!n) return; const sh = sheet || n.role === 'AXSheet'; if (sh && (n.subrole === 'AXSecureTextField' || n.role === 'AXSecureTextField') && n.frame) sheetSecure.push(n.frame); for (const c of n.children || []) inSheet(c, sh); };
  if (role === 'AXSheet') for (const w of t.windows || []) inSheet(w, false);
  // The system-wide focused element reaches into the process that draws the sheet's fields.
  const sys = (await E.req('sysfocus').catch(() => null))?.focused || null;
  const secure = await secureInput().catch(() => null);
  return { ok: true, front: { name: f.name, bundle: f.bundle || null, pid: f.pid }, focused_role: role, focused_subrole: node?.subrole || null, system_focus: sys ? { ...sys, front: f.name, front_bundle: f.bundle || null, secure_input: secure } : null, ...(role === 'AXSheet' ? { sheet_secure: sheetSecure } : {}) };
}

// macOS turns on Secure Event Input while a password field has the keyboard focus, and names the process that owns
// it (kCGSSessionSecureInputPID). A password field drawn in another process (an authentication sheet's remote view)
// is invisible to accessibility; this still shows it is the one taking the keys. { pid, name } or null.
const run = (cmd, args) => new Promise((resolve) => { const c = spawn(cmd, args); let o = ''; c.stdout.on('data', (d) => { o += d; }); c.on('error', () => resolve('')); c.on('close', () => resolve(o)); });
export async function secureInput({ exec = run } = {}) {
  const m = /"kCGSSessionSecureInputPID"=(\d+)/.exec(await exec('/usr/sbin/ioreg', ['-l', '-w', '0', '-d', '1']));
  if (!m) return null;
  const name = (await exec('/bin/ps', ['-p', m[1], '-o', 'comm='])).trim();
  return { pid: Number(m[1]), name: path.basename(name) || null };
}

// ---------- windows across a restart ----------
// An app restarted by a tool must come back where the person keeps it: same display, frame and full-screen state.
export async function appWindows(E, bundle) {
  const a = await E.req('apps');
  if (!listRead(a, 'apps')) return { ok: false, error: a.error || 'apps-unread', message: listUnread(E, 'app', a).message, bundle };
  const app = a.apps.find((x) => x.bundle === bundle);
  if (!app) return { ok: false, error: 'not-running', bundle };
  const r = await E.req('appwindows', { pid: app.pid });
  return { ok: !!r.ok, pid: app.pid, windows: r.windows || [] };
}

// Pure: which saved window each current one becomes (same title first, then by order), and what to set.
export function placementPlan(saved, current) {
  const left = [...saved];
  const steps = [];
  for (const w of current) {
    let i = left.findIndex((s) => s.title && s.title === w.title);
    if (i < 0) i = 0;
    const want = left.splice(i, 1)[0];
    if (!want) break;
    if (want.fullscreen) { if (!w.fullscreen) steps.push({ index: w.index, attr: 'AXFullScreen', value: true }); continue; }
    if (w.fullscreen) steps.push({ index: w.index, attr: 'AXFullScreen', value: false });
    const [x, y, wd, ht] = want.frame;
    if (!w.frame || w.frame[0] !== x || w.frame[1] !== y) steps.push({ index: w.index, attr: 'AXPosition', value: { x, y } });
    if (!w.frame || w.frame[2] !== wd || w.frame[3] !== ht) steps.push({ index: w.index, attr: 'AXSize', value: { w: wd, h: ht } });
  }
  return steps;
}

export async function placeWindows(E, bundle, saved, { sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const now = await appWindows(E, bundle);
  if (!now.ok) return now;
  const steps = placementPlan(saved, now.windows);
  const results = [];
  for (const st of steps) {
    // Position before size: a size that runs off the old display is clipped until the window has moved.
    const r = await E.req('set', { pid: now.pid, path: `w${st.index}`, attr: st.attr, value: st.value });
    results.push({ ...st, ok: !!r.ok, error: r.error || null });
    if (st.attr === 'AXFullScreen') await sleep(1500);
  }
  const after = await appWindows(E, bundle);
  const left = placementPlan(saved, after.windows || []);
  return { ok: left.length === 0, steps: results, windows: after.windows, unmet: left };
}

// One request as a transport carries it: { cmd: ls|do|batch|gate|focus|windows|place, ... } in, { exit, stdout } out,
// where stdout is one JSON line { code, reply, screen, ms }. `screen` is { rev, view } or { rev, diff } against `since`.
// `ctx` is passed on to look, act and batch: a caller's own hooks (promptVerdict, decisions) or fakes.
export async function busHandler(a = {}, { me = null, ...ctx } = {}) {
  const t0 = Date.now();
  const out = (code, reply, view) => ({ exit: code, stdout: JSON.stringify({ code, reply, screen: view ? wireScreen(view, a.since) : null, ms: Date.now() - t0 }) + '\n' });
  try {
    if (a.cmd === 'gate') return out(0, { ok: true, gate: await gateMachine(await engine()) });
    if (a.layer === 'pixels') {
      if (a.app || a.input?.app || (Array.isArray(a.steps) && a.steps.some((s) => s?.app || s?.input?.app))) return out(2, pixelAppRefusal());
      const P = await import('./pixels.mjs');
      const E = await engine();
      const drv = await P.localDriver(E);
      if (!drv) return out(2, { ok: false, refused: 'permission-missing', message: 'this Mac\'s agent may not record its screen, so it has no local pixel layer. Fix: ' + PERMISSION_FIX });
      const ocr = P.engineOcr(E);
      if (a.cmd === 'do') { const r = await P.pixelDo(a.action, a.input || {}, { driver: drv, ocr, host: a.host || me || 'local', idleMin: a.idle || 90, gateFor: async () => gateMachine(E), focusFor: async () => focusFacts(E) }); return out(r.code, r.reply, r.view); }
      const v = await P.pixelLook({ driver: drv, ocr, host: a.host || me || 'local', gate: await gateMachine(E) });
      return out(0, { ok: true }, v.view);
    }
    if (a.cmd === 'focus') { const E = await engine(); await trustOf(E); const r = await focusFacts(E); return out(0, r); }
    if (a.cmd === 'windows') { const E = await engine(); await trustOf(E); const r = await appWindows(E, a.bundle); return out(r.ok ? 0 : 1, r); }
    if (a.cmd === 'place') { const E = await engine(); await trustOf(E); const r = await placeWindows(E, a.bundle, a.windows || []); return out(r.ok ? 0 : 1, r); }
    const common = { app: a.app, idleMin: a.idle || 90, me, host: a.host || me || 'local', ours: a.ours ?? null, ...(a.diff ? { menuAgeMs: 0 } : {}), ...ctx }; // --diff compares menus too, so it never uses ones read before the action
    if (a.cmd === 'ls') { const L = await look({ ...common, menus: a.menus !== false }); return L.refusal ? out(2, L.refusal) : out(0, { ok: true }, L.view); }
    if (a.cmd === 'do') { const r = await act(a.action, a.input || {}, common); return out(r.code, r.reply, r.L?.refusal ? null : r.L?.view); }
    if (a.cmd === 'batch') { const r = await batch(a.steps || [], common); return out(r.code, r.reply, r.L?.refusal ? null : r.L?.view); }
    return out(2, { ok: false, refused: 'input-invalid', path: '$.cmd', message: 'cmd is ls, do or batch' });
  } catch (e) {
    return out(1, { ok: false, failed: 'action-failed', message: e.message });
  }
}

function pixelAppRefusal() {
  return { ok: false, refused: 'app-target-unsupported', message: 'the pixel layer cannot target a named app. Fix: use --layer ax without --kvm to target an app through the accessibility layer' };
}

// ---------- Reins' reply shape ----------
// Internally a refusal is { refused | failed, message, path?, available? }; on the wire it is Reins' (and Ouro AX's)
// problem: { code, exit, thing, problem, fix, message }, plus the code's own fields. Same as OuroReins' ReinsReply.
export function problemOf(r, action = null) {
  const code = r?.refused || r?.failed;
  if (!code) return null;
  const exit = r.refused ? 2 : 1;
  const thing = action ? `do ${action}` : 'request';
  const raw = String(r.message || code);
  const m = raw.match(/^([\s\S]*?)\.?\s*Fix:\s*([\s\S]*?)\.?$/);
  const problem = (m ? m[1] : raw).replace(/\.$/, '');
  const fix = m ? m[2] : null;
  const e = { code, exit, thing, problem, fix, message: `${thing}: ${problem}.${fix ? ` Fix: ${fix}.` : ''}` };
  for (const k of ['path', 'available', 'schema', 'step', 'until', 'layer']) if (r[k] !== undefined) e[k] = r[k];
  return e;
}

export function wireReply(r, action = null) {
  const { refused: _r, failed: _f, message: _m, path: _p, available: _a, schema: _s, until: _u, ...rest } = r || {};
  const e = problemOf(r, action);
  const out = { ...rest, ok: !e && r?.ok !== false };
  if (e) out.error = e;
  if (Array.isArray(rest.steps)) out.steps = rest.steps.map((x) => { const pe = problemOf(x, x.action); const { refused: _a1, failed: _b1, message: _c1, path: _d1, ...y } = x; return pe ? { ...y, error: pe } : y; });
  return out;
}

// ---------- the client (any Mac, through a transport) ----------

export const screenFile = (host, dir = CACHE) => path.join(dir, `screen-${host.replace(/[^\w.-]/g, '_')}.json`);
export function readScreen(host, dir) { try { return JSON.parse(fs.readFileSync(screenFile(host, dir), 'utf8')); } catch { return null; } }
export function writeScreen(host, view, dir = CACHE) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const f = screenFile(host, dir);
  fs.writeFileSync(`${f}.new-${process.pid}`, JSON.stringify(view));
  fs.renameSync(`${f}.new-${process.pid}`, f);
}

// The full (unpacked) view from a wire screen and the cached one; null if the diff can't be applied.
export function expand(wire, cached) {
  if (!wire) return null;
  if (wire.view) return wire.view;
  if (wire.same && cached?.rev === wire.rev) return { ...cached, context: wire.context || cached.context };
  if (wire.diff && cached?.rev === wire.diff.since) return applyDiff(cached, wire.diff);
  return null;
}

export function lastJsonLine(text) {
  for (const l of String(text || '').trim().split('\n').reverse()) { try { return JSON.parse(l); } catch { /* not JSON */ } }
  return null;
}

// A transport carries one request to the Mac that holds the engine and brings back { ok, exit, stdout }.
// Local: this process. Command: any shell command that runs `hackamore wire` on that Mac, such as
// `ssh mini hackamore wire`; the request is one JSON line on its stdin.
export const localTransport = async (args) => ({ ok: true, ...(await busHandler(args)), via: 'local' });
export function commandTransport(command, { spawnFn = spawn, why = null } = {}) {
  // The other Mac's wire takes --why too, so the person's reason travels with the request.
  const remote = why ? `${command} --why '${String(why).replace(/'/g, `'\\''`)}'` : command;
  return (args, { timeoutMs = 20000 } = {}) => new Promise((resolve) => {
    const p = spawnFn('/bin/sh', ['-c', remote], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const t = setTimeout(() => { p.kill('SIGKILL'); resolve({ ok: false, exit: 1, stdout, message: `no reply within ${timeoutMs} ms from \`${command}\``, via: command }); }, timeoutMs);
    p.stdout.on('data', (b) => { stdout += b; });
    p.stderr.on('data', (b) => { stderr += b; });
    p.on('error', (e) => { clearTimeout(t); resolve({ ok: false, exit: 1, stdout, message: e.message, via: command }); });
    p.on('close', (code) => { clearTimeout(t); resolve({ ok: code === 0, exit: code, stdout, message: stderr.trim().slice(-300) || undefined, via: command }); });
    p.stdin.on('error', () => {});
    p.stdin.end(JSON.stringify(args) + '\n');
  });
}

export async function callUi(host, args, { transport = localTransport, timeoutMs = 20000, dir = CACHE, useCache = true } = {}) {
  const cached = useCache ? readScreen(host, dir) : null;
  // The KVM's pixel layer marks its own input here on the controller; the Mac counts it as ours, not a person's.
  let ours = null;
  if (transport !== localTransport) { const G = await import('./gate.mjs'); const P = await import('./pixels.mjs'); ours = G.oursOf(G.loadState(P.gateFile(host))); }
  const go = async (since) => {
    const r = await transport({ ...args, host, since: since || undefined, ...(ours ? { ours } : {}) }, { timeoutMs });
    return { r, j: lastJsonLine(r.stdout || '') };
  };
  let { r, j } = await go(cached?.rev);
  let view = j ? expand(j.screen, cached) : null;
  if (j && j.screen && !view) { ({ r, j } = await go(null)); view = j ? expand(j.screen, null) : null; }
  if (view) writeScreen(host, view, dir);
  if (!j) return { name: host, via: r.via, exit: r.ok ? 1 : (r.exit || 1), reply: { ok: false, failed: 'action-failed', message: r.message || r.code || 'no reply from that Mac' } };
  return { name: host, via: r.via, exit: j.code, reply: j.reply, view: view ? unpack(view) : null, held: cached, wire: j.screen, server_ms: j.ms };
}

// Pixel layer from a KVM, through housesitter: the pixels and keys go there, the gate and the focus checks still come
// from the Mac through the transport.
async function viaKvm(host, cmd, p, transport, deps = {}) {
  try {
    const P = await import('./pixels.mjs');
    const G0 = await import('./gate.mjs');
    const drv = deps.pixelDriver ? await deps.pixelDriver(host, p) : await P.housesitterDriver(p.kvm);
    if (!drv) return null;
    // OCR needs no permission, so a resident agent here does it with Vision already loaded; a fresh engine pays Vision's first load.
    const E = await engine();
    const ocr = P.engineOcr(E);
    // Secrets for a Mac driven through its KVM are read here, on the controller, from its own Keychain, and go to the
    // KVM's keyboard: never argv, never the transport.
    const secrets = deps.secrets ?? pixelSecretsFor();
    const sec = { secrets, secret: keychainSecret, settleMs: Number(process.env.HACKAMORE_PIXEL_SETTLE_MS || 250) };
    const gateFor = deps.gateFor ? deps.gateFor(host) : P.remoteGate(transport, host);
    if (cmd === 'ls') {
      const [g, v] = await Promise.all([gateFor(), P.pixelLook({ driver: drv, ocr, host, gate: null, secrets })]);
      if (g) v.view.context.person = { active: !G0.verdict(g).open, idle_s: g.idle ?? null, why: G0.verdict(g).why };
      return { code: 0, reply: { ok: true }, view: v.view };
    }
    // A fresh read of the driven Mac's focus before every keystroke action (pixels.mjs keyboardGuard); none: nothing typed.
    const focusFor = async () => { const r = await callUi(host, { cmd: 'focus' }, { transport, useCache: false }); return r.reply?.ok ? r.reply : null; };
    if (cmd === 'batch') return await P.pixelBatch(p.steps, { driver: drv, ocr, host, idleMin: p.idle, gateFor, focusFor, ...sec });
    return await P.pixelDo(p.action, p.input, { driver: drv, ocr, host, idleMin: p.idle, gateFor, focusFor, ...sec });
  } catch (e) {
    return { code: e.refused ? 2 : 1, reply: { ok: false, ...(e.refused ? { refused: e.refused } : { failed: 'action-failed' }), layer: 'pixels', message: e.message } };
  }
}

// A recorded journey is a JSON array of steps; `hackamore journey <file>` replays it as one batch.
export function recordStep(file, step) {
  let steps = [];
  try { steps = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* new file */ }
  steps.push(step);
  fs.writeFileSync(file, JSON.stringify(steps, null, 2) + '\n');
  return { file, steps: steps.length };
}

// `input` is what the kit parsed for the command (src/kit.mjs): ls's app, do's action and inputJson, batch's steps, and the flags.
export async function cmdUiReins(sub, input, deps = {}) {
  const p = { record: input.record ?? null, layer: input.layer ?? 'auto', idle: input.idle ?? 90, app: sub === 'ls' ? null : input.app ?? null, via: input.via ?? null, as: input.as ?? null, kvm: input.kvm ?? null, why: input.why ?? null, menus: input['no-menus'] !== true, diff: input.diff === true };
  const [a1, a2] = sub === 'ls' ? [input.app] : sub === 'do' ? [input.action, input.inputJson] : [input.steps];
  const t0 = Date.now();
  const transport = deps.transport || (p.via ? commandTransport(p.via, { why: p.why }) : localTransport);
  const host = p.as || (p.via ? `via-${createHash('sha256').update(p.via).digest('hex').slice(0, 8)}` : 'local');
  const remote = transport !== localTransport;
  // A caller with its own pixel driver (deps.pixelDriver, which may answer null: no route) drives remote pixels too.
  const remotePixels = Boolean(p.kvm || (deps.pixelDriver && remote && p.layer === 'pixels'));
  const call = deps.call || ((h, a) => callUi(h, a, { transport }));
  const print = deps.print || ((o) => console.log(JSON.stringify(o, null, 2)));
  const parse = (txt, what) => { try { return { v: JSON.parse(txt) }; } catch { return { err: { ok: false, refused: 'input-invalid', path: '$', message: `$: ${what} isn't JSON: ${String(txt).slice(0, 80)}. Fix: pass JSON, and hackamore ls lists the actions` } }; } };
  let inp = null, st = null;
  if (sub === 'do') {
    inp = a2 ? parse(a2, 'the input') : { v: {} };
    if (inp.err) { print(inp.err); return 2; }
  } else if (sub === 'batch') {
    st = a1 ? parse(a1, 'the steps') : { err: { ok: false, refused: 'input-invalid', path: '$', message: 'batch takes a JSON array of steps' } };
    if (st.err) { print(st.err); return 2; }
  }
  // The KVM's screens don't pass through callUi, so they keep their own last screen for --diff.
  const kvm = async (cmd, q) => {
    const x = await viaKvm(host, cmd, q, transport, deps);
    if (!x?.view) return x;
    const held = readScreen(`${host}.kvm`);
    writeScreen(`${host}.kvm`, pack(x.view));
    return { ...x, held };
  };
  const asDiff = p.diff ? { diff: true } : {};
  const namedTarget = (sub === 'ls' ? a1 : p.app) || inp?.v?.app || (Array.isArray(st?.v) && st.v.some((s) => s?.app || s?.input?.app));
  const once = async () => {
    let x = null;
    if ((remotePixels || p.layer === 'pixels') && namedTarget) {
      return { code: 2, reply: pixelAppRefusal() };
    }
    if (sub === 'ls') {
      x = remotePixels ? await kvm('ls', p) : null;
      if (!x) x = await call(host, { cmd: 'ls', app: a1 || p.app, menus: p.menus, layer: p.layer === 'pixels' ? 'pixels' : 'ax', ...asDiff });
    } else if (sub === 'do') {
      x = remotePixels ? await kvm('do', { ...p, action: a1, input: inp.v }) : null;
      if (!x) x = await call(host, { cmd: 'do', action: a1, input: inp.v, app: p.app, idle: p.idle, layer: p.layer === 'pixels' ? 'pixels' : 'ax', ...asDiff });
    } else {
      x = remotePixels ? await kvm('batch', { ...p, steps: st.v }) : null;
      if (!x) x = await call(host, { cmd: 'batch', steps: st.v, app: p.app, idle: p.idle, ...asDiff });
    }
    return x;
  };
  let r = await once();
  if (sub === 'ls' && p.layer === 'auto' && r.view?.state?.layer === 'none' && (p.kvm || (deps.pixelDriver && remote))) {
    if (namedTarget) r = { code: 2, reply: pixelAppRefusal() };
    else { const k = await kvm('ls', p).catch(() => null); if (k) r = k; }
  }
  // Locked: nothing ran. The caller may unlock it (deps.onLocked) and have it tried once more. Only on this path, so
  // an unlocked Mac pays no extra round trip.
  if (sub !== 'ls' && r?.reply?.refused === 'screen-locked' && !(r.reply.steps || []).some((x) => x.ok) && deps.onLocked) {
    const u = await deps.onLocked();
    if (u === 'printed') return 2;
    if (u) r = await once();
  }
  const code = r.exit ?? r.code ?? 1;
  const timing = { via: r.via || (remotePixels ? 'kvm' : remote ? 'transport' : 'local'), e2e_ms: Date.now() - t0, server_ms: r.server_ms ?? null };
  let diff = null, noDiff = {};
  if (p.diff && r.view) {
    const c = screenChanges(r.held, pack(r.view));
    diff = c.diff ?? null;
    if (!diff) noDiff = { no_diff: `${c.why}, so this is the whole screen. The next --diff compares with it.` };
  }
  let out;
  if (sub === 'ls') out = diff ? { diff, ...timing } : r.view ? { ...noDiff, ...r.view, timing } : { ...wireReply(r.reply, 'ls'), timing };
  else out = { ...wireReply(r.reply, sub === 'do' ? a1 : 'batch'), ...timing, ...noDiff, screen: diff ? { diff } : r.view };
  if (code === 0 && p.record && sub !== 'ls') {
    const steps = sub === 'batch' ? st.v : [{ action: a1, input: inp.v }];
    for (const s of steps) {
      if (!s.action) continue;
      const step = { action: s.action, input: s.input || {} };
      if (s.app || p.app) step.app = s.app || p.app;
      if (s.until) step.until = s.until;
      out.recorded = (deps.record || recordStep)(p.record, step);
    }
  }
  print(out);
  return code;
}

// Replays a recorded journey (a JSON array of steps) as one batch.
export async function journeyBatch(host, steps, { call = callUi } = {}) {
  const r = await call(host, { cmd: 'batch', steps: steps.map((s) => ({ action: s.action, input: s.input || {}, app: s.app, until: s.until })) });
  return { code: r.exit, reply: { ...r.reply, screen: r.view } };
}
