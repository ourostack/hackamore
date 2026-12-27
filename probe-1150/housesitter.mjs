// Tries hackamore#1146 the way a Mac gets it: Housesitter's own launchd job. Never merged. node housesitter.mjs <tag>
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sh, sleep, out, oldAgent, state, version, pid, until, user, scenario, at, GUI, ID, OLD, LATEST } from './lib.mjs';
const tag = process.argv[2];
const clean = (s) => String(s).replaceAll(os.hostname(), '<mac>');
const hs = (...a) => { const r = sh(path.join(os.homedir(), ".local/bin/housesitter"), a); return { exit: r.status, said: clean(r.stdout + r.stderr).trim().slice(0, 900) }; };
out({ tag, version: hs("--version"), hackamore: sh("sh", ["-c", `find -L "$HOME/Library/Application Support/housesitter" -path "*hackamore/src/agent.mjs" -maxdepth 9 | xargs -I{} grep -c when-idle "{}"`]).stdout.trim(), old: OLD, latest: LATEST });
sh('open', ['-a', 'Finder', os.homedir()]);
const logs = () => { const d = path.join(os.homedir(), 'Library/Logs'); return fs.readdirSync(d).filter((f) => /housesitter/.test(f) && fs.statSync(path.join(d, f)).isFile()).map((f) => ({ f, tail: clean(fs.readFileSync(path.join(d, f), 'utf8')).split('\n').filter((l) => /reins|hackamore|error/i.test(l)).slice(-12).join('\n').slice(0, 1500) })); };
const memory = () => sh('find', [path.join(os.homedir(), 'Library/Caches/housesitter'), '-name', 'reins-restart.json']).stdout.trim().split('\n').filter(Boolean);
const forget = () => { for (const f of memory()) fs.rmSync(f); };
const job = (flag) => hs('restart-copilot', '--install-recovery', flag, '--why', 'a try on a throwaway Mac');
const drop = (flag) => hs('restart-copilot', '--uninstall-recovery', flag, '--why', 'a try on a throwaway Mac');

for (const [flag, legacy] of [['--os-updates', true], ['--disk-prune', false]]) await scenario(`Housesitter's own job, ${flag}, nobody using the agent`, async () => {
  forget(); const before = await oldAgent({ legacy }); const installed = job(flag); const t = Date.now();
  const moved = await until(() => version() === LATEST, 13 * 60000, 2000); const secs = Math.round((Date.now() - t) / 1000);
  await sleep(10000); const after = await state(); const said = memory().map((f) => clean(fs.readFileSync(f, 'utf8')).slice(0, 600));
  const removed = drop(flag); out({ seen: flag, before, installed, moved, secs, after, older_client: sh('node', ['hk473/bin/hackamore.mjs', 'ls', 'Finder']).status, removed: removed.exit }); return { said, logs: logs() };
});
await scenario("Housesitter's own job while a session uses the agent, then stops", async () => {
  forget(); const before = await oldAgent({ legacy: true }); const u = user('hk473', 5000); await sleep(3000); const installed = job('--os-updates');
  await sleep(7 * 60000); const during = await state(); const use = await u.stop(); const t = Date.now(); const stopped = at();
  const moved = await until(() => version() === LATEST, 17 * 60000, 2000); const secs = Math.round((Date.now() - t) / 1000); await sleep(8000);
  const after = await state(); drop('--os-updates'); out({ seen: 'in use', installed: installed.exit, during: during.is, same_process: during.pid === before.pid, use, stopped, moved, secs_after_it_stopped: secs, after }); return { logs: logs() };
});
process.exit(0);
