// A session (`--record-session <file>`) and its replay (`hackamore demo`): every command, its reply, its exit code and
// how long it took, one JSON line each, played back with no engine, no gate and no Accessibility grant. The same tree
// renderer is `--tty` on ls, do, batch and journey.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dateChanges } from './ax.mjs';
import { paint, terminalStyle } from '../lib/ouro-ui/registry/ouro/ax/terminal.ts';

export const SESSION_VERSION = 1;
export const DEFAULT_SESSION = fileURLToPath(new URL('../demo/calculator.session.jsonl', import.meta.url));

// A session keeps the app's window, not the rest of the Mac: which other apps run or are installed, menu-bar apps'
// windows, system alerts and the owner's Keychain item names are left out, so nothing outside the window is replayed.
const ELSEWHERE = new Set(['open_app', 'activate', 'type_secret']);
export function windowOnly(view) {
  if (!view || typeof view !== 'object' || !view.state) return view;
  const app = view.state.app?.name ?? null;
  const { accessory: _a, alerts: _l, ...state } = view.state;
  const { running: _r, front, ...context } = view.context || {};
  return {
    ...view,
    state,
    context: { ...context, ...(front && front === app ? { front } : {}) },
    actions: (view.actions || []).filter((a) => !ELSEWHERE.has(a.name)).map((a) => {
      const props = a.input?.properties;
      if (!props?.app?.enum) return a;
      return { ...a, input: { ...a.input, properties: { ...props, app: { ...props.app, enum: props.app.enum.filter((n) => n === app) } } } };
    }),
  };
}

function scrubReply(reply) {
  if (!reply || typeof reply !== 'object') return reply;
  if (reply.state) return windowOnly(reply);
  return reply.screen?.state ? { ...reply, screen: windowOnly(reply.screen) } : reply;
}

// Appends one command to a session file, starting the file with a header line when it is new.
export function recordSession(file, { argv, reply, exit, ms, stderr = null, now = new Date() }) {
  let fresh = true;
  try { fresh = fs.statSync(file).size === 0; } catch { /* a new file */ }
  const lines = [];
  if (fresh) lines.push({ hackamore_session: SESSION_VERSION, source: 'recorded', started: now.toISOString() });
  lines.push({ argv, at: now.toISOString(), ms, exit, reply: scrubReply(reply), ...(stderr ? { stderr } : {}) });
  fs.appendFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return { file, entries: countEntries(file) };
}

const countEntries = (file) => fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() && !l.includes('"hackamore_session"')).length;

// The session's header and its entries; throws a message that says what is wrong with the file.
export function readSession(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { throw new Error(e.code === 'ENOENT' ? `${file} doesn't exist` : `${file} can't be read: ${e.message}`); }
  const rows = text.split('\n').map((l, n) => [l, n + 1]).filter(([l]) => l.trim()).map(([l, n]) => {
    try { return JSON.parse(l); } catch { throw new Error(`line ${n} of ${file} isn't JSON`); }
  });
  const header = rows[0]?.hackamore_session ? rows.shift() : null;
  if (!header) throw new Error(`${file} isn't a hackamore session: its first line has no "hackamore_session"`);
  if (header.hackamore_session !== SESSION_VERSION) throw new Error(`${file} is session version ${header.hackamore_session}; this hackamore reads version ${SESSION_VERSION}`);
  const bad = rows.findIndex((r) => !Array.isArray(r.argv) || !Number.isInteger(r.exit));
  if (bad >= 0) throw new Error(`entry ${bad + 1} of ${file} has no argv or exit code`);
  if (!rows.length) throw new Error(`${file} has no commands in it`);
  return { header, entries: rows };
}

