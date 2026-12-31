// Tests for hackamore's tree and pixel layers (src/ax.mjs, src/pixels.mjs). Hermetic: a fake engine, fake gate, fake
// pixel driver and fake transport; no accessibility calls, no screen, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// An owner's config, as it would come from ~/.config/hackamore/config.json: one extra protected app, one tool whose
// prompts may be allowed, and one Keychain item type_secret may read.
process.env.HACKAMORE_CONFIG_JSON = JSON.stringify({
  protected: [{ match: '^com\\.example\\.vault', name: 'Example Vault', read: false, why: 'its owner asked agents to leave it alone' }],
  clients: ['example-tool'],
  prompt_decisions: [{ prompt: 'Example Sync would like to access files in your Documents folder', button: 'Allow', by: 'the owner' }],
});

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const SWIFT = path.join(SRC, '..', 'swift');
const U = await import(path.join(SRC, 'ax.mjs'));
const P = await import(path.join(SRC, 'pixels.mjs'));
const R = await import(path.join(SRC, 'validate.mjs'));
const AG = await import(path.join(SRC, 'agent.mjs'));
const D = await import(path.join(SRC, 'demo.mjs'));
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hackamore-test-'));

// ---------- fixtures ----------

const FINDER = { pid: 101, name: 'Finder', bundle: 'com.apple.finder', active: true };
const VAULT = { pid: 202, name: 'Example Vault', bundle: 'com.example.vault', active: false };
const SETTINGS = { pid: 303, name: 'System Settings', bundle: 'com.apple.systempreferences', active: false };
const UNC = 404;

function finderWindow({ title = 'Downloads', search = '', extraRow = false, value = '' } = {}) {
  const rows = [
    { p: 'w0.2.0.0', role: 'AXRow', frame: [200, 100, 600, 20], children: [{ p: 'w0.2.0.0.0', role: 'AXCell', frame: [200, 100, 300, 20], children: [{ p: 'w0.2.0.0.0.0', role: 'AXTextField', value: 'report.pdf', frame: [220, 100, 200, 20] }] }] },
    { p: 'w0.2.0.1', role: 'AXRow', frame: [200, 120, 600, 20], children: [{ p: 'w0.2.0.1.0', role: 'AXCell', frame: [200, 120, 300, 20], children: [{ p: 'w0.2.0.1.0.0', role: 'AXTextField', value: 'notes.txt', frame: [220, 120, 200, 20] }] }] },
    // scrolled out of view: below the scroll area
    { p: 'w0.2.0.2', role: 'AXRow', frame: [200, 900, 600, 20], children: [{ p: 'w0.2.0.2.0', role: 'AXCell', frame: [200, 900, 300, 20], children: [{ p: 'w0.2.0.2.0.0', role: 'AXTextField', value: 'hidden.txt', frame: [220, 900, 200, 20] }] }] },
  ];
  if (extraRow) rows.unshift({ p: 'w0.2.0.9', role: 'AXRow', frame: [200, 80, 600, 20], children: [{ p: 'w0.2.0.9.0', role: 'AXCell', frame: [200, 80, 300, 20], children: [{ p: 'w0.2.0.9.0.0', role: 'AXTextField', value: 'new.txt', frame: [220, 80, 200, 20] }] }] });
  return [{
    p: 'w0', role: 'AXWindow', title, frame: [100, 50, 800, 600], children: [
      { p: 'w0.0', role: 'AXButton', subrole: 'AXCloseButton', frame: [108, 56, 14, 14], actions: ['AXPress'] },
      { p: 'w0.1', role: 'AXToolbar', frame: [100, 50, 800, 40], children: [
        { p: 'w0.1.0', role: 'AXButton', desc: 'Back', frame: [120, 60, 30, 20], actions: ['AXPress'], enabled: false },
        { p: 'w0.1.1', role: 'AXGroup', frame: [700, 60, 150, 22], children: [{ p: 'w0.1.1.0', role: 'AXTextField', subrole: 'AXSearchField', desc: 'Search', value: search || value, settable: true, frame: [700, 60, 150, 22], actions: ['AXConfirm'] }] },
        { p: 'w0.1.2', role: 'AXButton', desc: 'Share', frame: [650, 60, 30, 20], actions: ['AXPress', 'AXShowMenu'] },
      ] },
      { p: 'w0.2', role: 'AXScrollArea', frame: [200, 90, 700, 500], children: [{ p: 'w0.2.0', role: 'AXOutline', frame: [200, 90, 700, 500], children: rows }] },
      { p: 'w0.3', role: 'AXGroup', frame: [0, 0, 0, 0], children: [{ p: 'w0.3.0', role: 'AXButton', title: 'Ghost', actions: ['AXPress'], frame: [0, 0, 0, 0] }] },
      { p: 'w0.4', role: 'AXButton', title: 'OK', frame: [800, 600, 60, 20], actions: ['AXPress'] },
      { p: 'w0.5', role: 'AXButton', title: 'OK', frame: [700, 600, 60, 20], actions: ['AXPress'] },
      { p: 'w0.6', role: 'AXSecureTextField', secure: true, settable: true, desc: 'Password', frame: [300, 620, 200, 20] },
    ],
  }];
}

const uncWindow = (text, button = 'Allow') => [{ p: 'w0', role: 'AXWindow', subrole: 'AXSystemDialog', frame: [500, 300, 400, 200], children: [
  { p: 'w0.0', role: 'AXStaticText', value: text, frame: [520, 320, 360, 40] },
  { p: 'w0.1', role: 'AXButton', title: "Don't Allow", frame: [600, 450, 100, 24], actions: ['AXPress'] },
  { p: 'w0.2', role: 'AXButton', title: button, frame: [720, 450, 100, 24], actions: ['AXPress'] },
] }];

function fakeEngine({ ax = true, apps = [FINDER, VAULT, SETTINGS], front = FINDER, trees = {}, windows = [], menus = {}, fail = {} } = {}) {
  const calls = [];
  const state = { trees: { [FINDER.pid]: finderWindow(), ...trees } };
  const E = {
    calls, state,
    async req(op, a = {}) {
      calls.push([op, a]);
      if (fail[op]) return fail[op];
      switch (op) {
        case 'trust': return { ok: true, ax, screen_capture: true, screens: [{ scale: 2 }] };
        case 'apps': return { ok: true, apps, front };
        case 'front': return { ok: true, front };
        case 'windows': return { ok: true, windows };
        case 'tree': return { ok: true, whole_text: true, all_values: true, windows: (typeof state.trees[a.pid] === 'function' ? state.trees[a.pid]() : state.trees[a.pid]) || [] };
        case 'menus': return { ok: true, menus: menus[a.pid] || [] };
        case 'idle': return { ok: true, idle: 300, locked: false, why: 'unlocked', now: 1000 };
        default: return { ok: true };
      }
    },
  };
  return E;
}

const MENUS = { [FINDER.pid]: [{ p: 'm0', title: 'Apple', items: [{ p: 'm0.0', title: 'About This Mac' }] }, { p: 'm1', title: 'File', items: [{ p: 'm1.0', title: 'New Finder Window' }, { p: 'm1.1', title: 'Open With', submenu: true }, { p: 'm1.2', title: 'Eject', enabled: false }] }] };

function world({ idle = 300, locked = false, gateStateInit = null, ...eo } = {}) {
  const E = fakeEngine({ menus: MENUS, ...eo });
  let gs = gateStateInit;
  const saved = [];
  const m = { idle, locked, why: locked ? 'screen locked' : 'unlocked', now: 10000 };
  return {
    E, saved, m,
    opts: {
      eng: E, host: 'testmac', me: 'testmac', cache: Object.assign(U.newCache(), { secrets: [] }),
      gateRead: () => m, gateState: () => gs, gateIO: { load: () => gs, save: (s) => { gs = s; saved.push(s); } },
      installed: () => new Map([['Finder', '/System/Library/CoreServices/Finder.app'], ['Example Vault', '/Applications/Example Vault.app'], ['TextEdit', '/System/Applications/TextEdit.app'], ['Example Editor', '/Applications/Example Editor.app']]),
    },
  };
}

// ---------- pruning and addressing ----------

test('prune: drops hidden, zero-size and scrolled-out nodes; labels rows by their text; refs are short and unique', () => {
  const { elements } = U.prune(finderWindow(), { pid: 101 });
  const refs = elements.map((e) => e.ref);
  assert.ok(refs.includes('button[close]'), 'window controls are labelled by subrole');
  assert.ok(refs.includes('button[Back]'));
  assert.ok(refs.includes('searchfield[Search]'), 'the search field is a searchfield, not a group');
  assert.ok(refs.includes('row[report.pdf]'), 'a row is labelled by its first text');
  assert.ok(!refs.some((r) => /hidden\.txt/.test(r)), 'a row scrolled out of its scroll area is dropped');
  assert.ok(!refs.some((r) => /Ghost/.test(r)), 'zero-size subtrees are dropped');
  assert.ok(!refs.some((r) => /^group/.test(r)), 'unlabelled groups are not elements');
  assert.deepEqual(refs.filter((r) => r.startsWith('button[OK]')), ['button[OK]', 'button[OK]#2'], 'duplicates get an occurrence number');
  const back = elements.find((e) => e.ref === 'button[Back]');
  assert.equal(back.enabled, false);
  assert.deepEqual(back.at, { pid: 101, p: 'w0.1.0' }, 'the hidden address is the raw path');
  assert.ok(elements.every((e, i) => e.i === i));
  const pw = elements.find((e) => e.role === 'securetextfield');
  assert.ok(pw.can.includes('type_secret') && !pw.can.includes('set_value') && !pw.can.includes('type_text'), 'a password field takes only type_secret');
  assert.equal(pw.value, undefined, 'a password field never carries a value');
});

test('prune: a value keeps its line breaks; labels and refs stay on one line', () => {
  const area = (value, desc) => ({ p: 'w0.0', role: 'AXTextArea', desc, value, frame: [0, 0, 200, 100] });
  const read = (n) => U.prune([{ p: 'w0', role: 'AXWindow', title: 'Note', frame: [0, 0, 400, 400], children: [n] }]).elements[0];
  const e = read(area('Shopping list\nmilk', 'First\nnote'));
  assert.equal(e.value, 'Shopping list\nmilk');
  assert.equal(e.label, 'First note');
  assert.match(e.ref, /textarea\[First note\]$/);
  assert.equal(read(area('a\r\nb\u2028c  \t d', 'x')).value, 'a\nb\nc d');
});

test('prune: a value shows each line break, first and last too; an empty field has none', () => {
  const read = (raw, role = 'AXTextArea') => {
    const t = raw.trim();
    const n = { p: 'w0.0', role, desc: 'Note', frame: [0, 0, 200, 100], ...(t ? { value: t } : {}), ...(t === raw ? {} : { whole: { value: { text: raw, chars: raw.length } } }) };
    return U.prune([{ p: 'w0', role: 'AXWindow', frame: [0, 0, 400, 400], children: [n] }]).elements[0];
  };
  for (const v of ['a\nb', 'a\n', '\na', '\n', '\n\n', 'a\n\nb\n']) assert.equal(read(v).value, v, JSON.stringify(v));
  assert.equal(read('milk\r\n').value, 'milk\n');
  assert.ok(!('value' in read('')), 'empty');
  assert.ok(!('value' in read('  ')), 'spaces only, as before');
  assert.equal(read(' milk  and   eggs ').value, 'milk and eggs', 'one line, as before');
  assert.equal(read('y'.repeat(130)).value, `${'y'.repeat(119)}…`);
});

const spread = (n, last) => [...Array.from({ length: n }, (_, k) => `line ${k}`), last].join('\n\n\n\n'); // twelve lines: under 120 on one line, over it with these breaks
const paper = (value, more = []) => [{ p: 'w0', role: 'AXWindow', title: 'Paper', frame: [0, 0, 600, 400], children: [{ p: 'w0.0', role: 'AXTextArea', desc: 'Note', value, frame: [0, 0, 500, 200] }, ...more] }];

test('until: line breaks never push a text out of reach, and a journey saved before values kept them still passes', async () => {
  const at = async (value) => { const w = world(); w.E.state.trees[FINDER.pid] = paper(value); return U.look({ ...w.opts }); };
  const long = await at(spread(12, 'DONE'));
  assert.equal(long.view.state.elements[0].value.length, 120);
  assert.ok(!long.view.state.elements[0].value.includes('DONE'), 'cut before the word');
  assert.equal(U.uiHolds({ $contains: 'DONE' }, long, R.holds), true);
  assert.equal(U.uiHolds({ $contains: 'NEVER' }, long, R.holds), false);
  assert.ok(!JSON.stringify(long.view).includes('"flat"'), 'the one-line form is not part of the screen');

  const note = await at('Shopping list\nmilk');
  for (const path of ['@Note.value', 'state.elements.0.value']) {
    assert.equal(U.uiHolds({ [path]: 'Shopping list milk' }, note, R.holds), true, `${path} as saved before`);
    assert.equal(U.uiHolds({ [path]: 'Shopping list\nmilk' }, note, R.holds), true, `${path} with its line break`);
    assert.equal(U.uiHolds({ [path]: 'Shopping list  milk' }, note, R.holds), false);
    assert.equal(U.uiHolds({ [path]: 'Shopping list\nmilk' }, await at('Shopping list milk'), R.holds), false, 'a line break is not claimed where there is none');
  }
  assert.equal(U.uiHolds({ 'state.elements.0.value': 'Shopping list milk', 'state.window.title': 'Paper' }, note, R.holds), true);
  assert.equal(U.uiHolds({ 'state.elements.0.value': 'Shopping list milk', 'state.window.title': 'Other' }, note, R.holds), false);
  const marked = await at('\u200eShopping list\nmilk');
  assert.equal(U.uiHolds({ '@Note.value': 'Shopping list milk' }, marked, R.holds), true);
  assert.equal(U.uiHolds({ '@Note.value': 'Shopping list\nmilk' }, marked, R.holds), true);
});

