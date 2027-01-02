// The Swift engine, compiled and run for real: it must build and answer `trust` and `apps` without any permission.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const skip = process.platform !== 'darwin' ? 'macOS only' : false;

test('the engine compiles and answers trust and apps', { skip, timeout: 300000 }, async () => {
  const { engineBin, Engine } = await import(path.join(ROOT, 'src/ax.mjs'));
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'hackamore-engine-'));
  const bin = await engineBin({ cache });
  const e = new Engine(bin);
  try {
    const t = await e.req('trust', {}, 10000);
    assert.equal(t.ok, true);
    assert.equal(typeof t.ax, 'boolean', 'it reports the grant without ever asking for it');
    const a = await e.req('apps', {}, 10000);
    assert.equal(a.ok, true);
    assert.ok(Array.isArray(a.apps));
  } finally { e.stop(); }
});

test('keyboard text events never inherit a preceding combination', { skip, timeout: 300000 }, () => {
  const source = fs.readFileSync(path.join(ROOT, 'swift', 'ax-engine.swift'), 'utf8');
  const start = source.indexOf('let keyCodes:');
  const end = source.indexOf('\nfunc click(', start);
  assert.ok(start >= 0 && end > start);
  const keyboard = source.slice(start, end).replace(/func post\(_ e: CGEvent\?, pid: pid_t\?\) \{[\s\S]*?\n\}/, `
func post(_ e: CGEvent?, pid: pid_t?) {
  guard let e = e else { fatalError("missing keyboard event") }
  events.append((e, pid))
}`).replaceAll('CGEventSource(stateID:', 'captureSource(stateID:');
  assert.ok(keyboard.includes('events.append'), 'intercept the real keyboard functions, not a copy');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hackamore-keyboard-'));
  try {
    const file = path.join(dir, 'keyboard.swift');
    const bin = path.join(dir, 'keyboard');
    fs.writeFileSync(file, `
import ApplicationServices
import Foundation
var events: [(CGEvent, pid_t?)] = []
var sources: [CGEventSourceStateID] = []
func captureSource(stateID: CGEventSourceStateID) -> CGEventSource? {
  sources.append(stateID)
  return CGEventSource(stateID: stateID)
}
${keyboard}
let modifiers: CGEventFlags = [.maskCommand, .maskShift, .maskAlternate, .maskControl, .maskSecondaryFn]
let targets: [pid_t?] = [nil, 123]
for pid in targets {
  for combo in ["cmd+down", "shift+right", "option+right", "ctrl+e", "cmd+shift+right", "fn+left"] {
    events.removeAll()
    sources.removeAll()
    assert(pressKey(combo, pid: pid))
    let flags = parseCombo(combo)!.1
    assert(events.count == 2)
    assert(events[0].0.type == .keyDown && events[1].0.type == .keyUp)
    assert(events.allSatisfy { $0.0.flags.intersection(modifiers) == flags })
    typeText("more abcdefghijklmnopqrstuvwxyz", pid: pid)
    assert(sources == [.privateState, .privateState], "keyboard input shares HID modifier state")
    assert(events.count == 6)
    for (event, target) in events.dropFirst(2) {
      assert(target == pid)
      assert(event.flags.intersection(modifiers).isEmpty, "text inherited modifiers after \\(combo)")
    }
  }
}
`);
    const compile = spawnSync('/usr/bin/swiftc', [file, '-o', bin], { encoding: 'utf8', timeout: 240000 });
    assert.equal(compile.status, 0, compile.stderr);
    const run = spawnSync(bin, [], { encoding: 'utf8', timeout: 10000 });
    assert.equal(run.status, 0, run.stderr);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('TextEdit reads back text typed immediately after modifier combinations', {
  skip: skip || (process.env.HACKAMORE_TEST_TEXTEDIT !== '1' && 'requires an isolated macOS desktop with Accessibility'),
  timeout: 300000,
}, async (t) => {
  const { engineBin, Engine, act, look } = await import(path.join(ROOT, 'src/ax.mjs'));
  const e = new Engine(await engineBin());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hackamore-textedit-'));
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const opts = { eng: e, app: 'TextEdit' };
  const read = async () => (await look(opts)).elements.find((el) => el.role === 'textarea')?.value;
  const waitForText = async (expected) => {
    let got;
    for (const until = Date.now() + 5000; Date.now() < until;) {
      got = await read();
      if (got === expected) return;
      await sleep(100);
    }
    assert.equal(got, expected, 'read the actual document, not the typing acknowledgement');
  };
  const key = async (combo) => {
    const r = await act('press_key', { key: combo }, opts);
    assert.equal(r.code, 0, JSON.stringify(r.reply));
  };
  try {
    assert.equal((await e.req('trust')).ax, true, 'Accessibility must be granted; no skipped proof');
    for (const [combo, expected] of [
      ['cmd+down', 'milkmore'],
      ['shift+right', 'moreilk'],
      ['option+right', 'milkmore'],
      ['ctrl+e', 'milkmore'],
      ['cmd+a', 'more'],
      ['cmd+shift+right', 'more'],
    ]) {
      await t.test(combo, async (t) => {
        const file = path.join(dir, `${combo.replaceAll('+', '-')}.txt`);
        fs.writeFileSync(file, 'milk');
        const opened = spawnSync('/usr/bin/open', ['-a', 'TextEdit', file], { encoding: 'utf8' });
        assert.equal(opened.status, 0, opened.stderr);
        t.after(async () => {
          await key('cmd+w');
          const discard = (await look(opts)).elements.find((el) => el.role === 'button' && el.label === "Don't Save");
          if (discard) {
            const r = await act('click', { element: discard.ref }, opts);
            assert.equal(r.code, 0, JSON.stringify(r.reply));
          }
          const windows = (await e.req('tree', { pid: (await e.req('apps')).apps.find((a) => a.bundle === 'com.apple.TextEdit').pid })).windows;
          assert.ok(!windows.some((w) => w.title?.includes(path.basename(file))), 'close only the test document');
        });
        await waitForText('milk');
        await key('cmd+left');
        await key(combo);
        const r = await act('type_text', { text: 'more' }, opts);
        assert.equal(r.code, 0, JSON.stringify(r.reply));
        await waitForText(expected);
        console.log(JSON.stringify({ combo, expected, actual: await read(), ok: r.reply.ok }));
      });
    }
  } finally {
    e.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the agent builds ad-hoc into a bundle whose manifest matches its archive', { skip, timeout: 300000 }, async () => {
  const { build, TGZ_NAME, MANIFEST_NAME, LABEL } = await import(path.join(ROOT, 'src/agent.mjs'));
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'hackamore-agent-'));
  const r = build({ out, developerId: false });
  assert.equal(r.signed, 'ad-hoc');
  const m = JSON.parse(fs.readFileSync(path.join(out, MANIFEST_NAME), 'utf8'));
  const { createHash } = await import('node:crypto');
  assert.equal(createHash('sha256').update(fs.readFileSync(path.join(out, TGZ_NAME))).digest('hex'), m.sha256);
  const x = fs.mkdtempSync(path.join(os.tmpdir(), 'hackamore-unpack-'));
  assert.equal(spawnSync('/usr/bin/tar', ['-xzf', path.join(out, TGZ_NAME), '-C', x]).status, 0);
  const v = spawnSync('/usr/bin/codesign', ['-dv', path.join(x, 'Ouro Reins Agent.app')], { encoding: 'utf8' });
  assert.match(v.stderr, new RegExp(`Identifier=${LABEL.replace(/\./g, '\\.')}`));
  const target = spawnSync('/usr/bin/otool', ['-l', path.join(x, 'Ouro Reins Agent.app/Contents/MacOS/ouro-reins-agent')], { encoding: 'utf8' });
  assert.equal(target.status, 0, target.stderr);
  assert.match(target.stdout, /minos 14\.0(?:\s|$)/, 'the executable, not just its plist, supports macOS 14');
});
