// What hackamore adds around the engine: the owner's config, the shared schema check, transports, the CLI's help and exit codes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { normalize, loadConfig } = await import(path.join(ROOT, 'src/config.mjs'));
const { validate, holds } = await import(path.join(ROOT, 'src/validate.mjs'));
const A = await import(path.join(ROOT, 'src/ax.mjs'));
const CLI = await import(path.join(ROOT, 'src/cli.mjs'));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hackamore-cli-'));

test('doctor: an installed agent without its grant is not ready, even when this shell can drive', () => {
  const r = CLI.readiness({ ax: true, agent: { running: true, ax: false } });
  assert.equal(r.ok, false);
  assert.match(r.next[0], /works from this shell.*Ouro Reins Agent.*Accessibility: hackamore agent grant --person-here/);
  assert.deepEqual(CLI.readiness({ ax: true, agent: { running: true, ax: true } }), { ok: true, next: [] });
  assert.equal(CLI.readiness({ ax: true, agent: { running: false, ax: null } }).ok, true, 'no agent: the shell\'s own grant is enough');
  assert.match(CLI.readiness({ ax: false, agent: { running: false, ax: null } }).next[0], /^hackamore agent install/);
});

test('doctor: reads the installed agent\'s own grant, not this shell\'s', async () => {
  const home = tmp();
  fs.writeFileSync(path.join(home, A.XRAY_MARKER), 'ok');
  const stub = path.join(home, 'engine.cjs');
  fs.writeFileSync(stub, "#!/usr/bin/env node\nrequire('readline').createInterface({ input: process.stdin }).on('line', (l) => console.log(JSON.stringify({ id: JSON.parse(l).id, ok: true, ax: true })));\n", { mode: 0o755 });
  let granted = false;
  const agent = net.createServer((c) => { c.on('error', () => {}); c.on('data', (d) => { for (const l of String(d).split('\n').filter(Boolean)) c.write(`${JSON.stringify({ id: JSON.parse(l).id, ok: true, ax: granted, pid: 1 })}\n`); }); });
  await new Promise((done) => agent.listen(path.join(home, 'agent.sock'), done));
  const doctor = () => new Promise((done) => {
    const c = spawn(process.execPath, [path.join(ROOT, 'bin/hackamore.mjs'), 'doctor', '--json'], { env: { ...process.env, HOME: home, HACKAMORE_CACHE: home, HACKAMORE_ENGINE_STUB: stub } });
    let out = '', err = '';
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
    c.on('close', (code) => { assert.ok(out, err); done({ code, r: JSON.parse(out) }); });
  });
  try {
    const no = await doctor();
    assert.equal(no.code, 1);
    assert.deepEqual([no.r.ok, no.r.accessibility, no.r.agent.running, no.r.agent.accessibility], [false, true, true, false]);
    assert.match(no.r.next[0], /installed agent has no Accessibility grant/);
    granted = true;
    const yes = await doctor();
    assert.deepEqual([yes.code, yes.r.ok, yes.r.agent.accessibility, yes.r.next], [0, true, true, []]);
  } finally { agent.close(); }
});

