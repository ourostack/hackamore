// The Ouro Reins Agent: swift/ax-engine.swift as a small app that its own LaunchAgent keeps running, serving the engine
// on a Unix socket (~/Library/Caches/hackamore/agent.sock). hackamore talks to it (src/ax.mjs SocketEngine).
// Why an app of its own: macOS gives Accessibility to the process that launched a tool, so an engine started from a
// shell needs `node` itself granted, which would hand every node script on the Mac the whole screen. A named app
// signed with a Developer ID keeps one stable identity across rebuilds (the grant survives updates: macOS ties it to the
// designated requirement, not to one binary) and shows up in System Settings as "Ouro Reins Agent", so a person can see
// what they are allowing. An ad-hoc (unsigned) build keeps a grant only until the engine changes.
//   hackamore agent build [--developer-id|--ad-hoc] [--notarize]   compile, bundle, sign → dist/ouro-reins-agent.tgz
//   hackamore agent install [--from <dir>] [--force] [--when-idle]   verify the signature, install
//                                        ~/Applications/Ouro Reins Agent.app, (re)start the LaunchAgent
//                                        bot.ouro.reins.agent; no-op when already current. An agent already here keeps its
//                                        socket and its grant, and comes back if the new one doesn't answer as it did.
//                                        Without --from: this checkout's dist/, else the latest GitHub release.
//                                        --when-idle is for a schedule: it only updates an agent that is here, and only
//                                        after IDLE.seconds with no session using it.
//   hackamore agent uninstall            stop it and remove everything install put here. Its line in System Settings
//                                        stays until a person removes it.
//   hackamore agent status               is it running, which version, is a newer one published, does it hold
//                                        Accessibility / Screen Recording
//   hackamore agent grant --person-here  raise macOS's own Accessibility dialog for it; only with a person at the Mac
//                                        (never a prompt on an empty screen). They flip the switch; agents never do.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_SOCK, LEGACY_SOCK, CACHE, GRANT_STEP, SocketEngine } from './ax.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
export const LABEL = 'bot.ouro.reins.agent';
export const APP_NAME = 'Ouro Reins Agent';
export const EXE = 'ouro-reins-agent';
export const TEAM = process.env.HACKAMORE_TEAM || '743GT2AJ24';
export const DIST = path.join(ROOT, 'dist');
export const TGZ_NAME = 'ouro-reins-agent.tgz';
export const MANIFEST_NAME = 'ouro-reins-agent.json';
export const RELEASE_URL = 'https://github.com/ourostack/hackamore/releases/latest/download';
export const APPS = path.join(os.homedir(), 'Applications');
export const APP = path.join(APPS, `${APP_NAME}.app`);
export const PLIST = path.join(os.homedir(), 'Library/LaunchAgents', `${LABEL}.plist`);
export const SOCK = AGENT_SOCK;
export const MIN_MACOS = '14.0';

const sh = (cmd, args, o = {}) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 300000, ...o });
export const sourceVersion = (src = path.join(ROOT, 'swift', 'ax-engine.swift')) => createHash('sha256').update(fs.readFileSync(src)).digest('hex').slice(0, 12);

export function infoPlist(version) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>${LABEL}</string>
  <key>CFBundleName</key><string>${APP_NAME}</string>
  <key>CFBundleDisplayName</key><string>${APP_NAME}</string>
  <key>CFBundleExecutable</key><string>${EXE}</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>LSUIElement</key><true/>
  <key>LSMinimumSystemVersion</key><string>${MIN_MACOS}</string>
  <key>NSHumanReadableCopyright</key><string>hackamore: lets agents read and drive app windows through Accessibility, only while nobody is using the Mac.</string>
</dict></plist>
`;
}

export function launchPlist(bin, sock = SOCK) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>${bin}</string><string>--socket</string><string>${sock}</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardErrorPath</key><string>${path.join(os.homedir(), 'Library/Logs/ouro-reins-agent.log')}</string>
</dict></plist>
`;
}

// The designated requirement macOS ties the Accessibility grant to: this identifier, signed by Apple's Developer ID
// chain for the team. It holds across every rebuild, so the grant does too.
export const REQUIREMENT = `designated => identifier "${LABEL}" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "${TEAM}"`;