test('type_secret: a scoped rule finds its words however many line breaks come before them, and refuses truthfully', async () => {
  const type = async (text) => {
    const w = world();
    w.E.state.trees[FINDER.pid] = paper('x', [
      { p: 'w0.1', role: 'AXStaticText', title: 'Message', value: text, frame: [0, 200, 500, 100] },
      { p: 'w0.2', role: 'AXTextField', subrole: 'AXSecureTextField', secure: true, desc: 'Password', frame: [0, 300, 200, 20] }]);
    w.opts.cache.secrets = ['vault-pw'];
    const rule = { item: 'vault-pw', service: 'svc', account: 'acct', app: '^com\\.apple\\.finder$', text: 'enter the password', window: null, why: 'scoped' };
    const asked = [];
    const r = await U.act('type_secret', { keychain_item: 'vault-pw', element: 'securetextfield[Password]' }, { ...w.opts, secretRules: [rule], secret: async (k) => { asked.push(k); return 's3cret'; } });
    return { r, asked };
  };
  const said = await type(spread(12, 'enter the password'));
  assert.equal(said.r.code, 0, JSON.stringify(said.r.reply));
  assert.deepEqual(said.asked, ['vault-pw']);
  const absent = await type(spread(12, 'choose a name'));
  assert.equal(absent.r.reply.refused, 'app-protected');
  assert.match(absent.r.reply.message, /doesn't say it in the part that is checked/);
  assert.deepEqual(absent.asked, []);
});

test('prune: a ref grows a parent segment only when the last segment is ambiguous', () => {
  const w = [{ p: 'w0', role: 'AXWindow', title: 'W', frame: [0, 0, 500, 500], children: [
    { p: 'w0.0', role: 'AXToolbar', frame: [0, 0, 500, 40], children: [{ p: 'w0.0.0', role: 'AXButton', desc: 'Add', actions: ['AXPress'], frame: [0, 0, 20, 20] }] },
    { p: 'w0.1', role: 'AXGroup', desc: 'Sidebar', frame: [0, 40, 100, 400], children: [{ p: 'w0.1.0', role: 'AXButton', desc: 'Add', actions: ['AXPress'], frame: [0, 50, 20, 20] }] },
  ] }];
  const refs = U.prune(w).elements.map((e) => e.ref);
  assert.deepEqual(refs, ['toolbar > button[Add]', 'group[Sidebar] > button[Add]']);
});

test('findElement: #index, exact ref, unique suffix for replays, and a clear error when ambiguous', () => {
  const { elements } = U.prune(finderWindow(), { pid: 101 });
  assert.equal(U.findElement(elements, '#0').e.i, 0);
  assert.equal(U.findElement(elements, 'button[Back]').e.ref, 'button[Back]');
  const fz = U.findElement(elements, 'toolbar > button[Back]');
  assert.equal(fz.e.ref, 'button[Back]');
  assert.equal(fz.fuzzy, true, 'a longer recorded path still finds the element');
  assert.match(U.findElement(elements, '#999').error, /isn't on this screen/);
  assert.match(U.findElement(elements, 'button[Nope]').error, /isn't on this screen/);
  assert.equal(U.findElement(elements, 'button[OK]#2').e.frame[0], 700);
});

test('ls: Reins shape, actions narrowed to what is on screen, menus as exact items', async () => {
  const w = world();
  const L = await U.look({ ...w.opts });
  const v = L.view;
  assert.deepEqual(Object.keys(v).sort(), ['actions', 'context', 'focus', 'path', 'rev', 'state']);
  assert.equal(v.state.layer, 'ax');
  assert.equal(v.focus, 'Downloads');
  assert.deepEqual(v.path, ['mac', 'testmac', 'Finder', 'Downloads']);
  assert.equal(v.state.app.name, 'Finder');
  assert.equal(v.context.person.active, false);
  const by = Object.fromEntries(v.actions.map((a) => [a.name, a]));
  assert.ok(by.click.input.properties.element.enum.includes('button[Back]'));
  assert.ok(by.click.input.properties.element.enum.includes('#0'));
  assert.deepEqual(by.set_value.input.properties.element.enum.filter((x) => !x.startsWith('#')), ['searchfield[Search]']);
  assert.deepEqual(by.menu.input.properties.item.enum, ['File > New Finder Window'], 'only enabled leaf items, never the Apple menu');
  assert.ok(!by.open_app.input.properties.app.enum.includes('Example Vault'), 'the protected app is never offered');
  assert.deepEqual(by.activate.input.properties.app.enum, ['System Settings'], 'activate: running apps, minus the front one and protected ones');
  assert.ok(!by.type_secret, 'type_secret only exists when the config names Keychain items');
  assert.match(by.press_key.input.properties.key.pattern, /cmd/);
  assert.equal(v.rev, U.revOf(v));
});

test('ls: an app the owner config protects is never read', async () => {
  const w = world({ front: VAULT });
  const L = await U.look({ ...w.opts });
  assert.ok(!w.E.calls.some(([op, a]) => op === 'tree' && a.pid === VAULT.pid), 'no tree read of the protected app');
  assert.equal(L.view.state.elements.length, 0);
  assert.equal(L.view.state.protected.read, false);
  assert.match(L.view.state.note, /asked agents to leave it alone/);
  assert.ok(!L.view.actions.some((a) => ['click', 'type_text', 'press_key'].includes(a.name)), 'nothing that would land in it');
  assert.ok(L.view.actions.some((a) => a.name === 'activate'), 'switching away is still offered');
});

test('ls: no Accessibility permission says so, with the person step, and offers nothing that needs it', async () => {
  const w = world({ ax: false });
  const L = await U.look({ ...w.opts });
  assert.equal(L.view.state.layer, 'none');
  assert.equal(L.view.state.ax.trusted, false);
  assert.match(L.view.state.ax.fix, /Accessibility/);
  assert.ok(!L.view.actions.some((a) => a.name === 'click'));
  const r = await U.act('click', { element: '#0' }, w.opts);
  assert.equal(r.code, 2);
  assert.equal(r.reply.refused, 'permission-missing');
});

test('ls: a waiting alert from our own tool is shown on top, with its buttons as elements', async () => {
  const w = world({ windows: [{ owner: 'UserNotificationCenter', layer: 8, pid: UNC, frame: [500, 300, 400, 200] }], trees: { [UNC]: uncWindow('"node" wants access to control "Example Browser".') } });
  const L = await U.look({ ...w.opts });
  assert.equal(L.view.state.alerts.length, 1);
  assert.match(L.view.state.alerts[0].text, /node/);
  assert.ok(L.view.state.elements.some((e) => e.ref === 'alert > button[Allow]'));
});

test('do: action-unavailable names what is available; input-invalid names the path', async () => {
  const w = world();
  let r = await U.act('drag', {}, w.opts);
  assert.equal(r.code, 2);
  assert.equal(r.reply.refused, 'action-unavailable');
  assert.ok(r.reply.available.includes('click'));
  r = await U.act('press_key', { key: 'cmd+banana' }, w.opts);
  assert.equal(r.reply.refused, 'input-invalid');
  assert.equal(r.reply.path, '$.key');
  r = await U.act('click', { element: 'button[Nope]' }, w.opts);
  assert.equal(r.reply.path, '$.element');
  r = await U.act('set_value', { element: 'button[Back]', value: 'x' }, w.opts);
  assert.equal(r.reply.refused, 'input-invalid', 'an element that cannot take the action is refused');
  r = await U.act('type_text', { element: 'securetextfield[Password]', text: 'hunter2' }, w.opts);
  assert.equal(r.reply.refused, 'input-invalid', 'text never goes into a password field');
  assert.ok(!w.E.calls.some(([op]) => op === 'type'), 'nothing was typed');
});

test('do: person-active when someone used the Mac recently; nothing is touched', async () => {
  const w = world({ idle: 4 });
  const r = await U.act('click', { element: 'button[Share]' }, w.opts);
  assert.equal(r.code, 2);
  assert.equal(r.reply.refused, 'person-active');
  assert.ok(!w.E.calls.some(([op]) => ['perform', 'click', 'key', 'type'].includes(op)));
});

test('do: app-protected for a configured app, a consent we did not raise, and System Settings security panes', async () => {
  let w = world({ front: VAULT });
  let r = await U.act('press_key', { key: 'cmd+w' }, w.opts);
  assert.equal(r.reply.refused, 'app-protected');
  assert.match(r.reply.message, /asked agents to leave it alone/);
  r = await U.act('open_app', { app: 'Example Vault' }, world().opts);
  assert.equal(r.reply.refused, 'app-protected');

  w = world({ windows: [{ owner: 'UserNotificationCenter', layer: 8, pid: UNC }], trees: { [UNC]: uncWindow('"Zoom" wants access to your camera.') } });
  r = await U.act('click', { element: 'alert > button[Allow]' }, w.opts);
  assert.equal(r.reply.refused, 'app-protected', 'a prompt that does not name our tool is not answered');
  w = world({ windows: [{ owner: 'UserNotificationCenter', layer: 8, pid: UNC }], trees: { [UNC]: uncWindow('"node" wants access to control "Example Browser".') } });
  r = await U.act('click', { element: "alert > button[Don't Allow]" }, w.opts);
  assert.equal(r.reply.refused, 'app-protected', 'only Allow/OK answers our own prompt');
  r = await U.act('click', { element: 'alert > button[Allow]' }, w.opts);
  assert.equal(r.code, 0, 'a known tool\'s prompt may be allowed');
  assert.ok(w.E.calls.some(([op, a]) => op === 'click' && a.x === 770), 'a real click at the button, not an AX press');

  w = world({ front: SETTINGS, trees: { [SETTINGS.pid]: [{ p: 'w0', role: 'AXWindow', title: 'Privacy & Security', frame: [0, 0, 600, 400], children: [{ p: 'w0.0', role: 'AXCheckBox', desc: 'Accessibility', settable: true, frame: [10, 10, 20, 20], actions: ['AXPress'] }] }] } });
  r = await U.act('click', { element: '#0' }, w.opts);
  assert.equal(r.reply.refused, 'app-protected');
  assert.match(r.reply.message, /security/);
});

test('do: a caller\'s promptVerdict lets its own prompts be answered while a person is active, and only that button', async () => {
  const mk = () => world({ idle: 4, windows: [{ owner: 'UserNotificationCenter', layer: 8, pid: UNC }], trees: { [UNC]: uncWindow('"Example Tool" wants access to your Documents folder.') } });
  const promptVerdict = () => ({ answer: 'Allow', why: 'policy' });
  let w = mk();
  let r = await U.act('click', { element: 'alert > button[Allow]' }, { ...w.opts, promptVerdict });
  assert.notEqual(r.reply.refused, 'person-active', JSON.stringify(r.reply));
  assert.ok(w.E.calls.some(([op, a]) => op === 'perform' && a.action === 'AXPress' && a.pid === UNC), 'pressed through AX, no pointer');
  w = mk();
  r = await U.act('click', { element: "alert > button[Don't Allow]" }, { ...w.opts, promptVerdict });
  assert.equal(r.reply.refused, 'app-protected');
  assert.match(r.reply.message, /agents answer "Allow" \(policy\)/);
  w = mk();
  r = await U.act('click', { element: 'alert > button[Allow]' }, w.opts);
  assert.equal(r.reply.refused, 'app-protected', 'without a policy, a prompt naming no known tool is not answered');
});

test('do: click presses through AX at the resolved path, runs the gate protocol, and returns the settled screen', async () => {
  const w = world();
  let n = 0;
  w.E.state.trees[FINDER.pid] = () => (n++ > 0 ? finderWindow({ title: 'Documents' }) : finderWindow());
  await U.look({ ...w.opts });
  const r = await U.act('click', { element: 'button[Share]' }, w.opts);
  assert.equal(r.code, 0, JSON.stringify(r.reply));
  assert.equal(r.reply.how, 'AXPress');
  assert.ok(w.E.calls.some(([op, a]) => op === 'perform' && a.path === 'w0.1.2' && a.action === 'AXPress' && a.pid === FINDER.pid));
  assert.equal(r.L.view.focus, 'Documents', 'the reply carries the new screen');
  assert.ok(w.saved.length >= 2, 'gate pre and post were recorded');
  assert.ok(w.saved.at(-1).mark != null, 'post marks our input so the next action is not mistaken for a person');
});

test('do: set_value, menu, type_text into an element, press_key and open_app', async () => {
  const w = world();
  assert.equal((await U.act('set_value', { element: 'searchfield[Search]', value: 'pdf' }, w.opts)).code, 0);
  assert.ok(w.E.calls.some(([op, a]) => op === 'set' && a.path === 'w0.1.1.0' && a.value === 'pdf'));
  assert.equal((await U.act('menu', { item: 'File > New Finder Window' }, w.opts)).code, 0);
  assert.ok(w.E.calls.some(([op, a]) => op === 'perform' && a.path === 'm1.0'));
  assert.equal((await U.act('type_text', { element: 'searchfield[Search]', text: 'abc' }, w.opts)).code, 0);
  assert.ok(w.E.calls.some(([op, a]) => op === 'focus' && a.path === 'w0.1.1.0'));
  assert.ok(w.E.calls.some(([op, a]) => op === 'type' && a.text === 'abc'));
  assert.equal((await U.act('press_key', { key: 'cmd+w' }, w.opts)).code, 0);
  assert.ok(w.E.calls.some(([op, a]) => op === 'key' && a.combo === 'cmd+w'));
  const before = w.E.calls.length;
  const r = await U.act('open_app', { app: 'TextEdit' }, { ...w.opts });
  assert.equal(r.code, 0);
  assert.ok(w.E.calls.slice(before).some(([op, a]) => op === 'open' && a.path === '/System/Applications/TextEdit.app'));
});

test('do: a failed AX call is action-failed (exit 1) with the screen after it', async () => {
  const w = world({ fail: { set: { ok: false, error: 'ax--25200', message: 'setting AXValue failed' } } });
  const r = await U.act('set_value', { element: 'searchfield[Search]', value: 'x' }, w.opts);
  assert.equal(r.code, 1);
  assert.equal(r.reply.failed, 'action-failed');
  assert.ok(r.L.view);
});

test('do: a cached screen is reused (no second tree read before acting), and refreshed if its path went stale', async () => {
  const w = world();
  await U.look({ ...w.opts });
  const trees = () => w.E.calls.filter(([op]) => op === 'tree').length;
  const t0 = trees();
  await U.act('click', { element: 'button[Share]' }, { ...w.opts, settleMode: 'none' });
  assert.equal(trees() - t0, 1, 'only the read after the action');
  const t1 = trees();
  w.E.state.trees[FINDER.pid] = finderWindow({ extraRow: true });
  const r = await U.act('click', { element: 'row[new.txt]' }, { ...w.opts, settleMode: 'none' });
  assert.equal(r.code, 0, 'a ref missing from the cached screen triggers one fresh read');
  assert.equal(trees() - t1, 2);
});

test('type_secret reads the Keychain item on the Mac that types, only when the config allows the item', async () => {
  const w = world();
  w.opts.cache.secrets = ['mini-setup-filevault'];
  const asked = [];
  const r = await U.act('type_secret', { keychain_item: 'mini-setup-filevault', element: 'securetextfield[Password]' }, { ...w.opts, secret: async (k) => { asked.push(k); return 's3cret'; } });
  assert.equal(r.code, 0, JSON.stringify(r.reply));
  assert.deepEqual(asked, ['mini-setup-filevault']);
  assert.ok(!JSON.stringify(r.reply).includes('s3cret'), 'the secret is never in a reply');
  const bad = await U.act('type_secret', { keychain_item: 'something-else' }, w.opts);
  assert.equal(bad.reply.refused, 'input-invalid');
});

const RULE = { item: 'vault-pw', service: 'svc', account: 'acct', app: '^com\\.apple\\.finder$', text: 'downloads', window: null, why: 'scoped' };

test('a scoped secret is typed only into the one dialog its rule names, and the other dialogs never see it', async () => {
  for (const [name, rule, why] of [
    ['another app', { ...RULE, app: '^com\\.example\\.other$' }, /scoped to one dialog/],
    ['a window title that differs', { ...RULE, window: '^Documents$' }, /titled like/],
    ['text the dialog does not say', { ...RULE, text: 'enter the password for' }, /doesn't/],
  ]) {
    const w = world();
    w.opts.cache.secrets = ['vault-pw'];
    const asked = [];
    const r = await U.act('type_secret', { keychain_item: 'vault-pw', element: 'securetextfield[Password]' }, { ...w.opts, secretRules: [rule], secret: async (k) => { asked.push(k); return 's3cret'; } });
    assert.equal(r.reply.refused, 'app-protected', name);
    assert.match(r.reply.message, why, name);
    assert.deepEqual(asked, [], `${name}: the Keychain is not even read`);
  }
  const w = world();
  w.opts.cache.secrets = ['vault-pw'];
  const asked = [];
  const ok = await U.act('type_secret', { keychain_item: 'vault-pw', element: 'securetextfield[Password]' }, { ...w.opts, secretRules: [RULE], secret: async (k) => { asked.push(k); return 's3cret'; } });
  assert.equal(ok.code, 0, JSON.stringify(ok.reply));
  assert.deepEqual(asked, ['vault-pw']);
  assert.ok(!JSON.stringify(ok.reply).includes('s3cret'));
});

test('secretRuleVerdict: needs the app in front, no alert on top, a password field and the words the rule expects', () => {
  const rule = { item: 'x', app: '^com\\.apple\\.SetupAssistant$', text: 'to set up icloud.*enter the password for', window: null };
  const state = { app: { name: 'Setup Assistant', bundle: 'com.apple.SetupAssistant', front: true }, window: { title: null }, alerts: [], elements: [{ role: 'statictext', label: 'To set up iCloud, enter the password for “a@b.c”' }, { role: 'securetextfield', label: 'Password' }] };
  const field = { role: 'securetextfield' };
  assert.equal(U.secretRuleVerdict(rule, state, field), null);
  const broken = state.elements.map((e) => (e.role === 'statictext' ? { ...e, label: 'Message', value: e.label.replace(/ /g, '\n') } : e));
  assert.equal(U.secretRuleVerdict(rule, { ...state, elements: broken }, field), null, 'a line break inside the words is a space to the rule');
  assert.match(U.secretRuleVerdict(rule, { ...state, app: { ...state.app, front: false } }, field), /in front/);
  assert.match(U.secretRuleVerdict(rule, { ...state, alerts: [{ owner: 'UserNotificationCenter' }] }, field), /alert/);
  assert.match(U.secretRuleVerdict(rule, state, { role: 'textfield' }), /password field/);
  assert.match(U.secretRuleVerdict(rule, { ...state, elements: [{ role: 'statictext', label: 'Enter the password for “a”.' }] }, field), /doesn't/, 'another pane of the same app is not the dialog');
  assert.match(U.secretRuleVerdict(rule, { ...state, app: { ...state.app, bundle: 'com.apple.Safari' } }, field), /scoped to one dialog/);
});

test('a scoped secret reaches the accessibility layer, never a KVM\'s pixel layer, and is looked up by service and account', () => {
  const was = process.env.HACKAMORE_CONFIG_JSON;
  process.env.HACKAMORE_CONFIG_JSON = JSON.stringify({ secrets: ['plain', 'vault-pw'], secret_rules: [{ item: 'vault-pw', service: 'svc', account: 'acct', app: '^a$', text: 't' }] });
  try {
    assert.deepEqual(U.secretsFor().sort(), ['plain', 'vault-pw']);
    assert.deepEqual(U.pixelSecretsFor(), ['plain']);
  } finally { if (was == null) delete process.env.HACKAMORE_CONFIG_JSON; else process.env.HACKAMORE_CONFIG_JSON = was; }
  const rules = [{ item: 'vault-pw', service: 'svc', account: 'acct' }];
  assert.deepEqual(U.keychainArgs('vault-pw', { rules }), ['find-generic-password', '-s', 'svc', '-a', 'acct', '-w']);
  assert.deepEqual(U.keychainArgs('vault-pw', { rules, account: 'acct' }), ['find-generic-password', '-s', 'svc', '-a', 'acct', '-w']);
});

test('type_secret takes keychain_account to pick one of several accounts a service holds; a rule\'s pinned account can\'t be swapped', async () => {
  assert.deepEqual(U.keychainArgs('shared', { rules: [] }), ['find-generic-password', '-s', 'shared', '-w']);
  assert.deepEqual(U.keychainArgs('shared', { rules: [], account: 'adele@example.test' }), ['find-generic-password', '-s', 'shared', '-a', 'adele@example.test', '-w']);
  const w = world();
  w.opts.cache.secrets = ['shared'];
  const asked = [];
  const r = await U.act('type_secret', { keychain_item: 'shared', keychain_account: 'adele@example.test', element: 'securetextfield[Password]' }, { ...w.opts, secretRules: [], secret: async (k, o) => { asked.push([k, o.account]); return 's3cret'; } });
  assert.equal(r.code, 0, JSON.stringify(r.reply));
  assert.deepEqual(asked, [['shared', 'adele@example.test']]);
  assert.ok(!JSON.stringify(r.reply).includes('s3cret'));
  const w2 = world();
  w2.opts.cache.secrets = ['vault-pw'];
  const pinned = await U.act('type_secret', { keychain_item: 'vault-pw', keychain_account: 'someone-else', element: 'securetextfield[Password]' }, { ...w2.opts, secretRules: [RULE], secret: async () => assert.fail('the Keychain is not read') });
  assert.equal(pinned.reply.refused, 'input-invalid');
  assert.match(pinned.reply.message, /pinned/);
});

test('settle: one read when nothing changed after the quiet time, a confirming read when it did', async () => {
  let t = 0;
  const seq = ['a', 'b', 'b'];
  let i = 0;
  const lookFn = async () => ({ view: { rev: seq[Math.min(i++, seq.length - 1)] } });
  const r = await U.settle(lookFn, 'a', { quietMs: 100, sleepFn: async (ms) => { t += ms; }, now: () => t });
  assert.equal(r.view.rev, 'b');
  i = 0;
  const same = async () => { i++; return { view: { rev: 'a' } }; };
  t = 0;
  await U.settle(same, 'a', { quietMs: 100, sleepFn: async (ms) => { t += ms; }, now: () => t });
  assert.ok(i >= 2 && i <= 6, `polled ${i} times`);
});

test('batch: a form fill is one call; until is checked on the Mac; it stops at the first refusal', async () => {
  const w = world();
  let value = '';
  w.E.state.trees[FINDER.pid] = () => finderWindow({ value });
  const orig = w.E.req;
  w.E.req = async (op, a) => { if (op === 'set') value = a.value; return orig(op, a); };
  const r = await U.batch([
    { action: 'set_value', input: { element: 'searchfield[Search]', value: 'pdf' } },
    { action: 'click', input: { element: 'button[Share]' } },
    { until: { 'state.window.title': 'Downloads' } },
  ], w.opts);
  assert.equal(r.code, 0, JSON.stringify(r.reply));
  assert.equal(r.reply.steps.length, 3);
  assert.equal(r.L.view.state.elements.find((e) => e.role === 'searchfield').value, 'pdf');
  const bad = await U.batch([
    { action: 'click', input: { element: 'button[Share]' } },
    { action: 'click', input: { element: 'button[Nope]' } },
    { action: 'click', input: { element: 'button[Share]' } },
  ], w.opts);
  assert.equal(bad.code, 2);
  assert.equal(bad.reply.steps.length, 2, 'stopped at the refusal');
  assert.equal(bad.reply.refused, 'input-invalid');
  const unmet = await U.batch([{ until: { focus: 'Elsewhere' }, timeout_ms: 120 }], w.opts);
  assert.equal(unmet.code, 1);
  assert.equal(unmet.reply.failed, 'until-not-met');
});

test('named apps: an engine that answers trust and then nothing is not an app that is not running', async () => {
  const mute = { ok: false, error: 'engine-timeout', message: 'apps took over 5000 ms' };
  const fail = { apps: mute, front: mute, windows: mute, tree: mute };
  const acted = (w) => w.E.calls.some(([op]) => ['tree', 'type', 'perform', 'click', 'key', 'open', 'raise'].includes(op));
  for (const args of [{ cmd: 'ls' }, { cmd: 'do', action: 'press_key', input: { key: 'cmd+w' } }, { cmd: 'batch', steps: [{ action: 'press_key', input: { key: 'cmd+w' } }] }]) {
    const w = world({ fail });
    const r = await U.busHandler({ ...args, app: 'Finder' }, w.opts);
    const { reply } = JSON.parse(r.stdout);
    assert.deepEqual([r.exit, reply.failed, reply.refused], [1, 'action-failed', undefined], args.cmd);
    assert.match(reply.message, /didn't answer with the app list \(engine-timeout: apps took over 5000 ms\)\. Fix: run it again/, args.cmd);
    assert.equal(acted(w), false, args.cmd);
  }
  const w = world({ fail });
  assert.deepEqual(await U.appWindows(w.E, 'com.apple.finder'), { ok: false, error: 'engine-timeout', message: "the Mac engine didn't answer with the app list (engine-timeout: apps took over 5000 ms). Fix: run it again once this Mac is less busy", bundle: 'com.apple.finder' });
});

test('named apps: a menu-bar app is not called absent when the window list was not read', async () => {
  for (const windows of [{ ok: false, error: 'engine-timeout' }, { ok: true, windows: [], unread: true }]) {
    const w = world({ fail: { windows } });
    await assert.rejects(U.look({ ...w.opts, app: 'Example Editor' }), /didn't answer with the window list/);
    // an app the app list has needs no window list to be found
    assert.equal((await U.look({ ...w.opts, app: 'Finder' })).refusal, undefined);
  }
});

test('named apps: when the app list goes unanswered after an action, the action may have run', async () => {
  const w = world();
  const req = w.E.req;
  let dead = false;
  w.E.req = async (op, q) => { if (op === 'key') dead = true; return dead && op === 'apps' ? { ok: false, error: 'engine-timeout' } : req(op, q); };
  await assert.rejects(U.act('press_key', { key: 'cmd+w' }, { ...w.opts, app: 'Finder' }), /press_key may have run, but then the Mac engine didn't answer with the app list/);
});

test('named apps: missing targets are refused before reading or acting on the front app', async () => {
  for (const app of ['Findre', 'Example Editor']) {
    const w = world();
    const read = await U.busHandler({ cmd: 'ls', app }, w.opts);
    assert.equal(read.exit, 2);
    const readReply = JSON.parse(read.stdout);
    assert.equal(readReply.reply.refused, 'app-not-running');
    assert.equal(readReply.screen, null);
    assert.match(readReply.reply.message, app === 'Findre' ? /Finder/ : /open_app/);
    const action = await U.act('type_text', { text: 'wrong app' }, { ...w.opts, app });
    assert.equal(action.reply.refused, 'app-not-running');
    const batch = await U.batch([{ action: 'click', input: { element: 'button[Share]' } }], { ...w.opts, app });
    assert.equal(batch.reply.refused, 'app-not-running');
    const waiting = await U.batch([{ until: { focus: 'Finder' }, timeout_ms: 0 }], { ...w.opts, app });
    assert.equal(waiting.reply.refused, 'app-not-running');
    assert.ok(!w.E.calls.some(([op]) => ['tree', 'type', 'perform', 'click'].includes(op)));
  }
  const w = world();
  const opened = await U.act('open_app', { app: 'Example Editor' }, { ...w.opts, settleMode: 'none' });
  assert.equal(opened.code, 0);
  assert.ok(w.E.calls.some(([op]) => op === 'open'));
  const override = await U.batch([{ app: 'Example Editor', until: { focus: 'Finder' }, timeout_ms: 0 }], { ...w.opts, app: 'Finder' });
  assert.equal(override.reply.refused, 'app-not-running');
  const apps = [FINDER, SETTINGS];
  const stale = world({ apps });
  await U.look({ ...stale.opts, app: 'System Settings' });
  apps.pop();
  const gone = await U.act('press_key', { key: 'return' }, { ...stale.opts, app: 'System Settings' });
  assert.equal(gone.reply.refused, 'app-not-running');
  assert.ok(!stale.E.calls.some(([op]) => op === 'key'));
  const pixel = await U.busHandler({ cmd: 'do', layer: 'pixels', app: 'TextEdit', action: 'type_text', input: { text: 'wrong app' } }, w.opts);
  assert.equal(pixel.exit, 2);
  assert.match(JSON.parse(pixel.stdout).reply.message, /accessibility layer/);
  let called = false, output;
  const code = await U.cmdUiReins('batch', { kvm: 'example', steps: '[{"app":"TextEdit","action":"press_key","input":{"key":"return"}}]' }, {
    call: async () => { called = true; }, print: (o) => { output = o; },
  });
  assert.equal(code, 2);
  assert.equal(called, false);
  assert.match(output.error.problem, /pixel/i);
});

test('named apps: activating a missing app refuses without reading another screen', async () => {
  const w = world();
  const result = await U.busHandler({ cmd: 'do', action: 'activate', input: { app: 'Ntoes' } }, w.opts);
  const output = JSON.parse(result.stdout);
  assert.equal(result.exit, 2);
  assert.equal(output.reply.refused, 'app-not-running');
  assert.equal(output.screen, null);
  assert.ok(!w.E.calls.some(([op]) => ['tree', 'activate'].includes(op)));
});

test('named apps: a later front-app action does not reuse a missing-target refusal', async () => {
  const w = world();
  await U.look({ ...w.opts, app: 'Ntoes' });
  const result = await U.act('click', { element: 'button[Share]' }, { ...w.opts, settleMode: 'none' });
  assert.equal(result.code, 0, JSON.stringify(result.reply));
  const press = w.E.calls.find(([op]) => op === 'perform');
  assert.equal(press[1].pid, FINDER.pid);
});

test('wire: enums travel as {$from} and are rebuilt; a diff carries only what changed and rebuilds the same screen', async () => {
  const w = world();
  const a = (await U.look({ ...w.opts })).view;
  const pa = U.pack(a);
  assert.ok(JSON.stringify(pa).length < JSON.stringify(a).length);
  assert.deepEqual(U.unpack(pa).actions, a.actions, 'unpack(pack(v)) restores every enum');
  w.E.state.trees[FINDER.pid] = finderWindow({ extraRow: true, search: 'x' });
  w.opts.cache.last = null;
  const b = (await U.look({ ...w.opts })).view;
  const pb = U.pack(b);
  const d = U.diffView(pa, pb);
  assert.ok(d.put.some((e) => e.ref === 'row[new.txt]'), 'the new row');
  assert.ok(d.put.some((e) => e.ref === 'searchfield[Search]' && e.value === 'x'), 'the changed value');
  assert.ok(!d.put.some((e) => e.ref === 'button[Back]'), 'an element that only moved index is not resent');
  assert.ok(JSON.stringify(d).length < JSON.stringify(pb).length / 2, 'a diff is much smaller than the screen');
  const rebuilt = U.applyDiff(pa, d);
  assert.deepEqual(U.unpack(rebuilt).state, b.state);
  assert.deepEqual(U.unpack(rebuilt).actions, b.actions);
  assert.throws(() => U.applyDiff({ rev: 'other' }, d), /diff is against/);
});

test('wire: busHandler-style screens: full first, then a diff or "same" against the rev the caller holds', async () => {
  const cache = U.newCache();
  const w = world();
  const v1 = (await U.look({ ...w.opts })).view;
  const s1 = U.wireScreen(v1, null, cache);
  assert.ok(s1.view);
  const s2 = U.wireScreen(v1, s1.rev, cache);
  assert.equal(s2.same, true);
  w.E.state.trees[FINDER.pid] = finderWindow({ title: 'Documents' });
  const v2 = (await U.look({ ...w.opts })).view;
  const s3 = U.wireScreen(v2, s1.rev, cache);
  assert.ok(s3.diff);
  const held = s1.view;
  assert.equal(U.expand(s3, held).focus, 'Documents');
  assert.equal(U.expand(s3, { rev: 'nope' }), null, 'a diff against another rev is not applied');
});

test('client: callUi sends the held rev, applies the diff, and falls back to a full screen if the Mac forgot it', async () => {
  const dir = scratch();
  const w = world();
  const cache = U.newCache();
  const sent = [];
  const transport = async (args) => {
    sent.push(args.since || null);
    const L = await U.look({ ...w.opts });
    const forget = sent.length === 3;
    return { ok: true, via: 'bus', stdout: JSON.stringify({ code: 0, reply: { ok: true }, screen: U.wireScreen(L.view, forget ? 'unknown' : args.since, cache), ms: 5 }) + '\n' };
  };
  const a = await U.callUi('testmac', { cmd: 'ls' }, { transport, dir });
  assert.equal(a.view.focus, 'Downloads');
  w.E.state.trees[FINDER.pid] = finderWindow({ title: 'Documents' });
  const b = await U.callUi('testmac', { cmd: 'ls' }, { transport, dir });
  assert.ok(b.wire.diff, 'the second call got a diff');
  assert.equal(b.view.focus, 'Documents');
  assert.deepEqual(sent.slice(0, 2), [null, a.wire.rev]);
  fs.writeFileSync(U.screenFile('testmac', dir), JSON.stringify({ rev: 'stale', state: {}, actions: [] }));
  const c = await U.callUi('testmac', { cmd: 'ls' }, { transport, dir });
  assert.equal(c.view.focus, 'Documents');
});

test('--diff: another app is never compared, and ticking context alone is no change', async () => {
  const w = world();
  const a = U.pack((await U.look({ ...w.opts })).view);
  const ticked = { ...a, context: { ...a.context, as_of: 'later', ms: 99, person: { ...a.context.person, idle_s: 5 } } };
  assert.deepEqual(U.screenChanges(a, ticked).diff, { rev: a.rev, since: a.rev, unsure: 'what a password field holds is never read' }, 'the password field is why it is not called the same');
  assert.deepEqual(U.screenChanges(...(await notes('milk', 'milk'))).diff.same, true);
  assert.deepEqual(U.screenChanges(a, { ...a, context: { ...a.context, front: 'Mail' } }).diff.context, { front: 'Mail' });
  const other = { ...a, rev: 'other', state: { ...a.state, app: { ...a.state.app, name: 'Mail' } } };
  assert.match(U.screenChanges(a, other).why, /last screen read here was Finder, and this one is Mail/);
  assert.match(U.screenChanges(a, { ...a, state: { ...a.state, layer: 'pixels' } }).why, /Finder \(pixels\)/);
});

// What the engine sends for a text: trimmed and cut at 300, and what it is exactly when that differs (putText in swift/ax-engine.swift).
function sent(key, raw, max = 300) {
  const t = raw.trim(), cut = t.length > max ? `${t.slice(0, max)}…` : t;
  return { ...(t ? { [key]: cut } : {}), ...(raw === (t ? cut : '') ? {} : { whole: { [key]: { text: raw.slice(0, 300), chars: raw.length, ...(raw.length > 300 ? { hash: U.sha12(raw) } : {}) } } }) };
}
const noteWindow = (raw, { more = [], node = {}, title = 'Untitled' } = {}) => [{ p: 'w0', role: 'AXWindow', title, frame: [0, 0, 600, 400], children: [
  { p: 'w0.0', role: 'AXTextArea', desc: 'Note', frame: [0, 40, 600, 300], settable: true, ...sent('value', raw), ...node }, ...more] }];
async function screens(...windows) {
  const w = world();
  const out = [];
  for (const x of windows) { w.E.state.trees[FINDER.pid] = x; out.push(U.pack((await U.look({ ...w.opts })).view)); }
  return out;
}
const notes = (...texts) => screens(...texts.map((t) => noteWindow(t)));

test('--diff: every change to a text shows, whatever its length or place, and an untouched one is still the same', async () => {
  const long = 'x'.repeat(130), page = 'y'.repeat(900);
  for (const [was, now, why] of [
    [long, `${long} more`, 'past what the screen shows'],
    ['milk', 'milk\n', 'a line break at the end'],
    ['milk', 'milk ', 'a space at the end'],
    ['milk', ' milk', 'a space at the start'],
    ['a\nb', 'a\n\nb', 'a line break inside'],
    ['a\nb', 'a b', 'a line break that became a space'],
    ['', '\n', 'only a line break'],
    [page, `${page.slice(0, 700)}z${page.slice(701)}`, 'past what the engine sends'],
  ]) {
    const [a, b] = await notes(was, now);
    const { diff } = U.screenChanges(a, b);
    assert.deepEqual(diff.put?.map((e) => e.ref), ['textarea[Note]'], why);
    assert.equal(diff.same, undefined, why);
    assert.equal(diff.unshown, undefined, why);
    assert.equal(diff.unsure, undefined, why);
    assert.ok(JSON.stringify(diff).length < 600, `${why}: a small reply`);
    assert.doesNotMatch(D.replyText({ diff }), /the same/, why);
    for (const t of [was, now]) assert.deepEqual(Object.keys(U.screenChanges(...(await notes(t, t))).diff).sort(), ['rev', 'same', 'since'], why);
  }
  const [a, b] = await notes(long, `${long} more`);
  assert.match(D.replyText(U.screenChanges(a, b)), /textarea\[Note\] .*\(135 characters, not shown exactly\)/);
});

test('--diff: texts the screen leaves out count, and what no read can tell is said', async () => {
  const button = (help) => [{ p: 'w0.1', role: 'AXButton', title: 'Go', help, frame: [0, 0, 40, 20], actions: ['AXPress'] }];
  const [a, b, renamed] = await screens(noteWindow('x', { more: button('Runs it') }), noteWindow('x', { more: button('Stops it') }), noteWindow('x', { more: button('Runs it'), title: 'Other' }));
  assert.match(U.screenChanges(a, b).diff.unshown, /leaves out changed: a tooltip/);
  assert.equal(U.screenChanges(a, renamed).diff.unshown, undefined, 'a new window title is not a changed tooltip');
  assert.equal(U.screenChanges(a, a).diff.same, true);

  const w = world();
  w.E.state.trees[FINDER.pid] = noteWindow('x');
  const req = w.E.req;
  const read = async () => U.pack((await U.look({ ...w.opts })).view);
  const whole = await read();
  w.E.req = async (op, q) => { const x = await req(op, q); if (op === 'tree') delete x.whole_text; return x; };
  const old = await read();
  assert.match(U.screenChanges(old, old).diff.unsure, /hackamore agent install/, 'an engine from before this says so');
  assert.match(U.screenChanges(old, whole).diff.unsure, /^in the earlier read, /);
  assert.equal(U.screenChanges(old, old).diff.same, undefined);
  w.E.req = async (op, q) => { const x = await req(op, q); return op === 'tree' ? { ...x, truncated: true } : x; };
  const cut = await read();
  assert.match(U.screenChanges(cut, cut).diff.unsure, /more than one read covers/);
  assert.match(D.replyText(U.screenChanges(cut, cut)), /no change seen\n.*can't tell whether more changed/);
});

test('--diff: a date, a selection and a value nobody could read', async () => {
  const picker = (value, more = {}) => noteWindow('milk', { more: [{ p: 'w0.1', role: 'AXDateTimeArea', desc: 'Due', ...(value ? { other: { AXValue: value } } : {}), frame: [0, 0, 90, 20], ...more }] });
  const [a, b, blind] = await screens(picker('2027-03-04T09:00:00Z'), picker('2027-03-05T09:00:00Z'), picker(undefined, { unread: ['AXValue'] }));
  assert.deepEqual(U.screenChanges(a, b).diff.state.dates.map((e) => [e.label, e.value]), [['Due', '2027-03-05T09:00:00Z']]);
  assert.match(D.replyText(U.screenChanges(a, b)), /date\[Due\] .*2027-03-05/);
  assert.deepEqual(Object.keys(U.screenChanges(a, a).diff).sort(), ['rev', 'same', 'since']);
  const { diff } = U.screenChanges(blind, blind);
  assert.equal(diff.same, undefined);
  assert.match(diff.unsure, /datetimearea\[Due\]/);

  const marked = (selection) => noteWindow('milk', { node: { role: 'AXTextArea', desc: 'Note', value: 'milk', selection } });
  const page = (hash) => noteWindow('x', { more: [{ p: 'w0.1', role: 'AXGroup', frame: [0, 0, 90, 20], selection: { chars: 3, hash } }] });
  const [caret, one, two, p1, p2] = await screens(marked({ start: 1, end: 1 }), marked({ start: 1, end: 2 }), marked({ start: 1, end: 3 }), page('a'), page('b'));
  assert.match(D.replyText(U.screenChanges(caret, one)), /selected 1 to 2/);
  assert.match(D.replyText(U.screenChanges(one, two)), /selected 1 to 3/);
  assert.equal(U.screenChanges(two, two).diff.same, true);
  const [again] = await screens(marked({ end: 3, start: 1 }));
  assert.equal(U.screenChanges(two, again).diff.same, true, 'the engine\'s key order is no change');
  assert.ok(U.screenChanges(p1, p2).diff.unshown, 'also in something the screen leaves out');

  const w = world();
  w.E.state.trees[FINDER.pid] = noteWindow('x');
  const req = w.E.req;
  w.E.req = async (op, q) => { const x = await req(op, q); if (op === 'tree') delete x.all_values; return x; };
  const old = U.pack((await U.look({ ...w.opts })).view);
  assert.match(U.screenChanges(old, old).diff.unsure, /dates and selected text .*hackamore agent install/);
});

// Things the screen has no element for: a named group, a table cell and a picture with no action.
test('--diff: what is selected, turned off or moved counts on things the screen does not list', async () => {
  for (const role of ['AXGroup', 'AXCell', 'AXImage']) {
    const page = (one = {}, two = {}) => noteWindow('x', { more: [
      { p: 'w0.1', role: 'AXButton', title: 'OK', frame: [0, 0, 40, 20], actions: ['AXPress'] },
      { p: 'w0.2', role, desc: 'Photo 0', frame: [50, 0, 40, 20], enabled: true, ...one },
      { p: 'w0.3', role, desc: 'Photo 1', frame: [100, 0, 40, 20], enabled: true, ...two }] });
    const [was, still, picked, off, moved] = await screens(page({ selected: true }), page({ selected: true }), page({}, { selected: true }), page({ selected: true, enabled: false }), page({ selected: true, frame: [50, 5, 40, 20] }));
    assert.ok(!was.state.elements.some((e) => /Photo/.test(e.ref)), `${role} is not listed`);
    assert.deepEqual(Object.keys(U.screenChanges(was, still).diff).sort(), ['rev', 'same', 'since'], role);
    for (const [why, now] of Object.entries({ picked, off, moved })) {
      const { diff } = U.screenChanges(was, now);
      assert.equal(diff.same, undefined, `${role} ${why}`);
      assert.match(diff.unshown, /selected, turned off/, `${role} ${why}`);
      assert.doesNotMatch(D.replyText({ diff }), /the same/);
    }
  }
});

// Seen in every AppKit window on macOS 15: the zoom button gains it after the first read.
test('--diff: the empty group macOS adds inside a title bar button is no change, but anything it says is', async () => {
  const bar = (kids) => noteWindow('x', { more: [{ p: 'w0.1', role: 'AXButton', subrole: 'AXFullScreenButton', frame: [40, 0, 14, 16], actions: ['AXPress'], children: kids }] });
  const group = { p: 'w0.1.0', role: 'AXGroup', frame: [40, 0, 14, 16] };
  const [none, some, moved, picked, unread] = await screens(bar([]), bar([group]), bar([{ ...group, frame: [45, 0, 14, 16] }]), bar([{ ...group, selected: true }]), bar([{ ...group, unread: ['everything'] }]));
  assert.equal(U.screenChanges(none, some).diff.same, true);
  assert.equal(U.screenChanges(some, moved).diff.same, true);
  assert.equal(U.screenChanges(some, picked).diff.same, undefined);
  assert.equal(U.screenChanges(some, unread).diff.same, undefined);
});

test('--diff: other changes nothing on the screen shows are never "same"', async () => {
  const group = (more) => noteWindow('x', { more: [{ p: 'w0.1', role: 'AXGroup', desc: 'Box', frame: [0, 0, 90, 20], ...more }] });
  const inside = (value) => ({ frame: [0, 0, 90, 0], children: [{ p: 'w0.1.0', role: 'AXStaticText', value, frame: [0, 0, 40, 20] }] });
  const go = (help) => noteWindow('x', { more: [{ p: 'w0.1', role: 'AXButton', title: 'Go', ...(help ? { help } : {}), frame: [0, 0, 40, 20], actions: ['AXPress'] }] });
  for (const [why, was, now] of [
    ['a text in something of no height', group(inside('1')), group(inside('2'))],
    ['the keyboard focus, when only the app says where it is', group({}), group({ app_focus: true })],
    ['a value that is no text', group({ other: { AXValue: '1' } }), group({ other: { AXValue: '2' } })],
    ['a tooltip with the words of the label going away', go('Go'), go()],
  ]) {
    const [a, b] = await screens(was, now);
    assert.equal(U.screenChanges(a, b).diff.same, undefined, why);
    assert.equal(U.screenChanges(a, a).diff.same, true, `${why}: untouched`);
  }
  const many = Array.from({ length: 160 }, (_, k) => ({ p: `w0.${k + 1}`, role: 'AXButton', title: `B${k}`, frame: [0, 0, 40, 20], actions: ['AXPress'] }));
  const [far] = await screens(noteWindow('x', { more: [...many, { p: 'w0.200', role: 'AXSecureTextField', desc: 'Password', secure: true, frame: [0, 0, 40, 20] }] }));
  assert.ok(U.screenChanges(far, far).diff.unsure, 'a password field past the last element listed');
});

test('--diff: what an app failed to give is said, and what it always holds back is named beside "same"', async () => {
  const w = world();
  const req = w.E.req;
  const read = async (tree, answers = {}) => {
    w.E.state.trees[FINDER.pid] = tree;
    w.E.req = async (op, q) => answers[op] || req(op, q);
    return U.pack((await U.look({ ...w.opts, cache: Object.assign(U.newCache(), { secrets: [] }) })).view);
  };
  for (const [role, attr] of [['AXDisclosureTriangle', 'AXValue'], ['AXButton', 'AXTitle'], ['AXGroup', 'AXSelected'], ['AXGroup', 'AXChildren'], ['AXCell', 'AXEnabled']]) {
    const a = await read(noteWindow('x', { more: [{ p: 'w0.1', role, frame: [0, 0, 40, 20], unread: [attr] }] }));
    const { diff } = U.screenChanges(a, a);
    assert.equal(diff.same, undefined, `${role} ${attr}`);
    assert.match(diff.unsure, new RegExp(role.slice(2).toLowerCase()));
  }
  const quiet = await read(noteWindow('x', { more: [{ p: 'w0.1', role: 'AXImage', frame: [0, 0, 40, 20], not_given: ['AXDescription'] }] }));
  const { diff } = U.screenChanges(quiet, quiet);
  assert.deepEqual([diff.same, diff.not_given, diff.unsure], [true, ['description of image'], undefined]);
  assert.match(D.replyText({ diff }), /the screen is the same \(the app doesn't give: description of image\)/);
  // Finder's folders and Calendar's month never say what can be done to them
  const card = (over, title = 'Books') => noteWindow('x', { more: [{ p: 'w0.1', role: 'AXGroup', title, frame: [0, 0, 40, 20], ...over }] });
  const mute = await read(card({ not_given: ['AXActions'] }));
  const folder = U.screenChanges(mute, mute).diff;
  assert.deepEqual([folder.same, folder.not_given, folder.unsure], [true, ['actions of group'], undefined]);
  for (const over of [{ selected: true }, { enabled: false }, { frame: [9, 0, 40, 20] }]) assert.equal(U.screenChanges(mute, await read(card({ not_given: ['AXActions'], ...over }))).diff.same, undefined, JSON.stringify(over));
  const pressable = U.screenChanges(await read(card({ actions: ['AXPress'] })), mute).diff;
  assert.deepEqual([pressable.same, pressable.del, pressable.not_found], [undefined, undefined, ['group[Books]']], 'still there, only its actions went unsaid');
  for (const [op, reply] of [['windows', { ok: false, error: 'engine-timeout' }], ['windows', { ok: true, windows: [], unread: true }], ['front', { ok: false, error: 'engine-timeout' }]]) {
    const a = await read(noteWindow('x'), { [op]: reply });
    assert.equal(U.screenChanges(a, a).diff.same, undefined, `${op} gave no answer`);
  }
});

// The refs and numbers below are the ones hackamore gave before date fields were read (main at 3d3de86).
test('date fields: saved steps and numbered checks still reach the same controls', async () => {
  const date = (k, label, value) => ({ p: `w0.${k}`, role: 'AXDateTimeArea', ...(label ? { desc: label } : {}), other: { AXValue: value }, frame: [0, 30 * k, 200, 24], children: [
    { p: `w0.${k}.0`, role: 'AXIncrementor', value: `${k}`, frame: [180, 30 * k, 20, 24], actions: ['AXIncrement', 'AXDecrement'] }] });
  const after = [{ p: 'w0.8', role: 'AXCheckBox', title: 'All day', value: 1, frame: [0, 200, 90, 20], actions: ['AXPress'] }, { p: 'w0.9', role: 'AXTextField', desc: 'Place', value: 'Oslo', frame: [0, 230, 90, 20], settable: true }];
  for (const labels of [['Start'], [null], ['Start', 'End'], [null, null]]) {
    const dates = (day) => labels.map((l, k) => date(k, l, `2027-03-0${k + day}T09:00:00Z`));
    const read = async (day) => { const w = world(); w.E.state.trees[FINDER.pid] = [{ p: 'w0', role: 'AXWindow', title: 'Event', frame: [0, 0, 400, 400], children: [...dates(day), ...after] }]; return U.look({ ...w.opts }); };
    const L = await read(4);
    const two = labels.length === 2;
    assert.deepEqual(L.view.state.elements.map((e) => e.ref), ['incrementor', ...(two ? ['incrementor#2'] : []), 'checkbox[All day]', 'textfield[Place]'], String(labels));
    assert.equal(U.findElement(L.elements, 'incrementor').e.at.p, 'w0.0.0');
    if (two) assert.equal(U.findElement(L.elements, 'incrementor#2').e.at.p, 'w0.1.0');
    assert.equal(U.uiHolds({ [`state.elements.${two ? 3 : 2}.value`]: 'Oslo' }, L, R.holds), true);
    assert.deepEqual(L.view.state.dates.map((d) => d.label), labels);
    const { diff } = U.screenChanges(U.pack(L.view), U.pack((await read(5)).view));
    assert.equal(diff.same, undefined);
    assert.deepEqual(diff.state.dates.map((d) => d.value.slice(0, 10)), labels.map((_, k) => `2027-03-0${k + 5}`));
  }
});

test('batch: when the engine stops answering, the steps that ran are told', async () => {
  const w = world();
  w.E.state.trees[FINDER.pid] = noteWindow('x', { more: [{ p: 'w0.1', role: 'AXButton', title: 'Go', frame: [0, 0, 40, 20], actions: ['AXPress'] }] });
  const req = w.E.req;
  let dead = false;
  w.E.req = async (op, q) => { if (op === 'perform') { dead = true; w.opts.cache.trust = null; } return dead && op === 'trust' ? { ok: false, error: 'engine-silent' } : req(op, q); };
  const r = await U.batch([{ until: { $contains: 'Go' } }, { action: 'click', input: { element: 'button[Go]' } }, { action: 'click', input: { element: 'button[Go]' } }], { ...w.opts });
  assert.equal(r.code, 1);
  assert.deepEqual(r.reply.steps.map((s) => s.ok), [true, false]);
  assert.match(r.reply.message, /click may have run, but then the Mac engine didn't answer/);
  assert.doesNotMatch(JSON.stringify(r.reply), /Accessibility|permission/i);
});

test('--diff: menu items that could not be read are not called gone', async () => {
  const w = world({ menus: structuredClone(MENUS) });
  w.E.state.trees[FINDER.pid] = noteWindow('x');
  const read = async () => U.pack((await U.look({ ...w.opts, menuAgeMs: 0 })).view);
  const full = await read();
  w.E.req = ((req) => async (op, q) => { const x = await req(op, q); if (op === 'menus') x.menus = [x.menus[0], { p: 'm1', title: 'File', unread: true }]; return x; })(w.E.req);
  const { diff } = U.screenChanges(full, await read());
  assert.equal(diff.menus, undefined);
  assert.equal(diff.same, undefined);
});

// `answers` stands in for whole engine replies, as a slow or silent app makes them.
async function readWith(tree, answers = {}) {
  const w = world();
  w.E.state.trees[FINDER.pid] = tree;
  const req = w.E.req;
  w.E.req = async (op, q) => { const x = await req(op, q); return answers[op] ? { ...x, ...answers[op] } : x; };
  return U.pack((await U.look({ ...w.opts, menuAgeMs: 0 })).view);
}

test('--diff: a menu item too slow to check is neither offered nor gone, and the reply says why it is unsure', async () => {
  const menus = (item) => ({ menus: [{ p: 'm1', title: 'File', items: [{ p: 'm1.0', title: 'New' }, ...(item ? [{ p: 'm1.1', title: 'Close', ...item }] : [])] }] });
  const read = (item, more) => readWith(noteWindow('x'), { menus: { ...menus(item), ...more } });
  const full = await read({ enabled: true });
  for (const [why, item] of [['its state', { unread: true }], ['its name', { title: '', enabled: true, unread: true }]]) {
    const blind = await read(item, { unchecked: true });
    assert.ok(!JSON.stringify(blind.actions).includes('File > Close'), `${why}: not offered`);
    for (const [a, b] of [[full, blind], [blind, blind], [blind, full]]) {
      const { diff } = U.screenChanges(a, b);
      assert.equal(diff.same, undefined, why);
      assert.equal(diff.menus, undefined, why);
      assert.match(diff.unsure, /too slow to check every menu item/, why);
    }
  }
  assert.equal(U.screenChanges(full, await read({ enabled: true }, { unchecked: true })).diff.same, true, 'an empty answer that decides nothing, such as a shortcut, is no doubt');
  for (const now of [{ enabled: false }, null]) assert.deepEqual(U.screenChanges(full, await read(now)).diff.menus, { gone: ['File > Close'] });
});

test('--diff: a window\'s title and place are told however many items it holds', async () => {
  const A = [0, 0, 600, 400], B = [30, 20, 600, 400];
  for (const n of [150, 151, 160]) {
    const more = Array.from({ length: n - 1 }, (_, k) => ({ p: `w0.${k + 1}`, role: 'AXButton', title: `B${k}`, frame: [40, 40, 40, 20], actions: ['AXPress'] }));
    const read = (title, frame = A, node = {}) => { const [w] = noteWindow('x', { more, title }); return readWith([{ ...w, frame, ...node }]); };
    const titles = { none: null, draft: 'Draft', other: 'Letter' };
    for (const [from, to] of [['none', 'draft'], ['draft', 'none'], ['draft', 'other'], ['draft', 'draft'], ['none', 'none']]) {
      for (const frame of [A, B]) {
        const why = `${n} items, ${from} to ${to}${frame === B ? ', moved' : ''}`;
        const { diff } = U.screenChanges(await read(titles[from]), await read(titles[to], frame));
        if (from === to && frame === A) { assert.deepEqual(Object.keys(diff).sort(), ['rev', 'same', 'since'], why); continue; }
        assert.equal(diff.same, undefined, why);
        assert.equal(diff.unsure, undefined, why);
        assert.deepEqual(diff.state.window, { title: titles[to], frame }, why);
        assert.equal(diff.focus, from === to ? undefined : titles[to] || 'Finder', why);
        assert.equal(diff.put, undefined, why);
        assert.match(D.replyText({ diff }), new RegExp(`window: ${titles[to] ? `"${titles[to]}"` : 'no title'}, at ${frame[0]},${frame[1]}, 600 by 400`), why);
      }
    }
    const seen = await read('Draft');
    for (const [node, why] of [[{ unread: ['AXTitle'] }, /the window's title/], [{ unchecked: ['AXTitle'] }, /too slow to check/]]) {
      const blind = await read(null, A, node), moved = await read(null, B, node);
      for (const [a, b] of [[seen, blind], [blind, seen]]) {
        const { diff } = U.screenChanges(a, b);
        assert.match(diff.unsure, why, `${n} items`);
        assert.deepEqual([diff.same, diff.focus, diff.path, diff.state], [undefined, undefined, undefined, undefined], `${n} items: no change is claimed`);
      }
      assert.deepEqual(U.screenChanges(seen, moved).diff.state, { window: { frame: B } }, `${n} items: the move is still told`);
    }
    const lost = await read('Letter', undefined, { frame: undefined, unread: ['AXPosition'] });
    const { diff } = U.screenChanges(seen, lost);
    assert.match(diff.unsure, /the window's place/);
    assert.deepEqual([diff.focus, diff.state.window], ['Letter', { title: 'Letter' }], `${n} items: the title is still told`);
  }
});

test('--diff: a title or window that went unread changes nothing it leads to: actions, protection and notes', async () => {
  const A = [0, 0, 600, 400], B = [30, 20, 600, 400], MAIL = { pid: 505, name: 'Mail', bundle: 'com.apple.mail' };
  const noAnswer = { ok: false, error: 'timeout', windows: [] };
  const names = (diff) => (diff.actions_put || []).map((a) => a.name);
  for (const [app, title, why] of [[FINDER, 'Draft', 'Finder'], [SETTINGS, 'Privacy & Security', 'a protected page']]) {
    for (const n of [20, 150, 151, 160]) {
      const more = Array.from({ length: n - 1 }, (_, k) => ({ p: `w0.${k + 1}`, role: 'AXButton', title: `B${k}`, frame: [40, 40, 40, 20], actions: ['AXPress'] }));
      const read = async ({ title: t = title, frame = A, node = {}, text = 'x', tree, windows, apps = [], onScreen = [] } = {}) => {
        const [w] = noteWindow(text, { more, title: t });
        const o = world({ front: app, apps: [FINDER, VAULT, SETTINGS, ...apps], windows: onScreen, trees: { [app.pid]: [{ ...w, frame, ...node }] } });
        const req = o.E.req, answers = { tree, windows };
        o.E.req = async (op, q) => { const x = await req(op, q); return answers[op] ? { ...x, ...answers[op] } : x; };
        return U.pack((await U.look({ ...o.opts, cache: Object.assign(U.newCache(), { secrets: ['demo'] }), menuAgeMs: 0 })).view);
      };
      const bare = { title: undefined, frame: undefined, children: [] };
      const seen = await read();
      const quiet = (diff, what) => {
        const told = JSON.stringify(diff).slice(0, 900);
        assert.deepEqual([diff.same, diff.focus, diff.path, diff.actions_put, diff.actions_order, diff.context?.running], Array(6).fill(undefined), `${what}: ${told}`);
        for (const k of ['note', 'protected', 'app']) assert.ok(!(k in (diff.state || {})) && !(diff.state_del || []).includes(k), `${what}, ${k}: ${told}`);
        assert.ok(diff.unsure, what);
        assert.doesNotMatch(D.replyText({ diff }), /what can be done here|protected|note/, what);
      };
      const missed = { 'title unread': { title: null, node: { unread: ['AXTitle'] } }, 'title too slow': { title: null, node: { unchecked: ['AXTitle'] } }, 'everything unread': { node: { ...bare, unread: ['everything'] } }, 'everything too slow': { node: { ...bare, unchecked: ['everything'] } }, 'windows unread': { tree: { windows: [], unread: ["the app's windows"] } }, 'a timeout': { tree: noAnswer } };
      for (const [kind, how] of Object.entries(missed)) {
        const blind = await read(how);
        for (const [from, to, way] of [[seen, blind, 'now'], [blind, seen, 'earlier']]) {
          const { diff } = U.screenChanges(from, to);
          quiet(diff, `${why}, ${n} items, ${kind} ${way}`);
          assert.equal(diff.state, undefined, `${why}, ${n} items, ${kind} ${way}`);
        }
        const opened = await read({ ...how, apps: [MAIL] });
        for (const [from, to] of [[seen, opened], [blind, await read({ apps: [MAIL] })]]) {
          const { diff } = U.screenChanges(from, to);
          assert.ok(diff.unsure);
          const activate = diff.actions_put.find((a) => a.name === 'activate');
          assert.ok(activate.input.properties.app.enum.includes('Mail'), `${why}, ${n} items, ${kind}: a new app to switch to is still told`);
          for (const a of diff.actions_put.filter((x) => x.name !== 'activate')) assert.ok(!('from' in a) && a.input.properties.app.enum.includes('Mail'), `${why}, ${n} items, ${kind}: ${a.name} is told for the new app, without the window it couldn't name`);
        }
        if (!/^title/.test(kind)) continue;
        const moved = await read({ ...how, frame: B }), typed = await read({ ...how, text: 'milk' });
        for (const [from, to, frame] of [[seen, moved, B], [moved, seen, A]]) {
          const { diff } = U.screenChanges(from, to);
          quiet(diff, `${why}, ${n} items, ${kind}, moved`);
          assert.deepEqual(diff.state, { window: { frame } }, `${why}, ${n} items, ${kind}: the move is still told`);
        }
        const { diff } = U.screenChanges(seen, typed);
        quiet(diff, `${why}, ${n} items, ${kind}, typed`);
        assert.deepEqual(diff.put.map((e) => e.value), ['milk'], `${why}, ${n} items, ${kind}: the new value is still told`);
      }
      const drive = [{ pid: 606, owner: 'OneDrive', title: 'Set up', frame: [0, 0, 400, 300], layer: 0 }];
      const [withDrive, listless] = [await read({ onScreen: drive }), await read({ onScreen: drive, windows: noAnswer })];
      for (const [from, to] of [[withDrive, listless], [listless, withDrive]]) quiet(U.screenChanges(from, to).diff, `${why}, ${n} items: a menu-bar app's window went unread`);

      const other = await read({ title: app === SETTINGS ? 'Appearance' : 'Letter' });
      for (const [from, to] of [[seen, other], [other, seen]]) {
        const { diff } = U.screenChanges(from, to);
        assert.equal(diff.unsure, undefined);
        assert.equal(diff.focus, to.focus, `${why}, ${n} items: a real new title is told`);
        assert.ok(names(diff).includes('type_text'));
        if (app === SETTINGS) assert.ok(to === seen ? /Privacy/.test(diff.state.protected.why) : diff.state_del.includes('protected'), `${n} items: entering or leaving a protected page is told`);
      }
    }
  }
});

test('--diff: windows that could not be read are not called closed', async () => {
  const was = await readWith(noteWindow('x'));
  for (const tree of [{ windows: [], unread: ["the app's windows"] }, { ok: false, error: 'timeout', windows: [] }]) {
    const { diff } = U.screenChanges(was, await readWith(noteWindow('x'), { tree }));
    assert.deepEqual([diff.same, diff.focus, diff.path, diff.state, diff.state_del], [undefined, undefined, undefined, undefined, undefined], JSON.stringify(diff));
    assert.ok(diff.unsure);
  }
  const small = await readWith([{ ...noteWindow('x')[0], minimized: true }]);
  const blind = U.screenChanges(small, await readWith(noteWindow('x'), { tree: { unread: ['whether a window is minimized'] } })).diff;
  assert.deepEqual([blind.same, blind.state], [undefined, undefined]);
  assert.match(blind.unsure, /minimized/);
});

test('--diff: in a window with more items than are listed, a new order and a new app to switch to are told', async () => {
  const button = (k) => ({ p: `w0.${k + 1}`, role: 'AXButton', title: `B${k}`, frame: [40, 40, 40, 20], actions: ['AXPress'] });
  const all = Array.from({ length: 160 }, (_, k) => button(k));
  const swapped = [all[1], all[0], ...all.slice(2)];
  const [a, b] = await screens(noteWindow('x', { more: all }), noteWindow('x', { more: swapped }));
  const { diff } = U.screenChanges(a, b);
  assert.equal(diff.same, undefined);
  assert.deepEqual(diff.order.slice(0, 3), ['textarea[Note]', 'button[B1]', 'button[B0]']);
  assert.match(D.replyText({ diff }), /the order of the elements/);
  const installed = { ...a, rev: 'later', actions: a.actions.map((x) => (x.name === 'press_key' ? { ...x, title: 'new' } : x)) };
  assert.deepEqual(U.screenChanges(a, installed).diff.actions_put?.map((x) => x.name), ['press_key']);
});

test('--diff: two reads with different hashes are never the same without a stated reason', async () => {
  const [a] = await screens(noteWindow('x'));
  const { diff } = U.screenChanges(a, { ...a, rev: 'later', added_by_a_newer_agent: 1 });
  assert.equal(diff.same, undefined);
  assert.match(diff.unsure, /differ in something this reply can't name/);
  const dates = [{ label: 'Start', value: '1', frame: [0, 0, 9, 9] }, { label: 'End', value: '2', frame: [0, 9, 9, 9] }];
  const withDates = (list, rev, more) => ({ ...a, rev, state: { ...a.state, dates: list }, context: { ...a.context, ...more } });
  assert.ok(U.screenChanges(withDates(dates, 'one'), withDates([...dates].reverse(), 'two')).diff.unsure);
  assert.ok(U.screenChanges(withDates(dates, 'one', { menus_read: false }), withDates([...dates].reverse(), 'two')).diff.unsure, 'uncompared menus explain only the menus');
});

test('--diff: an element that could not be read or found is not called gone or changed', async () => {
  const page = (one, two) => noteWindow('x', { more: [
    { p: 'w0.1', role: 'AXButton', title: 'Send', enabled: true, frame: [0, 0, 40, 20], actions: ['AXPress'], ...one },
    ...(two === null ? [] : [{ p: 'w0.2', role: 'AXButton', title: 'Mail', frame: [50, 0, 40, 20], actions: ['AXPress'], ...two }])] });
  const was = await readWith(page());
  const state = U.screenChanges(was, await readWith(page({ enabled: undefined, unchecked: ['AXEnabled'] }), { tree: { unchecked: true } })).diff;
  assert.deepEqual([state.same, state.put, state.del], [undefined, undefined, undefined]);
  assert.match(state.unsure, /too slow to check every answer/);
  const blind = await readWith(page({ enabled: undefined, unchecked: ['AXEnabled'] }), { tree: { unchecked: true } });
  assert.deepEqual(blind.state.elements.find((e) => /Send/.test(e.ref)).unread, ['enabled']);
  assert.match(D.treeText(blind), /button\[Send\].*couldn't read: enabled/);

  const name = U.screenChanges(was, await readWith(page({ title: undefined, unread: ['AXTitle'] }))).diff;
  assert.equal(name.del, undefined, JSON.stringify(name));
  assert.ok(name.not_found.includes('button[Send]'));
  assert.match(D.replyText({ diff: name }), /may still be there: button\[Send\]/);
  assert.ok(name.unsure);

  assert.deepEqual(U.screenChanges(was, await readWith(page({}, null))).diff.del, ['button[Mail]'], 'with everything read, gone is gone');
  const silent = U.screenChanges(was, await readWith(page(), { tree: { ok: false, error: 'engine-timeout', windows: [] } })).diff;
  assert.equal(silent.del, undefined);
  assert.match(silent.unsure, /didn't answer in time/);
  const focus = await readWith(page(), { tree: { unread: ['what has the keyboard focus'] } });
  assert.match(U.screenChanges(focus, focus).diff.unsure, /keyboard focus/);
});

test('--diff: a control with no name but the description its app fails to give is never "same"', async () => {
  const quiet = { frame: [0, 0, 40, 20], not_given: ['AXDescription'] };
  for (const [why, node, unsure] of [
    ['icon button', { role: 'AXButton', actions: ['AXPress'] }, true],
    ['icon switch', { role: 'AXCheckBox', value: 1, actions: ['AXPress'] }, true],
    ['named button', { role: 'AXButton', title: 'Mute', actions: ['AXPress'] }, false],
    ['text area', { role: 'AXTextArea', value: 'milk', settable: true }, false],
    ['outline', { role: 'AXOutline' }, false],
  ]) {
    const a = await readWith(noteWindow('x', { more: [{ p: 'w0.1', ...quiet, ...node }] }));
    const { diff } = U.screenChanges(a, a);
    assert.equal(diff.same, unsure ? undefined : true, why);
    if (unsure) assert.match(diff.unsure, /\(its name\)/, why);
    else assert.equal(diff.unsure, undefined, why);
  }
});

test('--diff: only the dates that changed are listed, and a removed one is named as removed', async () => {
  const page = (dates) => noteWindow('x', { more: Object.entries(dates).map(([label, day], k) => ({ p: `w0.${k + 1}`, role: 'AXDateTimeArea', desc: label, other: { AXValue: `2027-03-0${day}T09:00:00Z` }, frame: [0, 30 * k, 90, 20] })) });
  const [both, start, none, later, swapped] = await screens(page({ Start: 4, End: 5 }), page({ Start: 4 }), page({}), page({ Start: 4, End: 6 }), page({ End: 5 }));
  const told = (a, b) => {
    const { rev: _r, since: _s, ...d } = U.screenChanges(a, b).diff;
    assert.equal(d.unshown, undefined, JSON.stringify(d));
    return { changed: d.state?.dates?.map((x) => [x.label, x.value]), gone: d.dates_gone, text: D.replyText({ diff: d }) };
  };
  const end = { label: 'End', value: '2027-03-05T09:00:00Z' }, first = { label: 'Start', value: '2027-03-04T09:00:00Z' };
  let r = told(both, start);
  assert.deepEqual([r.changed, r.gone], [undefined, [end]]);
  assert.match(r.text, /gone: date\[End\], which was "2027-03-05/);
  assert.doesNotMatch(r.text, /Start/);
  r = told(both, none);
  assert.deepEqual([r.changed, r.gone], [undefined, [first, end]]);
  assert.match(r.text, /gone: date\[Start\][^]*gone: date\[End\]/);
  r = told(both, later);
  assert.deepEqual([r.changed, r.gone], [[['End', '2027-03-06T09:00:00Z']], undefined]);
  assert.match(r.text, /date\[End\] .*2027-03-06/);
  assert.doesNotMatch(r.text, /Start|gone/);
  assert.deepEqual(told(start, both).changed, [['End', '2027-03-05T09:00:00Z']]);
  assert.deepEqual(told(both, swapped).gone, [first]);

  // the one with the focus is an element too
  const focused = (who, day) => noteWindow('x', { more: ['Start', 'End'].map((label, k) => ({ p: `w0.${k + 1}`, role: 'AXDateTimeArea', desc: label, other: { AXValue: `2027-03-0${day + k}T09:00:00Z` }, frame: [0, 30 * k, 90, 20], ...(label === who ? { focused: true } : {}) })) });
  const [onStart, onEnd, moved] = await screens(focused('Start', 4), focused('End', 4), focused('End', 5));
  const { diff } = U.screenChanges(onStart, onEnd);
  assert.deepEqual([diff.del, diff.dates_gone, diff.same], [undefined, undefined, undefined], JSON.stringify(diff));
  assert.deepEqual(diff.state.dates.map((x) => [x.label, x.focused]), [['Start', undefined], ['End', true]]);
  assert.deepEqual(told(onEnd, moved).changed.map((x) => x[1].slice(0, 10)), ['2027-03-05', '2027-03-06']);
  assert.equal(U.screenChanges(onEnd, onEnd).diff.same, true);
});

test('--diff: what a password field holds is in neither the screen nor a hash', async () => {
  const field = (value) => noteWindow('', { node: { role: 'AXTextField', subrole: 'AXSecureTextField', desc: 'Password', value } });
  const [a, b] = await screens(field('one'), field('two'));
  assert.equal(a.state.unshown_text, b.state.unshown_text);
  assert.equal(b.state.elements[0].whole_text, undefined);
  assert.match(U.screenChanges(a, a).diff.unsure, /password field/);
});

test('--diff: menus one read left out are not a change, in either order; a real one is told by item', async () => {
  const w = world({ menus: structuredClone(MENUS) });
  w.E.state.trees[FINDER.pid] = noteWindow('x');
  const read = async (menus) => U.pack((await U.look({ ...w.opts, menus, menuAgeMs: 0 })).view);
  const bare = await read(false), full = await read(true);
  for (const [x, y] of [[bare, full], [full, bare], [bare, bare]]) {
    const { diff } = U.screenChanges(x, y);
    assert.deepEqual(diff, { rev: y.rev, since: x.rev, same: true, left_out: ['menus'] });
    assert.equal(D.replyText({ diff }), '  the screen is the same (menus not compared)');
  }
  w.E.req = ((req) => async (op, q) => { const x = await req(op, q); if (op === 'menus') x.menus = [x.menus[0], { ...x.menus[1], items: [{ p: 'm1.0', title: 'Close Window' }] }]; return x; })(w.E.req);
  const { diff } = U.screenChanges(full, await read(true));
  assert.deepEqual(diff.menus, { added: ['File > Close Window'], gone: ['File > New Finder Window'] });
  assert.equal(diff.actions_put, undefined);
  assert.match(D.replyText({ diff }), /menu: File > Close Window\n.*gone from the menus: File > New Finder Window/);
});

test('--diff on the pixel layer: only the text that appeared', async () => {
  const read = async (lines) => U.pack((await P.pixelLook({ driver: fakeDriver(), ocr: fakeOcr(lines), host: 'm' })).view);
  const saved = { text: 'Saved', conf: 0.9, box: [900, 800, 60, 20] };
  const { diff } = U.screenChanges(await read(LINES), await read([...LINES, saved]));
  assert.deepEqual(diff.put.map((e) => e.ref), ['text[Saved]']);
  assert.equal(diff.del, undefined);
});

// ---------- the pixel layer ----------

function fakeDriver() {
  const calls = [];
  return { calls, name: 'fake KVM', screenshot: async () => ({ image: Buffer.from('png'), width: 1920, height: 1080 }), click: async (x, y, o) => calls.push(['click', x, y, o]), type: async (t) => calls.push(['type', t]), key: async (k) => calls.push(['key', k]) };
}
const LINES = [
  { text: 'Cancel', conf: 0.9, box: [900, 600, 80, 20] },
  { text: 'Finder', conf: 0.95, box: [40, 2, 60, 18] },
  { text: 'OK', conf: 0.9, box: [1000, 600, 40, 20] },
  { text: 'OK', conf: 0.9, box: [1000, 700, 40, 20] },
  { text: 'noise', conf: 0.1, box: [5, 5, 5, 5] },
];
const memIO = () => { let st = null; return { load: () => st, save: (x) => { st = x; } }; };
const fakeOcr = (lines = LINES) => async () => ({ ok: true, width: 1920, height: 1080, lines });

test('pixels: OCR text becomes elements in reading order, same Reins shape, layer "pixels"', async () => {
  const els = P.pixelElements(LINES);
  assert.deepEqual(els.map((e) => e.ref), ['text[Finder]', 'text[Cancel]', 'text[OK]', 'text[OK]#2']);
  const v = (await P.pixelLook({ driver: fakeDriver(), ocr: fakeOcr(), host: 'testmac', gate: { idle: 300, locked: false, why: 'unlocked' } })).view;
  assert.equal(v.state.layer, 'pixels');
  assert.equal(v.state.screen.width, 1920);
  const click = v.actions.find((a) => a.name === 'click');
  assert.ok(click.input.properties.element.enum.includes('text[Cancel]'));
  assert.equal(click.input.properties.x.maximum, 1920);
  assert.ok(!v.actions.some((a) => a.name === 'open_app'), 'no Spotlight typing on the pixel layer');
  assert.deepEqual(v.actions.find((a) => a.name === 'press_key').input.required, ['key', 'expect_app']);
  assert.equal(v.context.person.active, false);
});

test('pixels: click goes to the centre of the text box through the driver; type, keys and Spotlight open', async () => {
  const d = fakeDriver();
  const gateFor = async () => ({ idle: 300, locked: false, why: 'unlocked', now: 10 });
  let r = await P.pixelDo('click', { element: 'text[OK]#2' }, { gateIO: memIO(), driver: d, ocr: fakeOcr(), host: 'm', gateFor, settleMs: 0 });
  assert.equal(r.code, 0, JSON.stringify(r.reply));
  assert.deepEqual(d.calls[0], ['click', 1020, 710, { button: 'left', count: 1 }]);
  r = await P.pixelDo('click', { x: 5, y: 6 }, { gateIO: memIO(), driver: d, ocr: fakeOcr(), host: 'm', gateFor, settleMs: 0 });
  assert.deepEqual(d.calls[1].slice(0, 3), ['click', 5, 6]);
  const focusFor = async () => FOCUS_TEXTEDIT;
  await P.pixelDo('press_key', { key: 'cmd+q', expect_app: 'TextEdit' }, { gateIO: memIO(), driver: d, ocr: fakeOcr(), host: 'm', gateFor, focusFor, settleMs: 0 });
  r = await P.pixelDo('open_app', { app: 'TextEdit', settle_ms: 0 }, { gateIO: memIO(), driver: d, ocr: fakeOcr(), host: 'm', gateFor, settleMs: 0 });
  assert.equal(r.reply.refused, 'action-unavailable', 'open_app typed into Spotlight blind; gone from the pixel layer');
  assert.deepEqual(d.calls.slice(2).map((c) => c[0] + ':' + c[1]), ['key:cmd+q']);
});

const FOCUS_TEXTEDIT = { front: { name: 'TextEdit', bundle: 'com.apple.TextEdit' }, focused_role: 'AXTextArea' };

test('pixels: keystrokes go only where a fresh read shows the intended app in front with a text field focused', async () => {
  // A path and two Returns meant for a file picker once landed in a chat window.
  const gateFor = async () => ({ idle: 300, locked: false, why: 'unlocked', now: 10 });
  const cases = [
    [{ text: 'x', expect_app: 'TextEdit' }, null, /could not be read/],
    [{ text: 'x', expect_app: 'TextEdit' }, { front: { name: 'Example Vault', bundle: 'com.github.githubapp' }, focused_role: 'AXTextArea' }, /Example Vault is in front, not TextEdit/],
    [{ text: 'x', expect_app: 'TextEdit' }, { front: FOCUS_TEXTEDIT.front, focused_role: 'AXButton' }, /AXButton, not a text field/],
    [{ text: 'x', expect_app: 'TextEdit' }, { front: FOCUS_TEXTEDIT.front }, /nothing, not a text field/],
  ];
  for (const [input, focus, why] of cases) {
    const d = fakeDriver();
    const r = await P.pixelDo('type_text', input, { gateIO: memIO(), driver: d, ocr: fakeOcr(), host: 'm', gateFor, focusFor: async () => focus, settleMs: 0 });
    assert.equal(r.reply.refused, 'focus-unverified', JSON.stringify(r.reply));
    assert.match(r.reply.message, why);
    assert.deepEqual(d.calls, [], 'nothing reached the keyboard');
  }
  const d = fakeDriver();
  let r = await P.pixelDo('press_key', { key: 'return' }, { gateIO: memIO(), driver: d, ocr: fakeOcr(), host: 'm', gateFor, focusFor: async () => FOCUS_TEXTEDIT, settleMs: 0 });
  assert.equal(r.reply.refused, 'input-invalid', 'a key names the app it is for');
  r = await P.pixelDo('press_key', { key: 'return', expect_app: 'com.apple.TextEdit' }, { gateIO: memIO(), driver: d, ocr: fakeOcr(), host: 'm', gateFor, settleMs: 0 });
  assert.equal(r.reply.refused, 'focus-unverified', 'no focus reader: fail closed');
  let reads = 0;
  r = await P.pixelDo('type_text', { text: 'hello', expect_app: 'com.apple.TextEdit' }, { gateIO: memIO(), driver: d, ocr: fakeOcr(), host: 'm', gateFor, focusFor: async () => { reads++; return FOCUS_TEXTEDIT; }, settleMs: 0 });
  assert.equal(r.code, 0, JSON.stringify(r.reply));
  assert.equal(reads, 1, 'focus read just before the keystrokes');
  assert.deepEqual(d.calls, [['type', 'hello']]);
  assert.equal(P.keyboardGuard('click', {}, null), null, 'clicks are not keystrokes');
  assert.match(P.keyboardGuard('type_secret', { keychain_item: 'x', expect_app: 'System Settings' }, { front: { name: 'System Settings' }, focused_role: 'AXTextField', focused_subrole: null }), /not a password field/, 'a secret goes only into a password field');
  const sheet = { front: { name: 'System Settings' }, focused_role: 'AXSheet', sheet_secure: [[786, 877, 228, 24]] };
  const pw = { keychain_item: 'x', expect_app: 'System Settings' };
  // A click on a sheet's field did not move the focus; a chat box still had it.
  assert.match(P.keyboardGuard('type_secret', pw, { ...sheet, system_focus: { app: 'Example Vault', role: 'AXTextArea', pid: 834 } }), /AXTextArea in Example Vault, not a password field/);
  assert.match(P.keyboardGuard('type_secret', pw, { ...sheet, system_focus: { app: 'System Settings', role: 'AXSheet', pid: 1 } }), /not a password field/, 'the sheet itself is not its field');
  assert.equal(P.keyboardGuard('type_secret', pw, { ...sheet, system_focus: { role: 'AXTextField', subrole: 'AXSecureTextField', pid: 1 } }), null);
});

test('pixels: refusals — person-active, unreadable gate without unattended, bad input, password screens', async () => {
  const d = fakeDriver();
  let r = await P.pixelDo('click', { element: 'text[OK]' }, { gateIO: memIO(), driver: d, ocr: fakeOcr(), host: 'm', gateFor: async () => ({ idle: 3, locked: false, why: 'unlocked', now: 10 }), settleMs: 0 });
  assert.equal(r.reply.refused, 'person-active');
  r = await P.pixelDo('click', { element: 'text[OK]' }, { gateIO: memIO(), driver: d, ocr: fakeOcr(), host: 'm', settleMs: 0 });
  assert.equal(r.reply.refused, 'person-active');
  assert.match(r.reply.message, /unattended/);
  r = await P.pixelDo('click', { element: 'text[OK]', unattended: true }, { gateIO: memIO(), driver: d, ocr: fakeOcr(), host: 'm', settleMs: 0 });
  assert.equal(r.code, 0, 'a Mac provably not in use (FileVault) may be driven when the caller says so');
  r = await P.pixelDo('click', { element: 'text[Nope]', unattended: true }, { gateIO: memIO(), driver: d, ocr: fakeOcr(), host: 'm', settleMs: 0 });
  assert.equal(r.reply.refused, 'input-invalid');
  r = await P.pixelDo('menu', {}, { gateIO: memIO(), driver: d, ocr: fakeOcr(), host: 'm', settleMs: 0 });
  assert.equal(r.reply.refused, 'action-unavailable');
  r = await P.pixelDo('type_text', { text: 'hunter2', unattended: true }, { gateIO: memIO(), driver: d, ocr: fakeOcr([{ text: 'Enter Password', conf: 0.9, box: [10, 10, 100, 20] }]), host: 'm', settleMs: 0 });
  assert.equal(r.reply.refused, 'input-invalid', 'never type text at a password prompt');
  assert.ok(!d.calls.some((c) => c[0] === 'type' && c[1] === 'hunter2'));
});

test('rules: the UI modules use no LAN address, mDNS name or SSH, and never pass a secret on a command line', () => {
  for (const f of ['ax.mjs', 'pixels.mjs', 'ax-engine.swift']) {
    const s = fs.readFileSync(path.join(f === 'ax-engine.swift' ? SWIFT : SRC, f), 'utf8');
    assert.ok(!/192\.168\.|10\.\d+\.\d+\.\d+/.test(s), `${f} has a LAN address`);
    assert.ok(!/['"`@][\w-]+\.local['"`\s:]/.test(s), `${f} has an mDNS name`);
    assert.ok(!/spawn\w*\(\s*['"]ssh/.test(s), `${f} runs ssh itself; a transport command is the owner's`);
    if (f !== 'ax-engine.swift') assert.ok(!/AXIsProcessTrustedWithOptions|request-trust/.test(s), `${f} could raise the Accessibility prompt`);
  }
  // The engine raises the Accessibility dialog only in request-trust, which only `grant --person-here` sends.
  const eng = fs.readFileSync(path.join(SWIFT, 'ax-engine.swift'), 'utf8');
  assert.equal((eng.match(/AXIsProcessTrustedWithOptions/g) || []).length, 1);
  assert.ok(eng.indexOf('AXIsProcessTrustedWithOptions') > eng.indexOf('case "request-trust"') && eng.indexOf('AXIsProcessTrustedWithOptions') < eng.indexOf('case "trust"'));
  const agent = fs.readFileSync(path.join(SRC, 'agent.mjs'), 'utf8');
  assert.match(agent, /if \(!personHere\) return \{ ok: false, state: 'needs-person'/);
  const ui = fs.readFileSync(path.join(SRC, 'ax.mjs'), 'utf8');
  assert.match(ui, /'find-generic-password', '-s', rule \? rule\.service : item/, 'secrets come from the Keychain by item name');
});

test('agent: grant needs a person; plists name the signed app, its socket and its stable identifier', async () => {
  const g = await AG.grant({ personHere: false });
  assert.equal(g.ok, false);
  assert.equal(g.state, 'needs-person');
  const ip = AG.infoPlist('abc123');
  assert.match(ip, /<string>bot\.ouro\.reins\.agent<\/string>/);
  assert.match(ip, /<key>LSUIElement<\/key><true\/>/);
  assert.match(ip, /<key>CFBundleVersion<\/key><string>abc123<\/string>/);
  const lp = AG.launchPlist('/x/ouro-reins-agent', '/s.sock');
  assert.match(lp, /<string>\/x\/ouro-reins-agent<\/string><string>--socket<\/string><string>\/s\.sock<\/string>/);
  assert.match(lp, /<key>KeepAlive<\/key><true\/>/);
});

test('agent socket: a missing agent is a reply (agent-down), never an unhandled error', async () => {
  const e = new U.SocketEngine(path.join(scratch(), 'none.sock'));
  const r = await e.req('trust', {}, 1000);
  assert.equal(r.ok, false);
  assert.equal(r.error, 'agent-down');
});

test('labels: an editable field is never named by its value, and AppKit identifiers (_NS:…) name nothing', () => {
  assert.equal(U.labelOf({ role: 'AXTextField', subrole: 'AXSearchField', ident: '_NS:122', value: 'alpha' }), null);
  assert.equal(U.labelOf({ role: 'AXTextField', placeholder: 'Name', value: 'Ann' }), 'Name');
  assert.equal(U.labelOf({ role: 'AXStaticText', value: 'Hello' }), 'Hello', 'plain text is still named by what it says');
  assert.equal(U.labelOf({ role: 'AXButton', ident: 'saveButton' }), 'saveButton');
});

test('settle: a content-only change (a value) ends at the first read; an identity change is confirmed once', async () => {
  let t = 0;
  const sleepFn = async (ms) => { t += ms; };
  let reads = 0;
  const changed = async () => { reads++; return { sig: 's1', view: { rev: 'r2' } }; };
  await U.settle(changed, { sig: 's1', view: { rev: 'r1' } }, { sleepFn, now: () => t });
  assert.equal(reads, 1);
  reads = 0;
  const moved = async () => { reads++; return { sig: 's2', view: { rev: `r${reads}` } }; };
  const r = await U.settle(moved, { sig: 's1', view: { rev: 'r0' } }, { sleepFn, now: () => t });
  assert.equal(reads, 2);
  assert.equal(r.view.rev, 'r2', 'the reply has the latest read');
});

test('wire: replies use Reins\' shape — error is an Ouro AX problem {code, exit, thing, problem, fix, message}; actions are {name, title, input, from}', async () => {
  const w = world();
  const r = await U.act('drag', {}, w.opts);
  const out = U.wireReply(r.reply, 'drag');
  assert.equal(out.ok, false);
  assert.deepEqual(Object.keys(out.error).slice(0, 6), ['code', 'exit', 'thing', 'problem', 'fix', 'message']);
  assert.equal(out.error.code, 'action-unavailable');
  assert.equal(out.error.exit, 2);
  assert.equal(out.error.thing, 'do drag');
  assert.match(out.error.fix, /^use one of: click/);
  assert.match(out.error.message, /^do drag: drag isn't available on Downloads\. Fix: use one of: click/);
  assert.ok(out.error.available.includes('click'));
  assert.ok(!('refused' in out) && !('message' in out));
  const bad = U.wireReply((await U.act('press_key', { key: 'nope+x' }, w.opts)).reply, 'press_key');
  assert.equal(bad.error.path, '$.key');
  assert.equal(U.wireReply({ ok: false, failed: 'action-failed', message: 'setting AXValue failed' }, 'set_value').error.exit, 1);
  const L = await U.look({ ...w.opts });
  for (const a of L.view.actions) assert.deepEqual(Object.keys(a), ['name', 'title', 'input', 'from']);
  assert.equal(L.view.actions.find((a) => a.name === 'click').from, 'Downloads');
  assert.equal(L.view.actions.find((a) => a.name === 'menu').from, 'Finder');
  assert.equal(L.view.actions.find((a) => a.name === 'open_app').from, 'mac');
});

test('settle: with a window-server probe, a changed identity is confirmed by the probe, not a second full read', async () => {
  let t = 0;
  const sleepFn = async (ms) => { t += ms; };
  let reads = 0, probes = 0;
  const moved = async () => { reads++; return { sig: 's2', view: { rev: `r${reads}` } }; };
  const still = async () => { probes++; return 'p'; };
  const r = await U.settle(moved, { sig: 's1', view: { rev: 'r0' } }, { sleepFn, now: () => t, probeFn: still });
  assert.equal(reads, 1, 'one full read');
  assert.equal(probes, 2);
  assert.equal(r.view.rev, 'r1');
  reads = 0;
  let p = 0;
  const moving = async () => `p${p++}`;
  await U.settle(moved, { sig: 's1', view: { rev: 'r0' } }, { sleepFn, now: () => t, probeFn: moving, maxMs: 1000 });
  assert.ok(reads >= 2, 'windows still moving: read again');
});

test('labels: an identifier loses the state an app appends to it; a display named apart from what it shows keeps its value', () => {
  assert.equal(U.labelOf({ role: 'AXScrollArea', ident: 'StandardInputView;value:0.1' }), 'StandardInputView');
  const { elements } = U.prune([{ role: 'AXWindow', p: 'w0', frame: [0, 0, 300, 400], children: [
    { role: 'AXStaticText', desc: 'Edit field', value: '42', p: 'w0.0', frame: [10, 10, 100, 30] },
    { role: 'AXStaticText', value: 'Hello', p: 'w0.1', frame: [10, 50, 100, 30] },
  ] }], { pid: 1 });
  assert.deepEqual(elements.map((e) => [e.ref, e.value]), [['statictext[Edit field]', '42'], ['statictext[Hello]', undefined]]);
});

test('batch until: @<element>.<field> names an element as `element` does, so it holds when indexes move', () => {
  const L = { view: { focus: 'Calculator', state: {} }, elements: [{ i: 0, ref: 'button[7]', full: 'button[7]', role: 'button', label: '7' }, { i: 1, ref: 'statictext[Edit field]', full: 'statictext[Edit field]', role: 'statictext', label: 'Edit field', value: '42' }] };
  const R = { holds: (u, v) => Object.entries(u).every(([k, w]) => v[k] === w) };
  assert.equal(U.uiHolds({ '@statictext[Edit field].value': '42' }, L, R.holds), true);
  assert.equal(U.uiHolds({ '@Edit field.value': '42', focus: 'Calculator' }, L, R.holds), true, 'by label, mixed with a dotted path');
  assert.equal(U.uiHolds({ '@statictext[Edit field].value': '41' }, L, R.holds), false);
  assert.equal(U.uiHolds({ '@button[7]': true, '@button[8]': false }, L, R.holds), true, 'presence');
  assert.equal(U.uiHolds({ '@button[7].enabled': true }, L, R.holds), true);
});

test('batch until: visible Calculator text and unmet fields explain what was observed', async () => {
  const tree = [{ p: 'w0', role: 'AXWindow', title: 'Calculator', frame: [0, 0, 300, 400], children: [
    { p: 'w0.0', role: 'AXScrollArea', desc: 'Edit field', frame: [0, 0, 200, 80], children: [
      { p: 'w0.0.0', role: 'AXStaticText', value: '\u200e42', frame: [0, 0, 100, 30] },
    ] },
  ] }];
  const w = world({ trees: { [FINDER.pid]: tree } });
  const L = await U.look(w.opts);
  assert.equal(U.uiHolds({ $contains: '42' }, L, R.holds), true);
  assert.equal(U.uiHolds({ '@statictext[42].label': '42' }, L, R.holds), true);
  assert.equal(U.uiHolds({ $contains: '43' }, L, R.holds), false);
  const r = await U.batch([{ until: { '@Edit field.value': '42' }, timeout_ms: 0 }], w.opts);
  assert.equal(r.reply.failed, 'until-not-met');
  assert.match(r.reply.message, /Edit field.*no value/i);
  const error = U.wireReply(r.reply, 'batch').error;
  assert.match(error.problem, /no value/i);
  assert.match(error.fix, /hackamore ls/);
  assert.match(U.wireReply(r.reply, 'batch').steps[0].error.problem, /no value/i);
});

test('README Calculator batch runs against both reported display shapes', async () => {
  const readme = fs.readFileSync(path.join(SRC, '..', 'README.md'), 'utf8');
  const example = readme.match(/hackamore batch '(\[[\s\S]*?\])' --app Calculator/);
  assert.ok(example, 'the documented batch names Calculator');
  const steps = JSON.parse(example[1]);
  const calc = { pid: 505, name: 'Calculator', bundle: 'com.apple.calculator', active: true };
  for (const display of [
    { role: 'AXStaticText', desc: 'Edit field', value: '42', p: 'w0.0', frame: [0, 0, 100, 30] },
    { role: 'AXScrollArea', desc: 'Edit field', p: 'w0.0', frame: [0, 0, 200, 80], children: [{ role: 'AXStaticText', value: '\u200e42', p: 'w0.0.0', frame: [0, 0, 100, 30] }] },
  ]) {
    const buttons = ['7', 'Multiply', '6', 'Equals'].map((title, i) => ({ p: `w0.${i + 1}`, role: 'AXButton', title, actions: ['AXPress'], frame: [0, 100 + i * 30, 50, 20] }));
    const w = world({ apps: [calc], front: calc, trees: { [calc.pid]: [{ role: 'AXWindow', p: 'w0', title: 'Calculator', frame: [0, 0, 300, 400], children: [display, ...buttons] }] } });
    const result = await U.batch(steps, { ...w.opts, app: 'Calculator' });
    assert.equal(result.code, 0, JSON.stringify(result.reply));
    assert.equal(w.E.calls.filter(([op]) => op === 'perform').length, 4);
  }
});

test('do: an element that moved between the read and the act (no-element) is read again and acted on once more', async () => {
  const w = world();
  await U.look({ ...w.opts });
  let sets = 0;
  const orig = w.E.req.bind(w.E);
  w.E.req = async (op, a = {}) => {
    if (op === 'set') { sets++; if (sets === 1) return { ok: false, error: 'no-element' }; }
    return orig(op, a);
  };
  const r = await U.act('set_value', { element: 'searchfield[Search]', value: 'bravo' }, { ...w.opts, settleMode: 'none' });
  assert.equal(r.code, 0);
  assert.equal(sets, 2);
});

test('pixels: the menu bar names the front app; with a protected app in front nothing is offered, and keys and clicks are app-protected', async () => {
  const lines = [{ text: 'Example Vault File Edit', conf: 0.9, box: [52, 6, 189, 19] }, { text: 'View', conf: 0.9, box: [249, 7, 40, 14] }, { text: 'Dismiss', conf: 0.9, box: [1596, 952, 59, 14] }];
  const gateFor = async () => ({ idle: 300, locked: false, why: 'unlocked', now: 10 });
  const d = fakeDriver();
  const v = (await P.pixelLook({ driver: d, ocr: fakeOcr(lines), host: 'm', gate: { idle: 300, locked: false, why: 'unlocked' } })).view;
  assert.equal(v.state.front.menu_bar, 'Example Vault File Edit');
  assert.equal(v.state.protected.app, 'Example Vault');
  assert.deepEqual(v.actions.map((a) => a.name), []);
  for (const [a, i] of [['press_key', { key: 'cmd+q', expect_app: 'Example Vault' }], ['click', { element: 'text[Dismiss]' }], ['type_text', { text: 'x', expect_app: 'Example Vault' }]]) {
    const r = await P.pixelDo(a, i, { gateIO: memIO(), driver: d, ocr: fakeOcr(lines), host: 'm', gateFor, settleMs: 0 });
    assert.equal(r.reply.refused, 'app-protected', a);
  }
  assert.deepEqual(d.calls, [], 'nothing reached the protected app');
  const finder = (await P.pixelLook({ driver: fakeDriver(), ocr: fakeOcr(), host: 'm', gate: { idle: 300, locked: false, why: 'unlocked' } })).view;
  assert.equal(finder.state.front.menu_bar, 'Finder');
  assert.equal(finder.state.protected, undefined);
});

test('pixels: hover moves the pointer without clicking (a notification shows its close button), where the driver can', async () => {
  const gateFor = async () => ({ idle: 300, locked: false, why: 'unlocked', now: 10 });
  const d = fakeDriver();
  d.move = async (x, y) => d.calls.push(['move', x, y]);
  const r = await P.pixelDo('hover', { element: 'text[Cancel]' }, { gateIO: memIO(), driver: d, ocr: fakeOcr(), host: 'm', gateFor, settleMs: 0 });
  assert.equal(r.code, 0, JSON.stringify(r.reply));
  assert.deepEqual(d.calls, [['move', 940, 610]]);
  const n = fakeDriver();
  const r2 = await P.pixelDo('hover', { x: 1, y: 2 }, { gateIO: memIO(), driver: n, ocr: fakeOcr(), host: 'm', gateFor, settleMs: 0 });
  assert.equal(r2.reply.failed, 'action-failed');
});

const FOCUS_FINDER = async () => ({ front: { name: 'Finder', bundle: 'com.apple.finder' }, focused_role: 'AXTextField' });
const FOCUS_SHEET = async () => ({ front: { name: 'SecurityAgent', bundle: 'com.apple.SecurityAgent' }, focused_role: 'AXTextField', focused_subrole: 'AXSecureTextField', system_focus: { app: 'SecurityAgent', bundle: 'com.apple.SecurityAgent', role: 'AXTextField', subrole: 'AXSecureTextField', pid: 9 } });

test('pixels: batch chains steps on the pixel layer, one screenshot per step, and checks until by element against fresh screenshots', async () => {
  const gateFor = async () => ({ idle: 300, locked: false, why: 'unlocked', now: 10 });
  const d = fakeDriver();
  let shots = 0;
  const ocr = async () => { shots++; const done = d.calls.some((c) => c[0] === 'key' && c[1] === 'return'); return { ok: true, width: 1920, height: 1080, lines: done ? [{ text: 'Finder', conf: 0.9, box: [40, 2, 60, 18] }, { text: 'Saved', conf: 0.9, box: [500, 500, 60, 20] }] : LINES }; };
  const steps = [{ action: 'click', input: { element: 'text[OK]#2' } }, { action: 'press_key', input: { key: 'return', expect_app: 'Finder' }, until: { '@text[Saved]': true } }];
  const r = await P.pixelBatch(steps, { driver: d, ocr, host: 'm', gateFor, focusFor: FOCUS_FINDER, gateIO: memIO(), settleMs: 0 });
  assert.equal(r.code, 0, JSON.stringify(r.reply));
  assert.deepEqual(r.reply.steps.map((x) => [x.n, x.ok]), [[0, true], [1, true]]);
  assert.equal(shots, 3, 'a read before each step and one after the last');
  const bad = await P.pixelBatch([{ action: 'press_key', input: { key: 'tab', expect_app: 'Finder' }, until: { '@text[Nope]': true }, timeout_ms: 0 }], { driver: fakeDriver(), ocr: fakeOcr(), host: 'm', gateFor, focusFor: FOCUS_FINDER, gateIO: memIO(), settleMs: 0 });
  assert.equal(bad.reply.failed, 'until-not-met');
});

test('pixels: a screenshot failing mid-batch reports the steps that ran', async () => {
  const gateFor = async () => ({ idle: 300, locked: false, why: 'unlocked', now: 10 });
  let n = 0;
  const ocr = async () => { if (++n === 2) throw new Error('kvm: could not decode a frame'); return { ok: true, width: 1920, height: 1080, lines: LINES }; };
  const r = await P.pixelBatch([{ action: 'press_key', input: { key: 'tab', expect_app: 'Finder' } }, { action: 'press_key', input: { key: 'tab', expect_app: 'Finder' } }, { action: 'press_key', input: { key: 'tab', expect_app: 'Finder' } }], { driver: fakeDriver(), ocr, host: 'm', gateFor, focusFor: FOCUS_FINDER, gateIO: memIO(), settleMs: 0 });
  assert.equal(r.code, 1);
  assert.deepEqual(r.reply.steps.map((s) => [s.n, s.ok]), [[0, true], [1, false]]);
  assert.match(r.reply.message, /could not decode/);
});

test('pixels: type_secret reads the allowed Keychain item on the controller and types it through the KVM\'s secret path, only where a password is asked', async () => {
  const gateFor = async () => ({ idle: 300, locked: false, why: 'unlocked', now: 10 });
  const sheet = [{ text: 'Privacy & Security is trying to modify your system settings.', conf: 0.9, box: [800, 400, 400, 20] }, { text: 'Password', conf: 0.9, box: [800, 480, 80, 20] }];
  const d = fakeDriver();
  d.typeSecret = async (v) => d.calls.push(['typeSecret', v.length]);
  const secret = async (item) => (item === 'mini-pw' ? 's3cret-value' : null);
  let r = await P.pixelDo('type_secret', { keychain_item: 'mini-pw', expect_app: 'SecurityAgent' }, { gateIO: memIO(), driver: d, ocr: fakeOcr(sheet), host: 'm', gateFor, focusFor: FOCUS_FINDER, settleMs: 0, secrets: ['mini-pw'], secret, focusFor: FOCUS_SHEET });
  assert.equal(r.code, 0, JSON.stringify(r.reply));
  assert.deepEqual(d.calls, [['typeSecret', 12]], 'typed through the secret path, never type()');
  const byAccount = [];
  r = await P.pixelDo('type_secret', { keychain_item: 'mini-pw', keychain_account: 'adele', expect_app: 'SecurityAgent' }, { gateIO: memIO(), driver: d, ocr: fakeOcr(sheet), host: 'm', gateFor, settleMs: 0, secrets: ['mini-pw'], secret: async (item, o) => { byAccount.push(o.account); return 's3cret-value'; }, focusFor: FOCUS_SHEET });
  assert.equal(r.code, 0, JSON.stringify(r.reply));
  assert.deepEqual(byAccount, ['adele'], 'keychain_account reaches the controller\'s Keychain lookup');
  d.calls.length = 1;
  r = await P.pixelDo('type_secret', { keychain_item: 'other', expect_app: 'SecurityAgent' }, { gateIO: memIO(), driver: d, ocr: fakeOcr(sheet), host: 'm', gateFor, focusFor: FOCUS_FINDER, settleMs: 0, secrets: ['mini-pw'], secret, focusFor: FOCUS_SHEET });
  assert.equal(r.reply.refused, 'input-invalid', 'only the items the config allows are offered');
  r = await P.pixelDo('type_secret', { keychain_item: 'mini-pw', expect_app: 'SecurityAgent' }, { gateIO: memIO(), driver: d, ocr: fakeOcr(), host: 'm', gateFor, focusFor: FOCUS_FINDER, settleMs: 0, secrets: ['mini-pw'], secret, focusFor: FOCUS_SHEET });
  assert.equal(r.code, 1, 'no password field on the screen: nothing typed');
  assert.equal(d.calls.length, 1);
});

test('pixels: one gate read a step (the post mark needs none), and a batch reads the next step\'s gate while this one settles', async () => {
  let reads = 0;
  const gateFor = async () => { reads++; return { idle: 300, locked: false, why: 'unlocked', now: 10 }; };
  const io = memIO();
  const r = await P.pixelDo('press_key', { key: 'tab', expect_app: 'Finder' }, { gateIO: io, driver: fakeDriver(), ocr: fakeOcr(), host: 'm', gateFor, focusFor: FOCUS_FINDER, settleMs: 0 });
  assert.equal(r.code, 0);
  assert.equal(reads, 1, 'a single bus read for one do');
  assert.ok(io.load().mark >= 10, 'our input is still marked');
  reads = 0;
  const steps = [1, 2, 3, 4].map(() => ({ action: 'press_key', input: { key: 'tab', expect_app: 'Finder' } }));
  const b = await P.pixelBatch(steps, { driver: fakeDriver(), ocr: fakeOcr(), host: 'm', gateFor, focusFor: FOCUS_FINDER, gateIO: memIO(), settleMs: 0 });
  assert.equal(b.code, 0);
  assert.equal(reads, 4, 'one read per step, each started as the step before acted');
});

test('the two drivers of one screen share their marks: neither takes the other\'s clicks for a person', async () => {
  const G = await import(path.join(SRC, 'gate.mjs'));
  assert.equal(G.oursOf(null), null);
  assert.equal(G.oursOf({ stop: true, at: 5 }), null);
  assert.equal(G.oursOf({ mark: 100, pre: 0 }), 100);
  assert.equal(G.oursOf({ mark: 100, pre: 98 }), 98 + G.SLACK);
  assert.deepEqual(G.mergeOurs(null, 500, 1000), { mark: 500, pre: 0 });
  assert.deepEqual(G.mergeOurs({ mark: 600, pre: 0 }, 500, 1000), { mark: 600, pre: 0 }, 'only ever later');
  assert.deepEqual(G.mergeOurs({ mark: 400, pre: 7 }, 2000, 1000), { mark: 1000, pre: 7 }, 'never past now');
  assert.deepEqual(G.mergeOurs({ stop: true, at: 1 }, 900, 1000), { stop: true, at: 1 }, 'a latched stop stays');
  // The pixel layer clicked 20 s ago (marked on the controller); the Mac's own state knows nothing of it.
  const io = () => { let s = null; return { load: () => s, save: (x) => { s = x; } }; };
  const m = { idle: 20, locked: false, now: 1000, why: 'unlocked' };
  let ran = 0;
  const alone = await U.gated(async () => { ran++; return { ok: true }; }, { idleMin: 90, read: async () => m, io: io() });
  assert.equal(alone.refused, 'person-active', 'without the hint, 20 s of idle is a person');
  const shared = await U.gated(async () => { ran++; return { ok: true }; }, { idleMin: 90, read: async () => m, io: io(), ours: 980 });
  assert.equal(shared.refused, undefined);
  assert.equal(ran, 1);
  // Someone touched it after our last mark (idle 5 s, ours 20 s ago): still a person, hint or not.
  const person = await U.gated(async () => { ran++; return { ok: true }; }, { idleMin: 90, read: async () => ({ ...m, idle: 5 }), io: io(), ours: 980 });
  assert.equal(person.refused, 'person-active');
  assert.equal(ran, 1);
});

test('pixels type_text: OCR checks the text afterwards (seen); verify: true makes a miss a failure', async () => {
  const gateFor = async () => ({ idle: 300, locked: false, why: 'unlocked', now: 10 });
  // The screen shows what the driver typed, optionally corrupted the way a dropped Shift corrupts it.
  const typing = (corrupt = (t) => t) => {
    const d = fakeDriver();
    const ocr = async () => ({ ok: true, width: 1920, height: 1080, lines: [...LINES, ...d.calls.filter((c) => c[0] === 'type').map((c) => ({ text: `Name: ${corrupt(c[1])}`, conf: 0.9, box: [200, 300, 400, 20] }))] });
    return { d, ocr };
  };
  let w = typing();
  let r = await P.pixelDo('type_text', { text: 'Ann (Example)', expect_app: 'Finder' }, { gateIO: memIO(), driver: w.d, ocr: w.ocr, host: 'm', gateFor, focusFor: FOCUS_FINDER, settleMs: 0, look: false });
  assert.equal(r.code, 0);
  assert.equal(r.reply.seen, true, 'checked even when the step would skip its look');
  w = typing((t) => t.replace(')', '0'));
  r = await P.pixelDo('type_text', { text: 'Ann (Example)', expect_app: 'Finder' }, { gateIO: memIO(), driver: w.d, ocr: w.ocr, host: 'm', gateFor, focusFor: FOCUS_FINDER, settleMs: 0 });
  assert.equal(r.code, 0, 'without verify a miss is reported, not failed (OCR can misread)');
  assert.equal(r.reply.seen, false);
  r = await P.pixelDo('type_text', { text: 'Ann (Example)', verify: true, expect_app: 'Finder' }, { gateIO: memIO(), driver: w.d, ocr: w.ocr, host: 'm', gateFor, focusFor: FOCUS_FINDER, settleMs: 0 });
  assert.equal(r.code, 1);
  assert.equal(r.reply.failed, 'action-failed');
  assert.match(r.reply.message, /doesn't see/);
  assert.equal(P.textSeen('a  b', [{ label: 'x a b y' }]), true);
  assert.equal(P.textSeen('Hello World', [{ label: 'Hello' }, { label: 'World' }]), true, 'across OCR line boxes');
  assert.equal(P.textSeen('A', [{ label: 'a' }]), false, 'case counts');
});

test('until $contains: the screen shows this text, on either layer', () => {
  const L = { view: { state: {} }, elements: [{ label: 'Name', value: 'Ann (Example)' }, { label: 'Save' }] };
  const holds = () => true;
  assert.equal(U.uiHolds({ $contains: 'Ann (Example)' }, L, holds), true);
  assert.equal(U.uiHolds({ $contains: 'Ann (Exampl0' }, L, holds), false);
  assert.equal(U.uiHolds({ $contains: 'Save' }, L, holds), true);
});

test('pixels textSeen: a field that scrolled its start away is "tail", never a pass for a wrong ending', () => {
  const T = 'THE QUICK BROWN FOX: {jumps} [over] the_lazy ~dog~';
  assert.equal(P.textSeen(T, [{ label: 'X: {jumps} [over] the_lazy ~dog~' }]), 'tail');
  assert.equal(P.textSeen(T, [{ label: 'X: {jumps} [over] the_lazy ~dog`' }]), false, 'a changed last character fails');
  assert.equal(P.textSeen('short (x)', [{ label: '(x)' }]), false, 'a short text must be seen whole');
});

test('pixels textSeen: a wrong character inside the visible tail fails', () => {
  const T = 'THE QUICK BROWN FOX: {jumps} [over] the_lazy ~dog~';
  assert.equal(P.textSeen(T, [{ label: 'X: {jumps} [over] the_lazy ~dog~' }]), 'tail');
  assert.equal(P.textSeen(T, [{ label: 'X: {jumps] [over] the_lazy ~dog~' }]), false);
});

test('pixels textSeen: compared as OCR reads (no spaces; | 1 l I and 0 O alike), every dropped Shift still caught', () => {
  const T = 'THE QUICK BROWN FOX: {jumps} [over] the_lazy ~dog~ @ #9 $8 ^7 *6 +5 |4';
  assert.equal(P.textSeen(T, [{ label: '#9 $8 ^7*6 +514' }]), 'tail', 'what OCR read live in a narrow field');
  for (const [from, to] of [['{', '['], [')', '0'], ['@', '2'], ['|', '\\'], ['~', '`'], ['+', '='], ['T', 't']]) {
    const s = 'Typed {x} (0) @a |b ~c +d';
    assert.equal(P.textSeen(s, [{ label: s.replace(from, to) }]), false, `${from} -> ${to}`);
  }
});

test('alerts: a prompt that isn\'t for our own tools is answered only as the config recorded it, one button, never a password', () => {
  const text = 'alert · Allow “Example Browser” to find devices on local networks? · This will allow you to select … · Don’t Allow · Allow';
  const decisions = [{ prompt: 'Allow "Example Browser" to find devices on local networks?', button: 'Allow', by: 'the owner' }];
  const base = { alertText: text, owner: 'UserNotificationCenter' };
  assert.equal(U.alertClickAllowed({ ...base, button: 'Allow' }).ok, false, 'no decision: refused');
  const yes = U.alertClickAllowed({ ...base, button: 'Allow', decisions });
  assert.equal(yes.ok, true);
  assert.match(yes.who, /recorded decision/);
  const other = U.alertClickAllowed({ ...base, button: 'Don’t Allow', decisions });
  assert.equal(other.ok, false, 'only the button decided');
  assert.match(other.why, /recorded decision is "Allow"/);
  assert.equal(U.alertClickAllowed({ ...base, alertText: 'Allow “Example Browser” to access your contacts?', button: 'Allow', decisions }).ok, false, 'another prompt from the same app: not covered');
  assert.equal(U.alertClickAllowed({ ...base, button: 'Allow', hasSecureField: true, decisions }).ok, false, 'never with a password field');
  const real = U.promptDecisionsFor();
  assert.ok(real.some((d) => d.button === 'Allow' && /Example Sync/.test(d.prompt) && d.by), 'the owner\'s config carries each decision with who made it');
});

test('do: the background class runs while a person is active: an AXPress in an app that isn\'t in front, no pointer, no marks', async () => {
  const w = world({ idle: 4, front: SETTINGS, trees: { [SETTINGS.pid]: [] } });
  const r = await U.act('click', { element: 'button[Share]' }, { ...w.opts, app: 'Finder' });
  assert.equal(r.code, 0, JSON.stringify(r.reply));
  assert.equal(r.reply.how, 'AXPress');
  assert.equal(r.reply.background, true);
  assert.ok(!w.E.calls.some(([op]) => ['click', 'key', 'type', 'raise', 'focus'].includes(op)), 'no pointer, keys or focus');
  assert.equal(w.saved.length, 0, 'no gate marks: it made no input event');
  const p = await U.act('set_value', { element: 'Search', value: 'q' }, { ...w.opts, app: 'Finder' });
  assert.equal(p.code, 0, JSON.stringify(p.reply));
  assert.equal(p.reply.background, true);
});

test('do: the background class doesn\'t cover the front app, typing, keys or a press that would fall back to the pointer', async () => {
  let w = world({ idle: 4 });
  assert.equal((await U.act('click', { element: 'button[Share]' }, w.opts)).reply.refused, 'person-active', 'front app');
  w = world({ idle: 4, front: SETTINGS, trees: { [SETTINGS.pid]: [] } });
  assert.equal((await U.act('press_key', { key: 'cmd+w' }, { ...w.opts, app: 'Finder' })).reply.refused, 'person-active');
  assert.equal((await U.act('type_text', { element: 'Search', text: 'x' }, { ...w.opts, app: 'Finder' })).reply.refused, 'person-active');
  w = world({ idle: 4, front: SETTINGS, trees: { [SETTINGS.pid]: [] }, fail: { perform: { ok: false, error: 'ax--25200' } } });
  const r = await U.act('click', { element: 'button[Share]' }, { ...w.opts, app: 'Finder' });
  assert.equal(r.code, 1, 'a failed press fails; it does not move the pointer');
  assert.ok(!w.E.calls.some(([op]) => op === 'click'));
});

test('do: never the pointer for an app that isn\'t in front, even with nobody at the Mac: double-click, right-click, a failed press, scroll', async () => {
  const opts = (w) => ({ ...w.opts, app: 'Finder' });
  const none = (w) => assert.ok(!w.E.calls.some(([op]) => ['click', 'scroll'].includes(op)), 'the pointer never moved');
  for (const idle of [300, 4]) {
    let w = world({ idle, front: SETTINGS, trees: { [SETTINGS.pid]: [] } });
    let r = await U.act('click', { element: 'button[Share]', count: 2 }, opts(w));
    assert.notEqual(r.code, 0, `double-click without AXOpen (idle ${idle})`); none(w);
    w = world({ idle, front: SETTINGS, trees: { [SETTINGS.pid]: [] } });
    r = await U.act('click', { element: 'button[Share]', button: 'right' }, opts(w));
    assert.notEqual(r.code, 0, `right-click (idle ${idle})`); none(w);
    w = world({ idle, front: SETTINGS, trees: { [SETTINGS.pid]: [] }, fail: { perform: { ok: false, error: 'ax--25204' } } });
    r = await U.act('click', { element: 'button[Share]' }, opts(w));
    assert.equal(r.code, 1, `a failed press fails (idle ${idle})`); none(w);
  }
  const w = world({ idle: 300, front: SETTINGS, trees: { [SETTINGS.pid]: [] } });
  const r = await U.act('click', { element: 'button[Share]', count: 2 }, opts(w));
  assert.match(r.reply.message, /isn't in front/);
  // In front with nobody there, the pointer is still the fallback for a double-click.
  const f = world({ idle: 300 });
  assert.equal((await U.act('click', { element: 'button[Share]', count: 2 }, f.opts)).code, 0);
  assert.ok(f.E.calls.some(([op, a]) => op === 'click' && a.count === 2));
});
