// The Release workflow's own tag and publish steps, run against a stand-in gh: a re-run of a release that stopped at any
// point leaves one release for its commit, with both files (ourostack/.github#997).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";

const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
const step = (name) => {
  const block = workflow.split(`- name: ${name}\n`)[1].split(/\n      (?:- |#)/)[0];
  return block.split("run: |\n")[1].replace(/^ {10}/gm, "").replaceAll("${{ needs.agent.outputs.mode }}", "ad-hoc").replaceAll("${{ github.event.inputs.tag || github.ref_name }}", "$ASKED");
};

// Keeps its releases, newest first, in $STATE. $STOP is where the first create stops: "none", "draft", "files" or "full".
const GH = `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require("node:fs");
const { execFileSync } = require("node:child_process");
const args = process.argv.slice(2);
const flag = (name) => args[args.indexOf(name) + 1];
const releases = JSON.parse(readFileSync(process.env.STATE, "utf8"));
const save = () => writeFileSync(process.env.STATE, JSON.stringify(releases));
const files = args.filter((a) => a.startsWith("dist/"));
const from = process.env.GITHUB_SHA; // the commit these files were built from
const jq = (value, filter) => process.stdout.write(execFileSync("jq", ["-r", filter], { input: JSON.stringify(value) }));
if (args[0] === "api") return jq(releases, flag("--jq"));
const release = releases.find((r) => r.tag_name === args[2]);
if (args[1] === "list") return jq(releases.map((r) => ({ tagName: r.tag_name })), flag("-q"));
if (args[1] === "view") process.exit(release ? 0 : 1);
if (args[1] === "upload") { for (const f of files) release.files[f] = from; save(); }
if (args[1] === "edit") { release.draft = false; save(); }
if (args[1] === "create") {
  const stop = process.env.STOP;
  if (stop !== "none") releases.unshift({ tag_name: args[2], target_commitish: flag("--target"), draft: stop === "draft", files: Object.fromEntries((stop === "files" || stop === "draft" ? files.slice(0, 1) : files).map((f) => [f, from])) });
  save();
  if (stop) process.exit(1);
}
`;

const attempt = (dir, sha, stop, started = {}) => {
  const envFile = join(dir, "env");
  writeFileSync(envFile, "");
  const env = { ...process.env, PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH}`, STATE: join(dir, "state.json"), STOP: stop, GITHUB_ENV: envFile, GITHUB_OUTPUT: join(dir, "output"), GITHUB_SHA: sha, GITHUB_REPOSITORY: "o/r", GITHUB_REF_TYPE: "branch", GITHUB_EVENT_NAME: "push", ...started };
  execFileSync("bash", ["-e", "-c", step("Pick the tag")], { env });
  const TAG = /^TAG=(.+)$/m.exec(readFileSync(envFile, "utf8"))[1];
  return spawnSync("bash", ["-e", "-c", step("Publish the release")], { env: { ...env, TAG }, encoding: "utf8" }).status;
};

const both = (sha) => ({ "dist/ouro-reins-agent.tgz": sha, "dist/ouro-reins-agent.json": sha });
const OLD = { tag_name: "v0.1.9", target_commitish: "old", draft: false, files: both("old") };
const published = (tag_name, sha) => ({ tag_name, target_commitish: sha, draft: false, files: both(sha) });

// Runs `tries` ([commit, where it stops, how it started]) in order, from `start`'s releases, and returns what is left.
function after(tries, start = [OLD]) {
  const dir = mkdtempSync(join(tmpdir(), "release-"));
  try {
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin", "gh"), GH, { mode: 0o755 });
    writeFileSync(join(dir, "state.json"), JSON.stringify(start));
    for (const [sha, stop, started] of tries) assert.equal(attempt(dir, sha, stop, started), stop ? 1 : 0, `${sha} ${stop}`);
    return JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const stop of ["none", "draft", "files", "full"]) {
  test(`a release that stopped (${stop}) and runs again leaves one release for its commit, and the next commit takes the next tag`, () => {
    assert.deepEqual(after([["aaa", stop], ["aaa", ""], ["bbb", ""]]), [published("v0.1.11", "bbb"), published("v0.1.10", "aaa"), OLD]);
  });
}

test("a draft one commit abandoned never takes another commit's build, however often that one runs", () => {
  const left = after([["aaa", "draft"], ["bbb", "draft"], ["bbb", ""], ["bbb", ""]]);
  assert.deepEqual(left.filter((r) => !r.draft), [published("v0.1.11", "bbb"), OLD]);
  assert.deepEqual(left.filter((r) => r.draft).map((r) => [r.tag_name, Object.values(r.files)]), [["v0.1.10", ["aaa"]]]);
});

test("a tag by hand or pushed is the release's own, and a draft somebody prepared for it stays a draft", () => {
  const byHand = { GITHUB_EVENT_NAME: "workflow_dispatch", ASKED: "v0.2.0" };
  const pushed = { GITHUB_REF_TYPE: "tag", ASKED: "v0.2.0" };
  for (const started of [byHand, pushed]) {
    assert.deepEqual(after([["ccc", "", started]]), [published("v0.2.0", "ccc"), OLD]);
    const prepared = { tag_name: "v0.2.0", target_commitish: "main", draft: true, files: {} };
    assert.deepEqual(after([["ccc", "", started]], [prepared, OLD]), [{ ...prepared, files: both("ccc") }, OLD]);
  }
});
