<!-- ourostack:brand:start -->
<p align="center">
  <a href="https://github.com/ourostack"><img src="https://raw.githubusercontent.com/ourostack/.github/main/brand/headers/hackamore.webp" alt="A small pink robot in a riding cap leads an old wooden carousel horse by a soft rope through a blossoming orchard, with Ouro, a green snake, riding in the saddle" width="100%"></a>
</p>
<!-- ourostack:brand:end -->

# hackamore

Part of [Ouro UI](https://ui.ouroboros.bot/): reins for apps that never had any.

**Drive any Mac app like an API: its screen as state, its controls as actions, refusals before anything moves. For agents, with no model in the loop.**

**Status:** experimental. The engine ran live on our Mac mini and laptop (Finder, System Settings, Calculator through the accessibility tree; dialogs and the lock screen through a KVM's pixels). The tests here use fakes and compile the real Swift engine; [What's verified](#whats-verified) says which is which. Releases are signed and notarized from v0.1.2: see [Signing](#signing).

[Try it](#try-it) · [Why I built it](#why-i-built-it) · [The contract](#the-contract) · [Two ways in](#two-ways-in-the-tree-and-the-pixels) · [Another Mac](#another-mac) · [The rules it won't break](#the-rules-it-wont-break) · [Where it sits](#where-it-sits) · [What's verified](#whats-verified) · [More from Ouro](https://github.com/ourostack)

```sh
git clone https://github.com/ourostack/hackamore && cd hackamore
node bin/hackamore.mjs doctor      # what this Mac has, and the one next step if it's missing the grant
node bin/hackamore.mjs ls Finder   # the screen as data, plus the actions that fit it right now
node bin/hackamore.mjs demo        # a recorded session played back: no grant, nothing on this Mac read or driven
npm link                           # gives you the `hackamore` command that the rest of this page uses
```

![hackamore demo: Calculator's window as a tree, then 7 × 6 = 42 in one batch, then a click on a button that isn't there, refused with nothing moved](demo/hackamore-demo.gif)

Needs macOS 14 or later, Node 20 or later and Xcode's command-line tools (`swiftc` builds the engine on first use). The first run needs Accessibility for the process that runs it; `hackamore agent install` gives that grant to a small app of its own instead, so a person grants it once. `hackamore agent uninstall` takes that app off the Mac again.

**Released agent on older macOS:** v0.1.514's signed download starts on macOS 26, but not macOS 15: it needs a newer Swift runtime. [The signed v0.1.516 download still does not start on macOS 15](https://github.com/ourostack/hackamore/issues/1206#issuecomment-8290143954). On macOS 15, use the clone's commands above, which build the engine locally. The downloaded agent's compatibility is tracked in [#1206](https://github.com/ourostack/hackamore/issues/1206).

## Why I built it

Our agents live on a Mac mini. Every few days one of them needed something done in a window: click Allow on a permission prompt, close System Settings, clear a pile of notifications. Each time it went the slow way: screenshot, ask a model where the button is, click, screenshot again. Ten seconds and a few cents a click, and sometimes the wrong button.

That's work that shouldn't need a model. A window already knows what's in it: macOS's accessibility tree has every button, field and label, with its name and where it is. hackamore reads it and hands an agent the screen as data, with the actions that make sense on that screen right now, each with a schema narrowed to what is actually there. The agent says `click "Allow"`. hackamore checks that "Allow" is on the screen, that nobody is using the Mac and that the app isn't one it must leave alone, then presses it and answers with the screen after.

It speaks [Reins](https://github.com/ourostack/ouro-ui-apple/blob/main/docs/ouro-reins/PROTOCOL.md), the protocol our own apps use to let agents drive them. An app built with [Ouro UI](https://github.com/ourostack/ouro-ui) hands its reins to the agent. A hackamore is a bridle with no bit: you steer without putting anything in the horse's mouth. hackamore steers apps that were never built for it.

## The contract

```sh
hackamore ls Calculator
hackamore do click '{"element":"button[7]"}'
hackamore batch '[{"action":"click","input":{"element":"button[7]"}},
                  {"action":"click","input":{"element":"button[Multiply]"}},
                  {"action":"click","input":{"element":"button[6]"}},
                  {"action":"click","input":{"element":"button[Equals]"},"until":{"$contains":"42"}}]' --app Calculator
```

- **The screen is state.** The front app and window, any alert on top, and a pruned tree: roles, labels, values, enabled, focused, frames. Addresses are role and label paths (`toolbar > button[Back]`), so a recorded journey replays after the window moves.
- **Actions are narrowed to this screen.** `click`'s `element` is an enum of what's there. Asking for something that isn't there is refused before anything moves, with the fix.
- **Three ways to say no:** `action-unavailable`, `input-invalid` and `action-failed`, plus `person-active`, `app-protected`, `screen-locked` and `permission-missing`. Each refusal names the thing, the problem and the fix. Exit codes: 0 ok, 1 failed, 2 refused or a bad command line.
- **`batch` runs many steps in one call.** Each step may carry an `until` that is checked next to the screen, so a form fill is one round trip. `--diff` returns only what changed against the last screen read here, also when an earlier command read it. With no earlier screen of that app, it returns the whole screen and says so in `no_diff`. `"same": true` means that nothing the app reports about its front window changed: its title and place, its texts and values (dates too, and the part of a long text that is cut here), what is selected, focused or turned off, where each thing is, and which menu items `menu` offers. That holds for things the screen doesn't list too: when one of those changes, `unshown` says so without saying what. A date field that can't be pressed or typed into is in `state.dates`, apart from the numbered elements; `--diff` puts new and changed ones there and removed ones in `dates_gone`. Selected text counts, and so does the caret in the focused field: `selection` says where it starts and ends. It doesn't cover pictures, colours, fonts or anything scrolled out of view, and a value that is only the time of the read counts as `the current time`. An element whose text isn't shown exactly carries `whole_text`, its length and a hash. `unsure` replaces `same` when a read can't tell, and says why: a password field, something the app failed to give or gave in a form hackamore can't read, an unnamed control whose description it failed to give, an app that didn't answer or was too slow to check everything, a window too big for one read, a system alert whose text isn't read, or two reads that differ in something the reply can't name. What went unread isn't told as a change: `unread` on an element names the parts to treat as unknown, and `not_found` lists elements missing from this read that may still be there, where `del` lists the ones that are gone. `not_given` beside `same` names what the app holds back even when nothing is wrong, such as the description of an image or what can be done to a folder, so a change in just that wouldn't show. `left_out` says menus weren't compared, because one read used `--no-menus` or couldn't read every menu item.
- **`--record <file>` and `journey`.** Record steps while you work, replay them as one batch.
- **`--record-session <file>` and `demo`.** Keep each command, its reply, its exit code and its time as one JSON line, and play the session back anywhere with `hackamore demo <file>`: no engine, no gate, no grant. A session keeps the app's window, not the rest of the Mac (other apps, menu-bar apps' windows, system alerts and Keychain item names are left out), so it takes no `--diff`. `--tty` shows a reply as a tree a person reads.

`hackamore help` lists every command with an example, and `hackamore help --json` is the same table for a program.

## Two ways in: the tree and the pixels

- **The tree** (macOS accessibility): exact and fast, nothing to guess. The engine is `swift/ax-engine.swift`. The Ouro Reins Agent, a small app with its own LaunchAgent, holds the Accessibility grant and stays warm.
- **The pixels**, for where there's no tree: the FileVault and lock screens, canvas and some Electron apps, a Mac whose window server is wedged. A screenshot, Apple Vision's text boxes as elements in the same shape (`"layer": "pixels"`), and clicks and keys through this Mac's own screen (`--layer pixels`) or through an IP-KVM with [housesitter](https://github.com/ourostack/housesitter) (`--kvm <name>`, which needs `@ouro.bot/housesitter` installed). Text is typed key by key, and `type_text` reads the screen afterwards and says whether the text is there.

## Another Mac

The engine runs on the Mac it drives. To drive another one, give `--via` any command that runs `hackamore wire` there:

```sh
hackamore ls Finder --via 'ssh mini hackamore wire' --as mini
```

One request is a JSON line on stdin and one reply is a JSON line out, so `ssh`, a message bus or a job runner all fit. A call pays the transport's round trip once, however many steps a batch has.

## The rules it won't break

- **Never a screen a person is using.** Every action passes a gate: the Mac unlocked, and nobody's input for 90 seconds (`--idle` changes that), our own marked input excepted. A call in progress counts as use. A person's touch stops it with `person-active`. An AX press or value set in an app that isn't in front makes no input event, so it runs anyway; the pointer never moves for an app that isn't in front.
- **Apps that refuse automation stay refused** (`app-protected`): password prompts, Keychain Access, Passwords, and security panes of System Settings. An owner adds more in `~/.config/hackamore/config.json` (`protected`).
- **No password on the command line, ever.** `type_secret` takes a Keychain item name the owner's config lists (`secrets`), and optionally `keychain_account` where that service holds several accounts; the value is read on the Mac that types it and only typed into a field that is asking for a password. A `secret_rules` entry that names an `account` can't be pointed at another one.
- **A permission prompt is answered only when the owner said so**: never a password, administrator or security prompt, and only the one button in a recorded `prompt_decisions` entry or an `Allow` for a tool listed in `clients`.

- **A secret can be scoped to one dialog.** A `secret_rules` entry (`item`, optional `service` and `account` for the Keychain lookup, `app`, `text`, optional `window`) lets `type_secret` type that item only into a password field of the app whose bundle id matches `app`, while it is in front, with no system alert on top, and only when its window says something that matches `text`. Anywhere else it is refused (`app-protected`) before the Keychain is read. A scoped secret is typed only through the accessibility layer, never through a KVM's pixels.

The config file is optional JSON: `protected`, `secrets`, `secret_rules`, `prompt_decisions`, `clients`. `HACKAMORE_CONFIG` names another file and `HACKAMORE_CONFIG_JSON` carries it inline.

## Where it sits

- **Reins** ([ouro-ui-apple](https://github.com/ourostack/ouro-ui-apple/blob/main/docs/ouro-reins/PROTOCOL.md)) is the protocol: the screen as state, actions with schemas, refusals before anything runs. Apps built with Ouro UI implement it from the inside; hackamore implements it from the outside for any app.
- **[housesitter](https://github.com/ourostack/housesitter)** keeps an always-on Mac alive and gives agents a KVM's eyes and hands before login. hackamore uses it as the pixel layer's hands, and housesitter uses hackamore's schema check.
- **Prior art we looked at:** [Peekaboo](https://peekaboo.sh/) (a tool belt for a model; its capture and permission handling are mature), [mcp-server-macos-use](https://github.com/mediar-ai/mcp-server-macos-use) (closest in shape; no narrowed schemas, refusals, gate, batch or diffs), [MacOS-MCP](https://github.com/CursorTouch/MacOS-MCP) (Python, a process per call) and Apple's XCUITest (needs an Xcode test runner, about 900 times slower than OuroReins' own measure for one journey).

## Signing

The agent app is built by this repository's release workflow, which publishes the next patch release on every merge to main. With the ourostack Developer ID secrets it is signed and notarized, and macOS keeps the Accessibility grant when the app updates, because the grant follows the signing identity, not the file. Releases from v0.1.2 on are built that way in CI. v0.1.0 is ad-hoc; v0.1.1's agent was signed and notarized by hand. Without the secrets the release is **ad-hoc signed**, and its notes say `UNSIGNED`: macOS drops the grant each time the engine changes, so grant it again after every update. `hackamore agent install` installs the latest release (or a local build) and only accepts our team's signature or the manifest's exact hash.

**Keeping the agent current.** `hackamore agent status` says when a newer release is published. `hackamore agent install --when-idle` is for a schedule: it updates an agent that is already installed once nobody has read or driven an app through it for 30 seconds. The agent keeps its socket and its Accessibility grant, and the old build comes back if the new one doesn't answer. Run it from an hourly job of your own. It installs the latest release over whatever build is there, so leave the job off while you try a build of your own. A release that had to be put back is tried again a day later, and `agent status` says why it was.

## What's verified

| Claim | State |
| --- | --- |
| Pruning, addresses, narrowed schemas, refusals, gate, settle, batch, diffs, the pixel layer | **Fakes**, in CI on every pull request (a fake engine, gate and pixel driver) |
| The Swift engine builds and answers `trust` and `apps`; the agent app builds and bundles | **Real**, in CI on macOS |
| Released named-app refusals and Calculator example (#1190, #1191) | **Real**: [v0.1.509](https://github.com/ourostack/hackamore/actions/runs/53193860388) and [v0.1.506/v0.1.516](https://github.com/ourostack/hackamore/actions/runs/53190678134) comparisons reproduced misdirected text and the old failed printed calculation. v0.1.516 refuses missing targets without changing the front document, and its printed batch reaches 42, through both the exact-release local engine and signed agent on macOS 26. The local engine also passes on macOS 15; macOS 14 remains unverified in #1191 |
| Released `do --diff` after `ls` (#1192) | **Real**: [v0.1.511](https://github.com/ourostack/hackamore/actions/runs/53193860388) and [v0.1.510/v0.1.516](https://github.com/ourostack/hackamore/actions/runs/53190678134) comparisons reproduced the old full-screen reply and verified changed refs, unchanged reads, absent baselines, cross-app separation and terminal output, with and without each release's signed agent on macOS 26. KVM and large or unread windows were not tried |
| Released newcomer fixes (#1193) and text delivery after keyboard shortcuts (#1196) | **Real**: independent [old/current release comparisons](https://github.com/ourostack/hackamore/actions/runs/53076223007), [signed-agent permission checks](https://github.com/ourostack/hackamore/actions/runs/53080525871) and [exact signed v0.1.514 TextEdit readback](https://github.com/ourostack/hackamore/actions/runs/53081882232) on isolated GitHub Macs. The reported old faults reproduced; macOS 15's downloaded-agent startup failure remains in #1206 |
| `ls`, `do` and `batch` against Finder, System Settings and Calculator | **Live on our Mac mini**, before the engine moved here |
| This repository's own `hackamore ls` on a real Mac | **Live on our Mac mini**, through the resident agent and through the signed v0.1.1 build (no new grant needed). **Not yet run on the laptop**, which was offline |
| Pixels through a KVM (notification banners, System Settings' password sheet, dialogs) | **Live on our Mac mini**, through housesitter's KVM |
| Developer ID signing and notarization of releases | **Real**: the v0.1.2 release workflow signed and notarized the agent; the grant carried over to the signed build on our Mac mini |
| `hackamore demo`, `--record-session` and `--tty` | **Fakes**, in CI on every pull request |
| The session that ships (`demo/calculator.session.jsonl`) and the GIF above, rendered from it by `demo/demo.tape` | **Real**: recorded from Calculator on a GitHub macOS runner by the "Record the demo" workflow ([run 52217463377](https://github.com/ourostack/hackamore/actions/runs/52217463377)); not yet on our Mac mini |

MIT licensed. Made by [Ari Mendelow](https://mendelow.me/).