// The Developer ID Application identity to sign with: HACKAMORE_SIGN_IDENTITY, else the first one the keychain search
// list (or HACKAMORE_SIGNING_KEYCHAIN) holds.
export function identity(keychain = process.env.HACKAMORE_SIGNING_KEYCHAIN || null, run = sh) {
  if (process.env.HACKAMORE_SIGN_IDENTITY) return process.env.HACKAMORE_SIGN_IDENTITY;
  const r = run('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning', ...(keychain ? [keychain] : [])]);
  return (String(r.stdout).match(/"(Developer ID Application: [^"]+\((\w+)\))"/) || [])[1] || null;
}

// Apple's notary service, then the ticket stapled to the app. Credentials come from the environment, never a log:
// an App Store Connect API key (APPLE_API_KEY_PATH, APPLE_API_KEY_ID, APPLE_API_ISSUER) or an Apple ID
// (APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID).
export function notaryAuth(env = process.env) {
  if (env.APPLE_API_KEY_PATH && env.APPLE_API_KEY_ID && env.APPLE_API_ISSUER) return ['--key', env.APPLE_API_KEY_PATH, '--key-id', env.APPLE_API_KEY_ID, '--issuer', env.APPLE_API_ISSUER];
  if (env.APPLE_ID && env.APPLE_APP_SPECIFIC_PASSWORD && env.APPLE_TEAM_ID) return ['--apple-id', env.APPLE_ID, '--team-id', env.APPLE_TEAM_ID, '--password', env.APPLE_APP_SPECIFIC_PASSWORD];
  return null;
}

