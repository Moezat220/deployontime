// The state folder is private to its user, and the command lines stored in it have their secret values
// hidden. The unit tests drive privateState() with a stat and chmod of their own; the command tests run
// dotime-queue in a temp state folder and read the modes with stat.
import { test } from "node:test";
import assert from "node:assert/strict";
import { REFUSED_EXIT } from "./exit-codes.mjs";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { cleanEnv, git, makeRepo, tempDir, track } from "./testkit.mjs";

const { PRIVATE_DIR, PRIVATE_FILE, privateState } = await import("./statedir.mjs");
const { cmdString } = await import("./commands.mjs");

const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url)), NODE = process.execPath;
const WIDE_OPEN = { loadPerCore: 1000, minFreeMemPct: 0, minFreeDiskGB: 0, minBatteryPct: 0 };
const modeOf = (path) => statSync(path).mode & 0o777;
// A made-up key, new on every run, so no real-looking key is ever written down.
const fakeKey = () => `fake${randomBytes(9).toString("hex")}`;

function cli(env, args, cwd) {
    const child = track(spawn(NODE, [CLI, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] }));
    const seen = { stdout: "", stderr: "" };
    child.stdout.on("data", (text) => { seen.stdout += text; });
    child.stderr.on("data", (text) => { seen.stderr += text; });
    return new Promise((resolve) => child.on("close", (code) => resolve({ code, ...seen })));
}
/** A state folder with open gates, created with the given mode, and a repository to run in. */
function box(mode = 0o700) {
    const home = join(tempDir("private-home"), "state");
    mkdirSync(home);
    chmodSync(home, mode);
    writeFileSync(join(home, "config.json"), JSON.stringify({ pollMs: 60, slots: 2, health: WIDE_OPEN, limits: { killGraceMs: 250 } }));
    const repo = makeRepo(join(tempDir("private-repo"), "shop"), {
        "check.js": "process.exit(Number(process.env.CODE ?? 0))\n", "echo.js": "console.log(process.argv[2])\n",
    });
    return { home, repo, env: cleanEnv(home) };
}
const journalText = (home) => readFileSync(join(home, "journal.jsonl"), "utf8");
const rows = (home) => journalText(home).trim().split("\n").map((line) => JSON.parse(line));
const rewriteCmd = (home, cmd) => writeFileSync(join(home, "journal.jsonl"),
    rows(home).map((row) => `${JSON.stringify({ ...row, cmd })}\n`).join(""));

// ---- privateState ----

test("privateState: a missing state folder is made with mode 0700, and nothing is said", () => {
    const home = join(tempDir("private-new"), "a", "state");
    const said = [];
    const done = privateState(home, { say: (text) => said.push(text) });
    assert.equal(done.created, true);
    assert.equal(modeOf(home), PRIVATE_DIR);
    assert.deepEqual(said, []);
});

test("privateState: a state folder open to the group and others is made 0700, with one line saying so", () => {
    const home = join(tempDir("private-open"), "state");
    mkdirSync(home);
    chmodSync(home, 0o755);
    const said = [];
    const done = privateState(home, { say: (text) => said.push(text) });
    assert.deepEqual([done.tightened, done.from], [true, 0o755]);
    assert.equal(modeOf(home), 0o700);
    assert.deepEqual(said, [`dotime-queue: made the state folder ${home} private: mode 0755 -> 0700`]);
    assert.equal(privateState(home, { say: (text) => said.push(text) }).tightened, false, "a private folder is left alone");
    assert.equal(said.length, 1);
});

test("privateState: a state folder of another user is left as it is, with a warning, and reported as foreign", () => {
    const home = join(tempDir("private-foreign"), "state");
    mkdirSync(home);
    chmodSync(home, 0o755);
    const said = [];
    const chmod = () => assert.fail("another user's folder is never changed");
    const done = privateState(home, { say: (text) => said.push(text), uid: statSync(home).uid + 1, chmod });
    assert.deepEqual([done.foreign, done.tightened, done.error], [true, false, null]);
    assert.equal(modeOf(home), 0o755);
    assert.match(said[0], /^dotime-queue: the state folder .* belongs to another user \(uid \d+\); it was left as it is \(mode 0755\) and is not used$/);
});