const quote = (a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`);
export const commandLine = (argv) => ['hackamore', ...argv.map(quote)].join(' ');

const contains = (a, b) => a && b && a !== b && a[0] <= b[0] && a[1] <= b[1] && a[0] + a[2] >= b[0] + b[2] && a[1] + a[3] >= b[1] + b[3] && a[2] * a[3] > b[2] * b[3];
const lastSeg = (ref) => String(ref).split(' > ').at(-1);

// The screen as a tree a person reads: the app and window, then each element under the smallest one whose frame holds it.
export function treeText(view, { p = paint({ color: false }) } = {}) {
  if (!view?.state) return '';
  const s = view.state;
  const head = [s.app?.name, s.window?.title].filter((x, i, a) => x && a.indexOf(x) === i).join(' › ') || view.focus || 'screen';
  const out = [p.bold(head) + (s.layer && s.layer !== 'ax' ? p.dim(` (${s.layer})`) : '')];
  if (s.protected) out.push(`  ${p.yellow(`protected: ${s.protected.why || s.protected.name || 'its owner asked agents to leave it alone'}`)}`);
  const els = s.elements || [];
  const parent = els.map((e) => {
    let best = null;
    for (const o of els) if (contains(o.frame, e.frame) && (!best || o.frame[2] * o.frame[3] < best.frame[2] * best.frame[3])) best = o;
    return best ? best.i : null;
  });
  const depth = (k, seen = 0) => (parent[k] == null || seen > els.length ? 0 : 1 + depth(els.findIndex((e) => e.i === parent[k]), seen + 1));
  els.forEach((e, k) => {
    const marks = [e.value != null && e.value !== '' ? `= ${JSON.stringify(e.value)}` : '', e.focused ? 'focused' : '', e.selected ? 'selected' : '', e.enabled === false ? 'disabled' : ''].filter(Boolean).join('  ');
    out.push(`${'  '.repeat(depth(k) + 1)}${p.dim(`#${e.i}`)} ${e.enabled === false ? p.dim(lastSeg(e.ref)) : lastSeg(e.ref)}${marks ? `  ${p.cyan(marks)}` : ''}${unreadText(e, p)}`);
  });
  for (const d of s.dates || []) out.push(dateText(d, p));
  if (!els.length) out.push(`  ${p.dim(s.note || 'nothing on this screen to act on')}`);
  const acts = (view.actions || []).map((a) => a.name);
  if (acts.length) out.push(p.dim(`  actions: ${acts.join(', ')}`));
  return out.join('\n');
}

const dateText = (d, p) => `  date${d.label ? `[${d.label}]` : ''}  ${p.cyan(`= ${JSON.stringify(d.value)}`)}${d.selected ? `  ${p.cyan('selected')}` : ''}${d.enabled === false ? `  ${p.cyan('disabled')}` : ''}${unreadText(d, p)}`;
const unreadText = (e, p) => (Array.isArray(e.unread) ? `  ${p.dim(`(couldn't read: ${e.unread.join(', ')})`)}` : '');
const selectionText = (s, p) => (!s ? '' : `  ${p.dim(s.start === undefined ? `(${s.chars} characters selected)` : s.start === s.end ? `(caret at ${s.start})` : `(selected ${s.start} to ${s.end}${s.parts ? `, in ${s.parts} parts` : ''})`)}`);
const shownValue = (e, p) => `${e.value != null ? `  ${p.cyan(`= ${JSON.stringify(e.value)}`)}` : ''}${e.whole_text ? `  ${p.dim(`(${e.whole_text.chars != null ? `${e.whole_text.chars} characters, ` : ''}not shown exactly)`)}` : ''}${selectionText(e.selection, p)}${unreadText(e, p)}`;
const goneDate = (d, p) => `  ${p.dim(`gone: date${d.label ? `[${d.label}]` : ''}, which was ${JSON.stringify(d.value)}`)}`;
const gone = (ref, p) => `  ${p.dim(`gone: ${lastSeg(ref)}`)}`;

// What a person sees change between two screens: the elements that are new or differ, one line each, then what is gone.
function changesText(prev, next, p) {
  const key = (e) => JSON.stringify([e.ref, e.value ?? null, e.whole_text ?? null, e.selection ?? null, e.enabled ?? true, e.focused ?? false, e.selected ?? false]);
  const was = prev.state?.elements || [], now = next.state?.elements || [];
  const before = new Set(was.map(key)), refs = new Set(now.map((e) => e.ref));
  const out = now.filter((e) => !before.has(key(e))).map((e) => `  ${p.dim(`#${e.i}`)} ${lastSeg(e.ref)}${shownValue(e, p)}`);
  const dates = dateChanges(prev.state?.dates, next.state?.dates);
  out.push(...dates.changed.map((d) => dateText(d, p)), ...dates.gone.map((d) => goneDate(d, p)));
  out.push(...was.filter((e) => !refs.has(e.ref)).map((e) => gone(e.ref, p)));
  return out.length ? out.join('\n') : p.dim('  nothing shown here changed');
}

// A --diff as a person reads it: what is new or differs, then what is gone, then what couldn't be told.
function diffText(d, p) {
  const out = [];
  if (d.focus) out.push(`  ${p.bold(d.focus)}`);
  const w = d.state?.window;
  if (w) out.push(`  window${'title' in w ? `: ${w.title ? JSON.stringify(w.title) : 'no title'}` : ''}${w.frame ? `, at ${w.frame[0]},${w.frame[1]}, ${w.frame[2]} by ${w.frame[3]}` : ''}${w.minimized ? ', minimized' : ''}`);
  for (const e of d.put || []) out.push(`  ${lastSeg(e.ref)}${shownValue(e, p)}${e.focused ? `  ${p.cyan('focused')}` : ''}${e.selected ? `  ${p.cyan('selected')}` : ''}${e.enabled === false ? `  ${p.cyan('disabled')}` : ''}`);
  for (const x of d.state?.dates || []) out.push(dateText(x, p));
  for (const ref of d.del || []) out.push(gone(ref, p));
  for (const x of d.dates_gone || []) out.push(goneDate(x, p));
  for (const ref of d.not_found || []) out.push(`  ${p.dim(`not found in this read, but it may still be there: ${lastSeg(ref)}`)}`);
  for (const m of d.menus?.added || []) out.push(`  menu: ${m}`);
  for (const m of d.menus?.gone || []) out.push(`  ${p.dim(`gone from the menus: ${m}`)}`);
  if (d.menus?.reordered) out.push(p.dim('  the menus are in another order'));
  for (const a of d.state?.alerts || []) out.push(`  alert: ${a.text || a.title || a.owner}`);
  const also = [...(d.path && !d.focus ? ['path'] : []), ...Object.keys(d.state || {}).filter((k) => k !== 'dates' && !(k === 'window' && w) && (k !== 'alerts' || !d.state.alerts.length)), ...(d.state_del || []), ...Object.keys(d.context || {}), ...(d.order && !d.put && !d.del ? ['the order of the elements'] : []), ...(d.actions_put || d.actions_order ? ['what can be done here'] : [])];
  if (also.length) out.push(p.dim(`  also changed: ${[...new Set(also)].join(', ')}`));
  if (d.unshown) out.push(p.dim(`  ${d.unshown}`));
  const menus = d.left_out?.includes('menus') ? ' (menus not compared)' : '';
  if (d.same) out.push(p.dim(`  ${d.compared || 'the screen'} is the same${menus}${d.not_given ? ` (the app doesn't give: ${d.not_given.join(', ')})` : ''}`));
  else if (!out.length) out.push(p.dim(`  no change seen${menus}`));
  if (d.unsure) out.push(p.dim(`  can't tell whether more changed: ${d.unsure}`));
  return out.join('\n');
}

