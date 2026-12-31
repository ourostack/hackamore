// hackamore's command table, declared once in actions/hackamore.actions.mts and generated into
// actions/generated/commands.json, which carries the words a command takes (optional ones too). The kit's parse does the
// rest: the words and flags a command takes, the --why an action other people see takes, and the one-line refusals.
import { readFileSync } from 'node:fs';
import { defineCli, defineCommand } from '../lib/ouro-ui/registry/ouro/ax/ax-command.ts';
import { outcome } from '../lib/ouro-ui/registry/ouro/ax/outcome.ts';
import { BASE_EXIT_CODES, defineExitCodes } from '../lib/ouro-ui/registry/ouro/ax/exit-codes.ts';

const declared = JSON.parse(readFileSync(new URL('../actions/generated/commands.json', import.meta.url), 'utf8')).commands;

// Another program reads these replies: they are one JSON line on stdout when piped, and refusals also say why on stderr.
const PROTOCOL = ['wire', 'do', 'batch', 'journey'];

const GLOBAL_FLAGS = {
  via: { type: 'string', description: "Drive another Mac: the command runs `hackamore wire` there, e.g. 'ssh mini hackamore wire'." },
  as: { type: 'string', description: 'Name the Mac in replies and the screen cache.' },
  kvm: { type: 'string', description: 'Use the pixels of a housesitter KVM for that Mac.' },
};

const doOrRead = [
  { means: 'act on an app', use: "do <action> '<json>'" },
  { means: 'read an app first', use: 'ls [app]' },
];

// Reins exits 2 when nothing ran: a bad command line or a refusal before anything moved (app-protected, input-invalid...).
// The kit lets a tool reword a base code's meaning, never its name, so 2 stays `usage` and says both.
const EXITS = defineExitCodes([
  BASE_EXIT_CODES[0],
  BASE_EXIT_CODES[1],
  { code: 2, name: 'usage', short: 'refused or usage', meaning: 'refused or usage: a refusal or a missing or wrong argument; nothing ran, and the reply says which' },
]);

const commands = declared.map((d) => defineCommand({ name: d.name, summary: d.summary, effect: d.effect, readOnly: d.readOnly, args: d.args ?? [], flags: d.flags ?? {}, output: d.output, ...(PROTOCOL.includes(d.name) ? { protocol: true } : {}) }));

export const cli = defineCli({
  name: 'hackamore',
  about: ['hackamore: drive any Mac app like an API through its accessibility tree.'],
  globalFlags: GLOBAL_FLAGS,
  exits: EXITS,
  ambiguous: { edit: doOrRead, delete: doOrRead, remove: doOrRead },
  commands,
});

// A --dry-run answer: what would run, on which target, and who would see it. Nothing is sent or run.
export function planOutcome(name, app = null) {
  const c = commands.find((x) => x.name === name);
  const others = c.effect === 'others';
  const target = app ? `${JSON.stringify(app)}, if it is running` : 'the front app, resolved at run time';
  const summary = `Would run ${name} on ${target}: ${c.summary} Nothing was sent.`
    + (others ? ' Other people will see it if it runs.' : '');
  return outcome({ action: name, state: 'planned', effect: others ? 'others' : 'private', audience: others ? { only: false, who: `the people in ${target}` } : undefined, summary });
}

export const COMMAND_NAMES = commands.map((c) => c.name);