const RETRIES = 3;
const BACKOFF_MS = [5000, 15000, 45000];
const AUTH_FAILURE = /\b(401|403)\b|unauthori[sz]ed|invalid credentials|not authorized/i;
// Apple's per-team daily notarization limit: retrying within the run only spends more of it.
const DAILY_LIMIT = /too many notarizations|daily limit for notarizations/i;
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function notarize(app, { run = sh, env = process.env, sleep = sleepSync, now = Date.now } = {}) {
  const auth = notaryAuth(env);
  if (!auth) throw new Error('notarization needs APPLE_API_KEY_PATH, APPLE_API_KEY_ID and APPLE_API_ISSUER, or APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD and APPLE_TEAM_ID, in the environment');
  const zip = `${app}.zip`;
  const z = run('/usr/bin/ditto', ['-c', '-k', '--keepParent', app, zip]);
  if (z.status !== 0) throw new Error(`ditto: ${String(z.stderr).slice(0, 300)}`);
  const tries = 1 + RETRIES;
  const parse = (r) => { try { return JSON.parse(r.stdout); } catch { return {}; } };
  const outText = (r) => String(r.stderr || r.stdout || '').trim();
  let j = {}, n = {}, last = '';
  let id = env.HACKAMORE_NOTARIZE_ID || null;
  // Submit without --wait so Apple's queue time is ours to poll, and keep the id so a later run can resume it.
  for (let attempt = 1; !id && attempt <= tries; attempt++) {
    n = run('/usr/bin/xcrun', ['notarytool', 'submit', zip, ...auth, '--output-format', 'json'], { timeout: 600000 });
    j = parse(n);
    if (j.id) { id = j.id; break; }
    last = `attempt ${attempt}/${tries}: exit ${n.status ?? 'none'}${n.signal ? ` (${n.signal})` : ''}, ${outText(n).slice(0, 300) || 'no output'}`;
    if (AUTH_FAILURE.test(outText(n)) || DAILY_LIMIT.test(outText(n)) || attempt === tries) break;
    sleep(BACKOFF_MS[attempt - 1] ?? 45000);
  }
  if (id) {
    const deadline = now() + Number(env.HACKAMORE_NOTARIZE_MAX_MS || 12600000);
    for (;;) {
      n = run('/usr/bin/xcrun', ['notarytool', 'info', id, ...auth, '--output-format', 'json'], { timeout: 120000 });
      j = parse(n);
      if (j.status === 'Accepted' || j.status === 'Invalid' || j.status === 'Rejected') break;
      if (now() >= deadline) throw new Error(`notarization still pending after ${Math.round(Number(env.HACKAMORE_NOTARIZE_MAX_MS || 12600000) / 60000)} minutes (submission id: ${id}; last status: ${j.status || 'unknown'}). Apple is slow, not refusing. Fix: rerun with HACKAMORE_NOTARIZE_ID=${id} to resume this submission instead of resubmitting; check status with \`xcrun notarytool info ${id}\` and https://developer.apple.com/system-status/. To keep working, ship the signed, un-notarized build (\`hackamore agent build --developer-id\`, no --notarize).`);
      sleep(45000);
    }
    j.id = id;
  }
  if (j.status !== 'Accepted') {
    const text = String(n.stderr || n.stdout || '').trim().slice(0, 600);
    if (!j.status) {
      const auth401 = AUTH_FAILURE.test(text);
      const daily = DAILY_LIMIT.test(text);
      throw new Error(`notarization got no verdict from Apple (notarytool exit ${n.status ?? 'none'}${n.signal ? `, ${n.signal}` : ''}; stderr/stdout: ${text || 'empty'}; submission id: ${j.id || 'none'}). `
        + (daily ? 'Apple\'s daily notarization limit for this team is used up, so it was not retried. Fix: release again after the limit resets (it counts per day), and release less often: one notarized build per change that alters the agent. '
          : auth401 ? 'Apple refused the credentials, so it was not retried. Fix: check APPLE_API_KEY_ID, APPLE_API_ISSUER and the key (API_KEY_P8) are current. '
          : `That is usually a dropped network, a timeout or an Apple 5xx; it was tried ${tries} times (${last}). Fix: rerun the failed job; if it keeps failing, check https://developer.apple.com/system-status/. `)
        + 'To look further, run `xcrun notarytool history` with the same credentials. To keep working, ship the signed, un-notarized build with `hackamore agent build --developer-id` (no --notarize).');
    }
    let log = '';
    if (j.id) {
      const l = run('/usr/bin/xcrun', ['notarytool', 'log', j.id, ...auth], { timeout: 120000 });
      log = String(l.stdout || l.stderr || '').split('\n').filter((x) => x.trim()).slice(0, 25).join('\n').slice(0, 1500);
    }
    throw new Error(`notarization ${j.status} (submission id: ${j.id || 'none'}; notarytool exit ${n.status ?? 'none'}). Apple rejected the build, so it was not retried.`
      + `${log ? `\nApple's log:\n${log}` : ''}\nTo look further: \`xcrun notarytool log ${j.id || '<id>'}\` with the same credentials. Fix: correct what the log names (usually signing options or an unsigned binary) and rebuild; \`hackamore agent build --developer-id\` builds without notarizing.`);
  }
  const s = run('/usr/bin/xcrun', ['stapler', 'staple', app]);
  if (s.status !== 0) throw new Error(`stapler: ${String(s.stderr).slice(0, 300)}`);
  return { ok: true, id: j.id || null };
}

// developerId: true (must), false (ad-hoc), or 'auto' (Developer ID when an identity is here, else ad-hoc).
export function build({ out = DIST, developerId = 'auto', notarizeIt = false } = {}) {
  const version = sourceVersion();
  const work = path.join(CACHE, `agent-build-${version}-${process.pid}`);
  const app = path.join(work, `${APP_NAME}.app`);
  fs.mkdirSync(path.join(app, 'Contents/MacOS'), { recursive: true });
  fs.writeFileSync(path.join(app, 'Contents/Info.plist'), infoPlist(version));
  const c = sh('/usr/bin/swiftc', ['-O', '-target', `${os.machine()}-apple-macosx${MIN_MACOS}`, path.join(ROOT, 'swift', 'ax-engine.swift'), '-o', path.join(app, 'Contents/MacOS', EXE)]);
  if (c.status !== 0) throw new Error(`swiftc: ${c.stderr.slice(0, 400)}`);
  const id = developerId ? identity() : null;
  if (!id && developerId === true) throw new Error('Developer ID signing unavailable: no "Developer ID Application" identity in the keychain (HACKAMORE_SIGN_IDENTITY names one)');
  const kc = process.env.HACKAMORE_SIGNING_KEYCHAIN;
  let s;
  for (let attempt = 1; attempt <= 1 + RETRIES; attempt++) {
    s = sh('/usr/bin/codesign', ['--force', '--options', 'runtime', ...(id ? ['--timestamp', ...(kc ? ['--keychain', kc] : []), '--requirements', `=${REQUIREMENT}`] : []), '--identifier', LABEL, '-s', id || '-', app], { timeout: 120000 });
    // Apple's timestamp server being unreachable is transient; a bad identity or keychain is not.
    if ((s.status === 0 && !s.signal) || !id || !/timestamp/i.test(String(s.stderr)) || attempt > RETRIES) break;
    sleepSync(BACKOFF_MS[attempt - 1]);
  }
  if (s.status !== 0 || s.signal) throw new Error(`codesign: ${s.signal ? `timed out (${s.signal})` : String(s.stderr).slice(0, 400)}${/timestamp/i.test(String(s.stderr)) ? ' (Apple\'s timestamp server did not answer after 4 tries. Fix: rerun the job; to keep working, build ad-hoc with `hackamore agent build --ad-hoc`.)' : ''}`);
  if (notarizeIt) { if (!id) throw new Error('only a Developer ID build can be notarized'); notarize(app); }
  const cdhash = (String(sh('/usr/bin/codesign', ['-dvvv', app]).stderr).match(/CDHash=(\w+)/) || [])[1] || null;
  fs.mkdirSync(out, { recursive: true });
  const tgz = path.join(out, TGZ_NAME);
  const t = sh('/usr/bin/tar', ['-czf', `${tgz}.new`, '-C', work, `${APP_NAME}.app`], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  if (t.status !== 0) throw new Error(`tar: ${t.stderr}`);
  fs.renameSync(`${tgz}.new`, tgz);
  const sha256 = createHash('sha256').update(fs.readFileSync(tgz)).digest('hex');
  const m = { version, sha256, cdhash, signed: id ? 'developer-id' : 'ad-hoc', notarized: Boolean(id && notarizeIt), identity: id || null, team: id ? TEAM : null, built: new Date().toISOString(), bytes: fs.statSync(tgz).size };
  fs.writeFileSync(path.join(out, MANIFEST_NAME), JSON.stringify(m, null, 2) + '\n');
  return { ok: true, ...m };
}

const plistValue = (file, key) => { const r = sh('/usr/bin/defaults', ['read', file, key]); return r.status === 0 ? r.stdout.trim() : null; };
const installedVersion = () => plistValue(path.join(APP, 'Contents/Info'), 'CFBundleVersion');

// The socket this Mac's LaunchAgent serves. Sessions hold it open for days, and older clients know only the older path,
// so an update never moves it.
export const plistSocket = (text) => (String(text).match(/<string>--socket<\/string>\s*<string>([^<]+)<\/string>/) || [])[1] || null;
const readPlist = () => { try { return fs.readFileSync(PLIST, 'utf8'); } catch { return null; } };
const agentSocket = () => plistSocket(readPlist()) || (!fs.existsSync(SOCK) && fs.existsSync(LEGACY_SOCK) ? LEGACY_SOCK : SOCK);

async function ping(timeoutMs = 3000, sock = agentSocket()) {
  const e = new SocketEngine(sock);
  const t = await e.req('trust', {}, timeoutMs);
  e.stop();
  return t;
}

// The build to install: a directory (--from, or this checkout's dist/ unless `released`), else the latest GitHub release.
// Its manifest comes first and alone, so a check that finds nothing new downloads nothing else.
const getRelease = async (name, fetchFn, ms, base) => {
  const r = await fetchFn(`${base}/${name}`, { redirect: 'follow', signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`${base}/${name}: HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
};
// The latest release's own address. A release can be published between the two downloads, and for a minute after that
// GitHub may still answer `latest` with the one before, so both files are asked for by the release `latest` named once.
async function latestRelease(fetchFn, ms) {
  let url = `${RELEASE_URL}/${MANIFEST_NAME}`;
  for (let i = 0; i < 5; i++) { // a repository that was renamed answers with its new address first
    const r = await fetchFn(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(ms) });
    const to = r.headers.get('location');
    if (!to) throw new Error(`${url}: HTTP ${r.status}, and it names no release`);
    url = new URL(to, url).href;
    if (url.includes('/releases/download/')) return url.slice(0, url.lastIndexOf('/'));
  }
  throw new Error(`${RELEASE_URL}/${MANIFEST_NAME}: too many redirects`);
}
export async function fetchManifest({ from = null, released = false, fetchFn = fetch, timeoutMs = 30000 } = {}) {
  const dir = from || (!released && fs.existsSync(path.join(DIST, MANIFEST_NAME)) ? DIST : null);
  const base = dir ? null : await latestRelease(fetchFn, timeoutMs);
  const text = dir ? fs.readFileSync(path.join(dir, MANIFEST_NAME), 'utf8') : String(await getRelease(MANIFEST_NAME, fetchFn, timeoutMs, base));
  return { dir, base, m: JSON.parse(text) };
}
export async function fetchArchive({ dir, base, dest, fetchFn = fetch }) {
  if (dir) return path.join(dir, TGZ_NAME);
  if (!base) throw new Error('the archive needs the release its manifest came from');
  const file = path.join(dest, TGZ_NAME);
  fs.writeFileSync(file, await getRelease(TGZ_NAME, fetchFn, 300000, base));
  return file;
}

// Idle: no session has read or driven an app through the agent for this long. It says so itself (used_ms_ago). One from
// before it could, or one that new clients can't reach, is judged by its processor time: a watcher that lists the windows
// every second costs it 0.01 s a minute.
export const IDLE = { seconds: 30, cpuSeconds: 0.05 };
// `ps -o time=`: "[dd-][hh:]mm:ss.ss", in seconds.
export function cpuTime(text) {
  const m = /^(?:(\d+)-)?([\d:.]+)$/.exec(String(text || '').trim());
  if (!m) return null;
  const secs = m[2].split(':').reduce((a, x) => a * 60 + Number(x), 0);
  return Number.isFinite(secs) ? secs + Number(m[1] || 0) * 86400 : null;
}
const cpuOf = (pid) => cpuTime(sh('/bin/ps', ['-o', 'time=', '-p', String(pid)]).stdout);
const waitMs = (ms) => new Promise((r) => setTimeout(r, ms));
export async function isIdle(ask, { cpu = cpuOf, sleep = waitMs, idle = IDLE, running = agentPid } = {}) {
  const t = await ask();
  if (t.error === 'engine-timeout') return false; // it is there and can't answer now: it may be in the middle of something
  if (t.ok && 'used_ms_ago' in t) return t.used_ms_ago == null || t.used_ms_ago >= idle.seconds * 1000;
  // A client that is already connected can still be using an agent that nobody new can reach.
  const pid = t.ok ? t.pid : running();
  if (pid == null) return true; // it isn't running
  const start = cpu(pid);
  if (start == null) return false;
  for (let s = 0; s < idle.seconds; s++) {
    await sleep(1000);
    const now = cpu(pid);
    if (now == null) return !t.ok; // it ended by itself: one that keeps ending has no session to lose
    if (now - start >= idle.cpuSeconds) return false;
  }
  return !t.ok || (await ask()).ok; // an action that only waits costs nothing, but keeps it from answering
}
function agentPid() {
  const r = sh('/bin/launchctl', ['print', `gui/${process.getuid()}/${LABEL}`]);
  return r.status === 0 ? Number((r.stdout.match(/^\s*pid = (\d+)/m) || [])[1]) || null : null;
}

// macOS gives the grant to whatever meets the installed app's designated requirement. A build that doesn't would lose it.
function keepsGrant(fresh) {
  const r = sh('/usr/bin/codesign', ['-d', '-r-', APP]);
  const req = (`${r.stdout}\n${r.stderr}`.match(/designated => (.+)/) || [])[1];
  return Boolean(req) && sh('/usr/bin/codesign', ['--verify', `-R=${req}`, fresh]).status === 0;
}

// Start what is at APP now. A LaunchAgent that already says the right thing is only restarted, which takes a moment.
async function start(plist) {
  const gui = `gui/${process.getuid()}`;
  if (readPlist() === plist && sh('/bin/launchctl', ['kickstart', '-k', `${gui}/${LABEL}`]).status === 0) return null;
  sh('/bin/launchctl', ['bootout', `${gui}/${LABEL}`]);
  fs.mkdirSync(path.dirname(PLIST), { recursive: true });
  fs.writeFileSync(PLIST, plist);
  // launchd may still be tearing the old one down ("Bootstrap failed: 5: Input/output error"): retry briefly.
  let bs;
  for (let i = 0; i < 6; i++) {
    bs = sh('/bin/launchctl', ['bootstrap', gui, PLIST]);
    if (bs.status === 0) return null;
    await new Promise((r) => setTimeout(r, 500 * (i + 1)));
  }
  return bs.stderr.trim() || 'launchctl bootstrap failed';
}
async function answers(sock, oldPid) {
  let t = { ok: false };
  // a first launch on a loaded Mac is slow, and launchd may hold a restart for 10 s
  const end = Date.now() + 45000;
  while (Date.now() < end) {
    t = await ping(1000, sock);
    if (t.ok && t.pid !== oldPid) return t;
    await new Promise((r) => setTimeout(r, 100));
  }
  return { ok: false };
}

// One install at a time: a schedule and a person, or two schedules, would swap the app under each other. The kernel holds the
// lock (macOS's O_EXLOCK) and lets go when the process ends, however it ends.
const LOCK = path.join(CACHE, 'agent-install.lock');
const O_EXLOCK = 0x20;
export function lock(file = LOCK) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const { O_RDWR, O_CREAT, O_NONBLOCK } = fs.constants;
  try { return fs.openSync(file, O_RDWR | O_CREAT | O_NONBLOCK | O_EXLOCK, 0o600); } catch (e) { if (e.code === 'EAGAIN') return null; throw e; }
}

export async function install(o = {}) {
  const held = lock();
  if (held == null) return o.whenIdle ? { ok: true, state: 'busy', why: 'another install is running' } : { ok: false, state: 'already-running', why: 'another hackamore agent install is running. Fix: wait for it, then hackamore agent status' };
  try { return await installLocked(o); } finally { fs.closeSync(held); }
}

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const writeJson = (file, o) => { fs.writeFileSync(`${file}.new`, JSON.stringify(o)); fs.renameSync(`${file}.new`, file); };
// The release this Mac tried and put back. A schedule leaves it a day, so it neither restarts the agent for it every hour nor
// gives up on it because the Mac was slow once.
const FAILED = path.join(CACHE, 'agent-failed-update.json');
const failedUpdate = () => { const f = readJson(FAILED); return f && Date.now() - Date.parse(f.at) < 86400000 ? f : null; };

// Written before the app is swapped and removed once the new one has proved itself, so an install that is cut short in
// between is settled by the next one.
const SWAP = path.join(CACHE, 'agent-swap.json');

// Put the old app back and start it. It says so first, so that a pass after a cut-short one carries on from any step.
async function undo(swap, sock, why) {
  try {
    writeJson(FAILED, { version: swap.version, at: new Date().toISOString(), why });
    writeJson(SWAP, { ...swap, undo: why });
  } catch { /* a full disk may not keep the old app from going back */ }
  if (fs.existsSync(swap.previous)) {
    if (fs.existsSync(APP)) fs.renameSync(APP, path.join(path.dirname(swap.previous), `failed-${Date.now()}.app`));
    fs.renameSync(swap.previous, APP);
  }
  const unproved = agentPid();
  await start(launchPlist(path.join(APP, 'Contents/MacOS', EXE), sock));
  const back = await answers(sock, unproved);
  fs.rmSync(SWAP, { force: true });
  return { ok: false, state: 'rolled-back', version: swap.from, failed: swap.version, running: Boolean(back.ok), ax: back.ax ?? null, why };
}

// Start the app that was just put in place. If it is worse than the one it replaced, put that one back.
async function prove(swap, sock) {
  const plist = launchPlist(path.join(APP, 'Contents/MacOS', EXE), sock);
  const oldPid = agentPid();
  let t = { ok: false };
  const failed = await start(plist);
  if (!failed) t = await answers(sock, oldPid);
  if (swap.previous && (!t.ok || (swap.granted && !t.ax))) return undo(swap, sock, failed || (t.ok ? 'the new build has no Accessibility grant' : 'the new build did not answer'));
  fs.rmSync(SWAP, { force: true });
  if (swap.previous) try { fs.renameSync(swap.previous, path.join(os.homedir(), '.Trash', `${APP_NAME}-${swap.from || 'old'}-${Date.now()}.app`)); } catch { /* macOS may keep a background job out of the Trash; it stays in the cache */ }
  if (failed) return { ok: false, state: 'launchd', why: failed };
  return { ok: t.ok, state: t.ok ? 'installed' : 'not-answering', version: swap.version, ...(swap.from ? { from: swap.from } : {}), signed: swap.signed, pid: t.pid ?? null, ax: t.ax ?? null, screen_capture: t.screen_capture ?? null, ...(t.ax ? {} : { next: GRANT_STEP }) };
}

// An install that was cut short left the old app aside. With no new one in place, the old one goes back; a new one that
// nobody has proved is proved now.
async function settle(sock, whenIdle) {
  const swap = readJson(SWAP);
  if (!swap) return null;
  if (swap.undo || (swap.previous && fs.existsSync(swap.previous) && fs.existsSync(APP))) {
    if (whenIdle && !(await isIdle(ping))) return { ok: true, state: 'busy', version: swap.version };
    return swap.undo ? undo(swap, sock, swap.undo) : prove(swap, sock);
  }
  if (swap.previous && fs.existsSync(swap.previous)) fs.renameSync(swap.previous, APP);
  fs.rmSync(SWAP, { force: true });
  if (fs.existsSync(APP) && agentPid() == null) await start(launchPlist(path.join(APP, 'Contents/MacOS', EXE), sock));
  return null;
}

async function installLocked({ force = false, from = null, whenIdle = false, fetchFn = fetch } = {}) {
  const sock = agentSocket();
  const settled = await settle(sock, whenIdle);
  if (settled && whenIdle) return settled;
  const have = installedVersion();
  // A LaunchAgent with no app is an agent somebody wants here.
  if (whenIdle && !have && !readPlist()) return { ok: true, state: 'not-installed' };
  const noBuild = (e) => ({ ok: false, state: 'no-build', why: `${e.message}. Fix: hackamore agent build, or install from a release: https://github.com/ourostack/hackamore/releases` });
  let b;
  try { b = await fetchManifest({ from, released: whenIdle, fetchFn }); } catch (e) { return noBuild(e); }
  const m = b.m;
  const before = have ? await ping() : { ok: false };
  if (!force && have === m.version) {
    if (before.ok) return { ok: true, state: 'current', version: have, ax: before.ax, screen_capture: before.screen_capture };
    if (whenIdle) return { ok: true, state: 'current', version: have, answers: false }; // launchd keeps it running
  }
  const busy = { ok: true, state: 'busy', version: have, published: m.version };
  if (whenIdle) {
    const f = failedUpdate();
    if (!force && f?.version === m.version) return { ok: true, state: 'failed-before', version: have, failed: m.version, why: `${f.why}, so it was put back; it is tried again a day later. To try it now: hackamore agent install` };
    if (!(await isIdle(ping))) return busy;
  }
  const work = path.join(CACHE, `agent-install-${m.version}-${process.pid}-${Date.now()}`);
  fs.mkdirSync(work, { recursive: true, mode: 0o700 });
  let tgz;
  try { tgz = await fetchArchive({ dir: b.dir, base: b.base, dest: work, fetchFn }); } catch (e) { return noBuild(e); }
  const sum = createHash('sha256').update(fs.readFileSync(tgz)).digest('hex');
  if (sum !== m.sha256) return { ok: false, state: 'bad-download', why: `the archive's sha256 ${sum.slice(0, 12)} isn't the manifest's ${String(m.sha256).slice(0, 12)}` };
  const x = sh('/usr/bin/tar', ['-xzf', tgz, '-C', work]);
  if (x.status !== 0) return { ok: false, state: 'unpack', why: x.stderr };
  const fresh = path.join(work, `${APP_NAME}.app`);
  // The signature is the identity macOS ties the grant to: only our own Developer ID team is installed.
  const v = sh('/usr/bin/codesign', ['--verify', '--strict', '--deep', fresh]);
  const d = sh('/usr/bin/codesign', ['-dv', fresh]);
  const team = (String(d.stderr).match(/TeamIdentifier=(\w+)/) || [])[1];
  const cd = (String(sh('/usr/bin/codesign', ['-dvvv', fresh]).stderr).match(/CDHash=(\w+)/) || [])[1];
  const trusted = m.signed === 'developer-id' ? team === TEAM : cd && cd === m.cdhash;
  if (v.status !== 0 || !trusted) return { ok: false, state: 'bad-signature', why: `codesign: ${(v.stderr || '').trim().slice(0, 200)} team=${team} cdhash=${cd}` };
  // An agent that doesn't answer can't say whether it holds the grant, so it counts as holding it.
  if (whenIdle && have && (before.ax || !before.ok) && !keepsGrant(fresh)) return { ok: false, state: 'would-lose-grant', version: have, why: 'the new build is signed differently, so macOS would take its Accessibility grant away. Fix: with a person at the Mac, hackamore agent install, then hackamore agent grant --person-here' };
  // A session may have started during the download.
  if (whenIdle && !(await isIdle(ping))) return busy;

  fs.mkdirSync(APPS, { recursive: true });
  fs.mkdirSync(path.dirname(sock), { recursive: true, mode: 0o700 });
  const swap = { version: m.version, from: have, signed: m.signed, previous: fs.existsSync(APP) ? path.join(work, 'previous.app') : null, granted: whenIdle && Boolean(before.ax) };
  writeJson(SWAP, swap);
  try {
    if (swap.previous) fs.renameSync(APP, swap.previous);
    fs.renameSync(fresh, APP);
  } catch (e) {
    await settle(sock, false);
    return { ok: false, state: 'not-swapped', version: have, why: e.message };
  }
  return prove(swap, sock);
}

// Take the agent off this Mac: the LaunchAgent, the app, its socket, its log and what installs left in the cache. The
// engine a shell built for itself stays, because commands still use it.
export async function uninstall() {
  const held = lock();
  if (held == null) return { ok: false, state: 'already-running', why: 'a hackamore agent install is running. Fix: wait for it, then hackamore agent uninstall' };
  try {
    const job = `gui/${process.getuid()}/${LABEL}`;
    const loaded = () => sh('/bin/launchctl', ['print', job]);
    // An app deleted by hand leaves its job loaded. A job that another home's plist started isn't this one's to stop.
    const l = loaded();
    const plist = l.status === 0 ? (l.stdout.match(/^\s*path = (.+)$/m) || [])[1] : null;
    const ours = l.status === 0 && (!plist || plist.trim() === PLIST);
    const files = [PLIST, APP, ...new Set([agentSocket(), SOCK]), path.join(os.homedir(), 'Library/Logs/ouro-reins-agent.log'), SWAP, FAILED,
      ...fs.readdirSync(CACHE).filter((f) => /^agent-(install|build)-/.test(f)).map((f) => path.join(CACHE, f))].filter((f) => fs.existsSync(f));
    const had = ours || files.includes(PLIST) || files.includes(APP);
    if (ours) {
      sh('/bin/launchctl', ['bootout', job]);
      const end = Date.now() + 15000;
      while (loaded().status === 0) {
        if (Date.now() > end) return { ok: false, state: 'still-running', why: `launchd did not stop it in 15 seconds, so nothing was removed. Fix: hackamore agent uninstall again, or restart the Mac first` };
        await waitMs(200);
      }
    }
    const kept = [];
    for (const f of files) try { fs.rmSync(f, { recursive: true, force: true }); } catch (e) { kept.push(`${f} (${e.code || e.message})`); }
    if (kept.length) return { ok: false, state: 'partly-removed', stopped: ours, why: `these could not be removed: ${kept.join(', ')}. Fix: remove them in Finder` };
    if (!had) return { ok: true, state: 'not-installed' };
    return { ok: true, state: 'uninstalled', stopped: ours, removed: files, next: `macOS keeps "${APP_NAME}" in System Settings > Privacy & Security > Accessibility (and Screen & System Audio Recording) until a person removes it there; left on, it counts again after a reinstall` };
  } finally { fs.closeSync(held); }
}

export async function status({ fetchFn = fetch } = {}) {
  const installed = installedVersion();
  const [t, published] = await Promise.all([ping(), installed ? getRelease(MANIFEST_NAME, fetchFn, 3000, RELEASE_URL).then((x) => JSON.parse(String(x)).version, () => null) : null]);
  let m = null; try { m = JSON.parse(fs.readFileSync(path.join(DIST, MANIFEST_NAME), 'utf8')); } catch { /* none */ }
  const update = published && installed ? published !== installed : null; // null: GitHub didn't say
  const failed = failedUpdate();
  return { ok: Boolean(t.ok), running: Boolean(t.ok), installed, published, update, ...(failed ? { failed_update: failed } : {}), ...(update ? { next: `hackamore agent install${failed?.version === published ? '' : ' --when-idle'}` } : {}), dist: m?.version || null, source: sourceVersion(), ax: t.ax ?? null, screen_capture: t.screen_capture ?? null, pid: t.pid ?? null };
}

export async function grant({ personHere = false, screen = true } = {}) {
  if (!personHere) return { ok: false, state: 'needs-person', why: 'grant raises a macOS dialog on the screen: only with --person-here, when someone is at the Mac to answer it' };
  const e = new SocketEngine(agentSocket());
  const r = await e.req('request-trust', { screen }, 5000);
  e.stop();
  return { ok: Boolean(r.ok), ax: r.ax ?? null, screen_capture: r.screen_capture ?? null, next: r.ax ? null : 'macOS showed its dialog: Open System Settings, turn on "Ouro Reins Agent", enter the Mac\'s password there' };
}

export async function main({ action: sub = 'status', from = null, force, 'when-idle': whenIdle, 'developer-id': developerId, 'ad-hoc': adHoc, notarize, 'person-here': personHere } = {}) {
  let r;
  if (sub === 'build') r = build({ developerId: developerId ? true : adHoc ? false : 'auto', notarizeIt: Boolean(notarize) });
  else if (sub === 'install') r = await install({ force: Boolean(force), from, whenIdle: Boolean(whenIdle) });
  else if (sub === 'uninstall') r = await uninstall();
  else if (sub === 'status') r = await status();
  else if (sub === 'grant') r = await grant({ personHere: Boolean(personHere) });
  else throw new Error('usage: hackamore agent build [--developer-id|--ad-hoc] [--notarize] | install [--from <dir>] [--force] [--when-idle] | uninstall | status | grant --person-here');
  console.log(JSON.stringify({ machine: os.hostname(), sub, ...r }));
  return r.ok ? 0 : 1;
}