test('--version: one commit as a clone, a source archive, an install from git and a published package, and never another release\'s number', () => {
  const base = tmp(), root = path.join(base, 'clone');
  const sh = (cmd, args, cwd = base) => { const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, `${cmd} ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
  const git = (...a) => sh('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...a]);
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  for (const f of ['.gitattributes', 'src/built-from.json']) fs.copyFileSync(path.join(ROOT, f), path.join(root, f));
  const pkg = (dir, v) => fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@ouro.bot/hackamore', version: v }));
  pkg(root, '0.1.0');
  git('init', '-q'); git('add', '.'); git('commit', '-q', '-m', 'one');
  const archive = (name) => { const d = path.join(base, name); fs.mkdirSync(d); sh('git', ['-C', root, 'archive', '-o', path.join(base, `${name}.tar`), 'HEAD']); sh('tar', ['-xf', path.join(base, `${name}.tar`), '-C', d]); return CLI.version({ root: d }); };
  const one = git('rev-parse', 'HEAD');
  assert.match(CLI.version({ root }), new RegExp(`^commit ${one.slice(0, 7)}.*no release tags`), 'a clone without tags');
  assert.match(archive('untagged'), new RegExp(`^commit ${one.slice(0, 12)} `));
  git('tag', 'v0.1.507');
  assert.equal(CLI.version({ root }), '0.1.507');
  assert.equal(archive('tagged'), '0.1.507');
  git('commit', '-q', '--allow-empty', '-m', 'two');
  const sha = git('rev-parse', 'HEAD'), after = new RegExp(`^0\\.1\\.507-1-g${sha.slice(0, 7)}`);
  assert.match(CLI.version({ root }), after);
  assert.match(archive('later'), after);

  const app = path.join(base, 'app');
  fs.mkdirSync(app);
  fs.writeFileSync(path.join(app, 'package.json'), '{"name":"consumer","private":true}');
  sh('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', `git+file://${root}#${sha}`], app);
  const installed = path.join(app, 'node_modules/@ouro.bot/hackamore');
  assert.ok(!fs.existsSync(path.join(installed, '.git')));
  assert.match(CLI.version({ root: installed }), new RegExp(`^commit ${sha.slice(0, 12)} `), 'npm recorded the commit');

  const lock = path.join(app, 'node_modules/.package-lock.json');
  const resolved = (from) => fs.writeFileSync(lock, JSON.stringify({ packages: { 'node_modules/@ouro.bot/hackamore': { resolved: from } } }));
  resolved('https://registry.npmjs.org/@ouro.bot/hackamore/-/hackamore-0.1.0.tgz');
  assert.equal(CLI.version({ root: installed }), '0.1.0', 'npm published this very number');
  resolved('file:../hackamore-0.1.0.tgz');
  assert.match(CLI.version({ root: installed }), /^unknown \(/, 'a copy that records nothing says so');
  pkg(installed, '0.1.508');
  assert.equal(CLI.version({ root: installed }), '0.1.508', 'a published package has its own number');
});

test('the engine says it is being built, once, and not on stdout', async () => {
  const cache = tmp();
  const src = path.join(cache, 'e.swift');
  fs.writeFileSync(src, '');
  const said = [];
  const o = { src, cache, say: (m) => said.push(m), compile: async (_, out) => { assert.equal(said.length, 1, 'before the wait'); fs.writeFileSync(out, ''); return { code: 0 }; } };
  await A.engineBin(o);
  await A.engineBin(o);
  assert.deepEqual(said, ['hackamore: building the Mac engine, once for this version. It can take a minute.']);
});

test('config: only well-formed entries count, and inline JSON wins over the file', () => {
  const c = normalize({ protected: [{ match: '^com\\.x', name: 'X' }, { name: 'no match' }, null], secrets: ['a', 7], prompt_decisions: [{ prompt: 'p', button: 'Allow' }, { prompt: 'q' }], clients: ['t'] });
  assert.deepEqual(c.protected, [{ match: '^com\\.x', name: 'X', read: false, why: 'its owner asked agents to leave it alone' }]);
  assert.deepEqual(c.secrets, ['a', '7']);
  assert.equal(c.prompt_decisions.length, 1);
  const r = normalize({ secret_rules: [{ item: 'i', account: 'a', app: '^x$', text: 'dialog' }, { item: 'no text', app: 'x' }, { item: 'bad', app: '(', text: 't' }, { item: 'w', app: 'x', text: 't', window: 5 }, null] }).secret_rules;
  assert.deepEqual(r, [{ item: 'i', service: 'i', account: 'a', app: '^x$', text: 'dialog', window: null, why: 'its owner scoped this secret to one dialog' }], 'a rule needs an app and a text, valid regexes, and a string window');
  const file = path.join(tmp(), 'config.json');
  fs.writeFileSync(file, JSON.stringify({ secrets: ['from-file'] }));
  assert.deepEqual(loadConfig({ env: {}, file }).secrets, ['from-file']);
  assert.deepEqual(loadConfig({ env: { HACKAMORE_CONFIG_JSON: '{"secrets":["inline"]}' }, file }).secrets, ['inline']);
  assert.deepEqual(loadConfig({ env: {}, file: path.join(tmp(), 'missing.json') }).protected, [], 'no file is no config');
});

test('protected apps: the defaults hold with no config, and a config adds to them', () => {
  const names = A.protectedApps(normalize({})).map((p) => p.name);
  assert.deepEqual(names, ['SecurityAgent', 'Keychain Access', 'Passwords', 'Okta Verify']);
  const more = A.protectedApps(normalize({ protected: [{ match: '^com\\.acme\\.vault$', name: 'Acme Vault', read: true, why: 'its policy' }] }));
  assert.equal(more.at(-1).match.test('com.acme.vault'), true);
  assert.equal(more.find((p) => p.name === 'Keychain Access').read, false);
});

test('schema: arrays and bounds are checked with the path of the bad value', () => {
  const s = { type: 'object', required: ['coordinate'], additionalProperties: false, properties: { coordinate: { type: 'array', minItems: 2, maxItems: 2, items: { type: 'integer', minimum: 0 } } } };
  assert.equal(validate(s, { coordinate: [1, 2] }), null);
  assert.equal(validate(s, { coordinate: [1] }).path, '$.coordinate');
  assert.equal(validate(s, { coordinate: [1, -2] }).path, '$.coordinate[1]');
  assert.equal(validate(s, {}).path, '$.coordinate');
  assert.match(validate(s, { coordinate: [1, 2], x: 1 }).message, /not an input of this action/);
  assert.equal(holds({ 'state.n': 2 }, { state: { n: 2 } }), true);
});

test('transport: a command carries one request line in and one reply line out, and says why when it cannot', async () => {
  const reply = JSON.stringify({ code: 0, reply: { ok: true }, screen: null, ms: 1 });
  const ok = await A.commandTransport(`cat >/dev/null; echo '${reply}'`)({ cmd: 'ls' });
  assert.equal(ok.ok, true);
  assert.equal(A.lastJsonLine(ok.stdout).code, 0);
  const echoed = await A.commandTransport('cat')({ cmd: 'ls', app: 'Finder' });
  assert.deepEqual(A.lastJsonLine(echoed.stdout), { cmd: 'ls', app: 'Finder' }, 'the request is JSON on stdin');
  const bad = await A.commandTransport('echo nope >&2; exit 3')({ cmd: 'ls' });
  assert.equal(bad.ok, false);
  assert.match(bad.message, /nope/);
  const slow = await A.commandTransport('sleep 5')({ cmd: 'ls' }, { timeoutMs: 100 });
  assert.match(slow.message, /no reply within 100 ms/);
});

test('callUi: a transport that gives no reply is an action-failed reply, not an exception', async () => {
  const r = await A.callUi('far', { cmd: 'ls' }, { transport: async () => ({ ok: false, exit: 255, stdout: '', message: 'ssh: no route' }), dir: tmp() });
  assert.equal(r.exit, 255);
  assert.equal(r.reply.failed, 'action-failed');
  assert.match(r.reply.message, /no route/);
});

test('journeys: --record appends steps to a JSON file that `journey` replays', () => {
  const f = path.join(tmp(), 'j.json');
  A.recordStep(f, { action: 'click', input: { element: 'button[7]' } });
  const r = A.recordStep(f, { action: 'press_key', input: { key: 'return' }, until: { focus: 'Calculator' } });
  assert.equal(r.steps, 2);
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8'))[1].until.focus, 'Calculator');
});

test('cli: help lists every command and the exit codes, and help --json is the same table', () => {
  const run = (args) => spawnSync(process.execPath, [path.join(ROOT, 'bin/hackamore.mjs'), ...args], { encoding: 'utf8' });
  const text = run(['help']).stdout;
  const help = JSON.parse(run(['help', '--json']).stdout);
  for (const c of help.commands) assert.match(text, new RegExp(`^ {2}${c.name}\\b`, 'm'));
  assert.deepEqual(help.commands.map((c) => c.name).sort(), ['agent', 'batch', 'demo', 'do', 'doctor', 'gate', 'journey', 'ls', 'wire']);
  assert.deepEqual(help.exitCodes.map((e) => e.code), [0, 1, 2]);
  assert.match(help.exitCodes[2].meaning, /^refused or usage: .*nothing ran/);
  assert.match(text, /2 refused or usage\./);
});

test('cli: an unknown command is exit 2 with the fix, and bad JSON input is refused before anything runs', () => {
  const run = (args, input) => spawnSync(process.execPath, [path.join(ROOT, 'bin/hackamore.mjs'), ...args], { encoding: 'utf8', input });
  const u = run(['frobnicate']);
  assert.equal(u.status, 2);
  assert.match(u.stderr, /frobnicate/);
  const j = run(['do', 'click', '{nope', '--why', 'a test']);
  assert.equal(j.status, 2);
  assert.equal(JSON.parse(j.stdout).refused, 'input-invalid');
  const w = run(['wire', '--why', 'a test'], 'not json\n');
  assert.equal(w.status, 2);
  assert.equal(JSON.parse(w.stdout).reply.refused, 'input-invalid');
});

test('cli: a named app is named in the dry-run plan', () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/hackamore.mjs'), 'batch', '[]', '--app', 'Calculator', '--dry-run'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /"Calculator", if it is running/);
  assert.doesNotMatch(r.stdout, /front app/);
});

test('cmdUiReins: ls, do and --record go through the transport, and a refusal keeps its exit code', async () => {
  const sent = [];
  const view = { focus: 'Finder', path: ['mac', 'far', 'Finder'], state: { layer: 'ax', elements: [] }, context: {}, actions: [], rev: 'r1' };
  const transport = async (args) => {
    sent.push(args);
    const refused = args.action === 'nope';
    return { ok: true, via: 'fake', stdout: JSON.stringify({ code: refused ? 2 : 0, reply: refused ? { ok: false, refused: 'action-unavailable', message: 'nope isn\'t available on Finder. Fix: use one of: click.' } : { ok: true, action: args.action }, screen: { rev: 'r1', view }, ms: 3 }) + '\n' };
  };
  const out = [];
  const print = (o) => out.push(o);
  const dir = tmp();
  assert.equal(await A.cmdUiReins('ls', { app: 'Finder', as: 'far' }, { transport, print }), 0);
  assert.equal(sent[0].cmd, 'ls');
  assert.equal(sent[0].app, 'Finder');
  assert.equal(sent[0].host, 'far');
  assert.equal(out[0].timing.via, 'fake');
  const f = path.join(dir, 'j.json');
  assert.equal(await A.cmdUiReins('do', { action: 'click', inputJson: '{"element":"#0"}', as: 'far', record: f }, { transport, print }), 0);
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8'))[0].action, 'click');
  assert.equal(await A.cmdUiReins('do', { action: 'nope', as: 'far' }, { transport, print }), 2);
  assert.equal(out.at(-1).error.code, 'action-unavailable');
  assert.match(out.at(-1).error.fix, /use one of: click/);
});

test('cmdUiReins: named reads never fall back to untargeted remote pixels', async () => {
  let pixelCalled = false, output;
  const code = await A.cmdUiReins('ls', { app: 'Calculator' }, {
    transport: async () => { throw new Error('injected call should handle AX'); },
    call: async () => ({ exit: 0, reply: { ok: true }, view: { state: { layer: 'none' } } }),
    pixelDriver: async () => { pixelCalled = true; throw new Error('must not read the screen'); },
    print: (value) => { output = value; },
  });
  assert.equal(code, 2);
  assert.equal(output.error.code, 'app-target-unsupported');
  assert.equal(pixelCalled, false);
  assert.equal(output.state, undefined);
});