test("privateState: a folder that cannot be made is reported, never thrown", () => {
    const file = join(tempDir("private-file"), "taken");
    writeFileSync(file, "");
    const done = privateState(join(file, "state"), { say: () => {} });
    assert.equal(done.error, "ENOTDIR");
});

// ---- the commands ----

const ENTRY = (path) => fileURLToPath(new URL(path, import.meta.url));
/** A module to load before an entry point that makes the stat of one folder name another owner, so a folder of
 *  another user is seen without a second account. */
function foreignOwner(home) {
    const file = join(tempDir("private-owner"), "owner.mjs");
    writeFileSync(file, `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const real = fs.statSync;
fs.statSync = (path, ...rest) => {
    const info = real(path, ...rest);
    if (info && String(path) === ${JSON.stringify(home)}) info.uid += 1;
    return info;
};
syncBuiltinESMExports();
`);
    return file;
}
function entry(env, file, args, cwd, preload) {
    const child = track(spawn(NODE, ["--import", preload, file, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"] }));
    const seen = { stdout: "", stderr: "" };
    child.stdout.on("data", (text) => { seen.stdout += text; });
    child.stderr.on("data", (text) => { seen.stderr += text; });
    child.stdin.end();
    return new Promise((resolve) => child.on("close", (code) => resolve({ code, ...seen })));
}

test("every entry point stops with exit 1 and one line in a state folder of another user, and writes nothing there", async () => {
    const b = box();
    const preload = foreignOwner(b.home);
    const before = readdirSync(b.home).sort();
    const said = `the state folder ${b.home} belongs to another user (uid <n>); it was left as it is (mode 0700) and is not used`;
    const line = new RegExp(said.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace("<n>", "\\d+"));
    for (const [name, file, args] of [
        ["run", CLI, ["run", "--label", "shop: unit tests", "--", NODE, "check.js"]],
        ["status", CLI, ["status"]],
        ["reaper", ENTRY("./reaper.mjs"), []],
        ["schedule check", ENTRY("./schedule-check.mjs"), []],
        ["release job", ENTRY("./release-job.mjs"), []],
        ["MCP job runner", ENTRY("../mcp/runner.mjs"), ["absent-job"]],
        ["MCP server", ENTRY("../mcp/server.mjs"), []],
    ]) {
        const ran = await entry(b.env, file, args, b.repo, preload);
        assert.equal(ran.code, 1, `${name}: ${ran.stderr}`);
        // Off macOS, schedule-check stops before it reads anything (it reads launchd jobs), so its one line says that.
        const expected = name === "schedule check" && process.platform !== "darwin" ? /works on macOS only for now/ : line;
        assert.match(ran.stderr, expected, name);
        assert.equal(ran.stderr.trim().split("\n").length, 1, `${name} says one line: ${ran.stderr}`);
        assert.equal(ran.stdout, "", name);
        assert.deepEqual(readdirSync(b.home).sort(), before, `${name} wrote nothing in the folder`);
    }
});

test("run: a fresh state folder is 0700 after run, and the journal, slots and line folders are private", async () => {
    const b = box();
    const home = join(tempDir("private-fresh"), "state");
    const before = existsSync(home);
    const ran = await cli({ ...b.env, DOTIME_HOME: home }, ["run", "--max-wait", "1", "--label", "shop: unit tests", "--", NODE, "-e", ""], b.repo);
    assert.equal(before, false);
    assert.ok([0, 75].includes(ran.code), ran.stderr);
    assert.equal(modeOf(home), PRIVATE_DIR);
    assert.equal(modeOf(join(home, "journal.jsonl")), PRIVATE_FILE);
    for (const name of readdirSync(home)) {
        assert.equal(modeOf(join(home, name)) & 0o077, 0, `${name} has no group or other bits`);
    }
});

test("run: an existing 0755 state folder is made 0700 with one line, and the next run says nothing", async () => {
    const b = box(0o755);
    const args = ["run", "--no-skip", "--label", "shop: unit tests", "--", NODE, "check.js"];
    const first = await cli(b.env, args, b.repo);
    assert.equal(first.code, 0, first.stderr);
    assert.equal(first.stderr, `dotime-queue: made the state folder ${b.home} private: mode 0755 -> 0700\n`);
    assert.equal(modeOf(b.home), 0o700);
    const second = await cli(b.env, args, b.repo);
    assert.equal(second.stderr, "");
});

test("run: a journal a release before this one left at 0644 is made 0600 at the next append", async () => {
    const b = box();
    writeFileSync(join(b.home, "journal.jsonl"), "");
    chmodSync(join(b.home, "journal.jsonl"), 0o644);
    assert.equal((await cli(b.env, ["run", "--label", "shop: unit tests", "--", NODE, "check.js"], b.repo)).code, 0);
    assert.equal(modeOf(join(b.home, "journal.jsonl")), 0o600);
});

test("schedule tick: a fresh state folder is 0700 after a tick", async () => {
    const b = box();
    const home = join(tempDir("private-tick"), "state");
    const ticked = await cli({ ...b.env, DOTIME_HOME: home }, ["schedule", "tick"], b.repo);
    assert.equal(ticked.code, 0, ticked.stderr);
    assert.equal(modeOf(home), PRIVATE_DIR);
});

test("run: a key passed as --api-key=<value> is kept out of the journal and out of passed, and the job got it", async () => {
    const b = box(), key = fakeKey();
    const args = ["run", "--label", "shop: unit tests", "--", NODE, "echo.js", `--api-key=${key}`];
    const first = await cli(b.env, args, b.repo);
    assert.equal(first.code, 0, first.stderr);
    assert.equal(first.stdout, `--api-key=${key}\n`, "the command that ran was not changed");
    assert.equal(journalText(b.home).includes(key), false);
    assert.match(rows(b.home)[0].cmd, /"--api-key=\*\*\*"$/);
    const passed = await cli(b.env, ["passed", "--match", "unit tests"], b.repo);
    assert.equal(passed.code, 0);
    assert.equal(passed.stdout.includes(key), false);
    assert.match(passed.stdout, /command .*"--api-key=\*\*\*"/);
});

test("run: a second identical run with a key-like argument is still skipped, also after an old unredacted line", async () => {
    const b = box(), key = fakeKey();
    const words = [NODE, "check.js", `--api-key=${key}`];
    const args = ["run", "--label", "shop: unit tests", "--", ...words];
    assert.equal((await cli(b.env, args, b.repo)).code, 0);
    const again = await cli(b.env, args, b.repo);
    assert.match(again.stderr, /^dotime-queue: skipped: "shop: unit tests" already passed/);
    // A journal line written before commands were redacted holds the command as it was.
    rewriteCmd(b.home, cmdString(words));
    const old = await cli(b.env, args, b.repo);
    assert.match(old.stderr, /^dotime-queue: skipped: "shop: unit tests" already passed/);
    assert.equal(git(b.repo, "status", "--porcelain"), "");
});

test("run: the third run of a check with a key-like argument that failed twice is refused, also on old lines", async () => {
    const b = box(), key = fakeKey();
    const env = { ...b.env, CODE: "4" };
    const words = [NODE, "check.js", `--token=${key}`];
    const args = ["run", "--label", "shop: integration suite", "--", ...words];
    assert.equal((await cli(env, args, b.repo)).code, 4);
    assert.equal((await cli(env, args, b.repo)).code, 4);
    assert.equal((await cli(env, args, b.repo)).code, REFUSED_EXIT, "refused on the redacted lines");
    rewriteCmd(b.home, cmdString(words));
    const old = await cli(env, args, b.repo);
    assert.equal(old.code, REFUSED_EXIT, "refused on lines written before redaction");
    assert.equal(old.stderr.includes(key), false);
});

test("run: a test run that differs from a pass only in a hidden value runs; the same one again is skipped", async () => {
    const b = box();
    const args = (name) => ["run", "--label", "shop: tests", "--kind=test", "--", NODE, "echo.js", "-t", name];
    const login = await cli(b.env, args("login"), b.repo);
    assert.deepEqual([login.code, login.stdout], [0, "-t\n"]);
    const logout = await cli(b.env, args("logout"), b.repo);
    assert.deepEqual([logout.code, logout.stdout, logout.stderr], [0, "-t\n", ""], "ran, not skipped");
    const again = await cli(b.env, args("logout"), b.repo);
    assert.match(again.stderr, /^dotime-queue: skipped: "shop: tests" already passed/);
    assert.deepEqual(rows(b.home).map((row) => row.outcome), ["ran", "ran", "skipped"]);
    assert.equal(rows(b.home)[0].cmd, rows(b.home)[1].cmd, "the journal keeps both commands in one redacted form");
    assert.notEqual(rows(b.home)[0].cmdKey, rows(b.home)[1].cmdKey);
    assert.equal(modeOf(join(b.home, "command-key")), PRIVATE_FILE);
});

test("run: an old line without a hash stamps a plain command, never one with a hidden part", async () => {
    const b = box();
    const plain = ["run", "--label", "shop: lint", "--kind=lint", "--", NODE, "check.js"];
    const hidden = ["run", "--label", "shop: tests", "--kind=test", "--", NODE, "echo.js", "-t", "login"];
    assert.equal((await cli(b.env, plain, b.repo)).code, 0);
    assert.equal((await cli(b.env, hidden, b.repo)).code, 0);
    const old = rows(b.home).map(({ cmdKey: _hash, ...row }) => `${JSON.stringify(row)}\n`).join("");
    writeFileSync(join(b.home, "journal.jsonl"), old);
    assert.match((await cli(b.env, plain, b.repo)).stderr, /^dotime-queue: skipped: "shop: lint" already passed/);
    const ran = await cli(b.env, hidden, b.repo);
    assert.deepEqual([ran.code, ran.stdout, ran.stderr], [0, "-t\n", ""], "the old line cannot tell login from another name");
});

test("run: after two failures, a retry with another hidden value runs; the same value a third time is refused", async () => {
    const b = box(), first = fakeKey(), second = fakeKey();
    const env = { ...b.env, CODE: "4" };
    const args = (key) => ["run", "--label", "shop: deploy check", "--", NODE, "check.js", `--token=${key}`];
    assert.equal((await cli(env, args(first), b.repo)).code, 4);
    assert.equal((await cli(env, args(first), b.repo)).code, 4);
    const retry = await cli(env, args(second), b.repo);
    assert.equal(retry.code, 4, `the changed value ran: ${retry.stderr}`);
    assert.equal((await cli(env, args(second), b.repo)).code, 4);
    const third = await cli(env, args(second), b.repo);
    assert.equal(third.code, REFUSED_EXIT, "refused");
    for (const key of [first, second]) assert.equal(journalText(b.home).includes(key), false);
});

test("run: after two failures journalled as they ran by an older version, another hidden value runs", async () => {
    const b = box(), first = fakeKey(), second = fakeKey();
    const env = { ...b.env, CODE: "4" };
    const words = (key) => [NODE, "check.js", `--token=${key}`];
    const args = (key) => ["run", "--label", "shop: deploy check", "--", ...words(key)];
    assert.equal((await cli(env, args(first), b.repo)).code, 4);
    assert.equal((await cli(env, args(first), b.repo)).code, 4);
    // The lines an older version wrote: the raw command, and no hash.
    const old = rows(b.home).map(({ cmdKey: _hash, ...row }) => `${JSON.stringify({ ...row, cmd: cmdString(words(first)) })}\n`);
    writeFileSync(join(b.home, "journal.jsonl"), old.join(""));
    assert.equal((await cli(env, args(first), b.repo)).code, REFUSED_EXIT, "the same value a third time is refused");
    const retry = await cli(env, args(second), b.repo);
    assert.equal(retry.code, 4, `the changed value ran: ${retry.stderr}`);
});

test("run: while a job with a hidden value runs, no slot, line or place file holds the value", async () => {
    const b = box(), key = fakeKey();
    // The job waits until its slot file holds the fields of its run, then looks through the whole state folder.
    const scan = join(tempDir("private-scan"), "scan.js");
    writeFileSync(scan, `const fs = require("node:fs"), path = require("node:path");
const home = process.env.DOTIME_HOME, key = process.argv[2].split("=")[1];
const files = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]);
const slotRun = () => files(path.join(home, "slots")).some((f) => fs.readFileSync(f, "utf8").includes('"run"'));
const until = Date.now() + 10000;
while (!slotRun() && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
const holding = files(home).filter((f) => fs.readFileSync(f, "latin1").includes(key));
console.log(slotRun() ? "slot " + holding.map((f) => path.relative(home, f)).join(",") : "no slot");
`);
    const done = await cli(b.env, ["run", "--label", "shop: deploy", "--", NODE, scan, `--token=${key}`], b.repo);
    assert.deepEqual([done.code, done.stdout], [0, "slot \n"], done.stderr);
});