// One reply as a person reads it: ls is the tree; do, batch and journey say what happened, then the screen after (or,
// given the screen before, only what changed on it).
export function replyText(reply, { p = paint({ color: false }), prev = null } = {}) {
  if (!reply || typeof reply !== 'object') return String(reply);
  const note = reply.no_diff ? p.dim(`  ${reply.no_diff}`) : null;
  if (reply.state) return [note, treeText(reply, { p })].filter(Boolean).join('\n');
  if (reply.diff) return diffText(reply.diff, p);
  const lines = [];
  for (const st of reply.steps || []) {
    const e = st.error;
    const what = st.action ? `${st.action}${st.on ? ` ${st.on}` : ''}` : `until ${JSON.stringify(st.until)}`;
    lines.push(`${e ? p.red('✗') : p.green('✓')} ${what}${e ? `: ${e.problem || e.code}` : ''}`);
  }
  if (!reply.steps) {
    const e = reply.error || (reply.ok === false ? { code: reply.refused || reply.failed || 'failed', problem: reply.message || '' } : null);
    lines.push(e ? `${p.red('✗')} ${e.code}: ${e.problem || ''}${e.fix ? `\n  ${p.dim(`fix: ${e.fix}`)}` : ''}` : `${p.green('✓')} ${reply.action || 'done'}${reply.on ? ` ${reply.on}` : ''}`);
  } else if (reply.error) {
    if (!(reply.steps || []).some((st) => st.error)) lines.push(`${p.red('✗')} ${reply.error.code}: ${reply.error.problem}`);
    if (reply.error.fix) lines.push(`  ${p.dim(`fix: ${reply.error.fix}`)}`);
  }
  if (reply.recorded) lines.push(p.dim(`  recorded to ${reply.recorded.file}`));
  if (note) lines.push(note);
  if (reply.screen?.state) lines.push(prev?.state && prev.state.window?.title === reply.screen.state.window?.title && prev.state.app?.name === reply.screen.state.app?.name ? changesText(prev, reply.screen, p) : treeText(reply.screen, { p }));
  else if (reply.screen?.diff) lines.push(diffText(reply.screen.diff, p));
  const ms = reply.e2e_ms ?? reply.timing?.e2e_ms;
  if (ms != null) lines.push(p.dim(`  ${ms} ms`));
  return lines.join('\n');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const FAKE_NOTE = 'This replay was made with a fake engine, not recorded from a real app.';

// Plays a session. On a terminal a person watches it at the recorded pace; piped or with --json, an agent gets one JSON
// line per command straight away, each carrying where the session came from.
export async function playSession(file, { json = false, out = process.stdout, env = process.env, wait = sleep } = {}) {
  const { header, entries } = readSession(file);
  const real = header.source === 'recorded';
  const source = { file, source: header.source, ...(real ? {} : { note: header.note || FAKE_NOTE }) };
  if (json || !out.isTTY) {
    for (const e of entries) out.write(JSON.stringify({ ...source, command: commandLine(e.argv), exit: e.exit, ms: e.ms ?? null, ...(e.stderr ? { stderr: e.stderr } : {}), reply: e.reply }) + '\n');
    return 0;
  }
  const p = paint(terminalStyle({ isTTY: true }, { ...env, CI: '' }));
  out.write(p.dim(real ? `A session recorded ${header.started ? `on ${header.started.slice(0, 10)}` : 'earlier'}: nothing on this Mac is read or driven.\n` : `${source.note} Nothing on this Mac is read or driven.\n`));
  let prev = null;
  for (const e of entries) {
    out.write(`\n${p.green('$')} `);
    for (const ch of commandLine(e.argv)) { out.write(ch); await wait(18); }
    out.write('\n');
    await wait(Math.min(e.ms ?? 300, 3000));
    out.write(replyText(e.reply, { p, prev }) + '\n');
    prev = e.reply?.state ? e.reply : e.reply?.screen?.state ? e.reply.screen : prev;
    await wait(1200);
  }
  out.write(p.dim(`\nTry it on this Mac: hackamore doctor\n`));
  return 0;
}
