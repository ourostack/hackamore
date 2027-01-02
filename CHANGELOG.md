# Changelog

## Unreleased

- The packaged agent targets macOS 14 instead of the build Mac's OS. Releases check the final archive on macOS 15 before publishing it.
- `help`, `help --json` and the MCP error shape say what exit 2 means here: refused or usage, nothing ran. It said only "usage", though a refusal (`app-protected`, `input-invalid`...) exits 2 too.
- `hackamore demo [<session>]` replays a recorded session (each command, its reply, its exit code and its time) with no engine, no gate and no Accessibility grant. On a terminal it plays at the recorded pace; piped or with `--json` it prints one JSON line per command, each saying where the session came from. The session it ships with (`demo/calculator.session.jsonl`) was recorded from the real Calculator on a GitHub macOS runner, and the README shows it as a GIF.
- `ls`, `do`, `batch` and `journey` take `--record-session <file>`, which adds the command and its reply to a session file for `demo`. A session keeps the app's window, not the rest of the Mac: other apps, menu-bar apps' windows, system alerts and Keychain item names are left out.
- `ls`, `do`, `batch` and `journey` take `--tty`, which shows the reply as a tree a person reads instead of JSON.
- `agent install` takes the manifest and the archive from one release. Just after a release it could mix two and refuse the update as `bad-download`.
- `agent install --when-idle` updates an installed agent while no session is using it, for a schedule. Every install now keeps the socket the agent already uses, and puts the old build back if the new one doesn't answer. `agent status` says when a newer release is published (`published`, `update`).
- The agent no longer grows with every request on an open connection, or ends when a client leaves before its reply.
- `do`, `batch`, `journey` and `wire` run when the agent calls them: they are writes that reach other people, logged with `--why`, and no longer wait for a person to say yes, which nobody asked for. The vendored Ouro Actions kit is core v1.16.0, whose `check` fails a stop that links no source for who asked for it.
- Apple's daily notarization limit is named as such and not retried, instead of being reported as a dropped network. A push that only moves the Ouro UI pin (`upstream-sources.lock.json`) no longer cuts a release, so it doesn't spend a notarization.
- Optional words are declared in `actions/hackamore.actions.mts` and generated (ouro-actions v0.17.7): `ls [<app>]`, `gate [<action>]` (check, wait, init, pre, post, show) and `agent [<action>]` (status, install, build, grant). The kit no longer patches words in.
- Breaking for library users: `do`'s JSON input is the word `inputJson` (it was the word `input`, shown as `[<input>]`), so `cmdUiReins('do', …)` reads `inputJson`. The generator reserves `input` as an App Intent member name, so the field can't keep that name. An unknown flag spelt as a word (`agent --install`) names the word as its fix.
- Every command is declared in `actions/hackamore.actions.mts` (now including `agent` and `wire`), and the kit parses every command line. The legacy dispatch table, the pass-through dispatcher and `parseUiArgs` are gone. Flags and exit codes are unchanged.
- Breaking for library users: `cmdUiReins(sub, input, deps)` takes the parsed input object, not an argv array. `help --json` has the kit's shape and no longer carries `exit_codes` (use `exitCodes`).
- A failed `ls`, `do` or `batch` reply also writes its problem and fix on stderr.
- Breaking: needs Node 22.18 or later, because the vendored Ouro AX kit runs its TypeScript as it is. Node 20 is no longer tested.
- `do`, `batch`, `journey` and `wire` take `--why` (who asked you, and what they said), and run without it. `--dry-run` previews any of them without acting. `--via` forwards the `--why` to the other Mac's `wire`.
- `help --json` names each command's effect (`private` or `others`) and the exit codes (`exitCodes`); `exit_codes` is kept.
- `<command> --help` prints that command's usage, who sees it, and an example.
- `edit`, `delete` and `remove` answer with the commands to use instead; they do not act.
- Unknown flags on declared commands are refused, naming the flag.
- The Ouro AX X-ray runs in CI against the fixture engine, and fails unless every must claim holds. `wire` is marked `protocol`, so its one JSON reply line on stdout is the reply.
