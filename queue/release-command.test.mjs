// release end to end through the real CLI: the happy path, refusals before anything is queued, the rollback's
// slot, verify variables, a crash between the lines, and two releases at once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { git as testGit, track, until } from "./testkit.mjs";
import {
    calls, cli, current, fakeToken, fullConfig, head, journal, NODE, read, releaseLog, sandbox, setConfig, VERIFY_COMMIT,
} from "./release.testkit.mjs";

const { loadSettings, paths } = await import("./settings.mjs");
const { gitState } = await import("./git.mjs");
const { cmdString } = await import("./commands.mjs");
const { runCommand } = await import("./run.mjs");
const { runDeps } = await import("./cli.mjs");
const { cmdRelease, RELEASE_EXIT } = await import("./release.mjs");
const { previousRelease, releasesOf } = await import("./release-log.mjs");

const newCommit = (box, text) => {
    writeFileSync(join(box.repo, "notes.txt"), text);
    testGit(box.repo, "commit", "-q", "-am", text.trim());
    return head(box);
};

test("release: happy path through the queue; the token is in no printed line, release log line or journal line", async () => {
    const box = sandbox();
    const token = fakeToken();
    setConfig(box, fullConfig(box.live, {
        checks: [{ label: "tests", command: [NODE, join(box.live, "mark.cjs"), `--auth=${token}`] }],
        deploy: [NODE, join(box.live, "deploy.cjs"), "--token", token, `DEPLOY_KEY=${token}`],
    }));
    const ran = await cli(box, ["release"]);
    assert.equal(ran.code, 0, ran.stderr);
    assert.equal(current(box.live), head(box));
    assert.match(ran.stderr, /release: released: commit [0-9a-f]{8} is live, verified on try 1/);
    assert.match(ran.stderr, /nested: inside "shop: release"/);
    const log = releaseLog(box);
    assert.deepEqual(log.map((r) => `${r.event} ${r.outcome ?? ""}`.trim()), ["started", "end released"]);
    assert.equal(log[0].commit, head(box));
    assert.equal(log[0].security.secrets, 0);
    assert.match(log[0].commands.deploy, /--token "\*\*\*" "DEPLOY_KEY=\*\*\*"$/);
    const rows = journal(box);
    assert.deepEqual(rows.map((r) => [r.label, r.kind, r.nested ?? false]), [
        ["shop: tests", "test", true], ["shop: release security", "security", true], ["shop: release", "release", false],
    ]);
    assert.match(rows[0].cmd, /--auth=\*\*\*/);
    for (const text of [ran.stdout, ran.stderr, read(join(box.home, "releases.jsonl")), read(join(box.home, "journal.jsonl"))]) {
        assert.equal(text.includes(token), false);
    }
    assert.ok(calls(box.live).includes("check --auth=" + token), "the check itself got the real value");
});

test("release: the release job finds its own release even when its process group reaches the slot late: not refused", async () => {
    const box = sandbox(), home = { DOTIME_HOME: box.home }, said = [], say = (text) => said.push(text);
    const ctx = { settings: loadSettings(home), files: paths(home), tz: "UTC", jobEnv: box.env };
    // The release job is started, and then this process stands still for a moment before the job's process group is
    // noted in its slot, as a busy computer can hold a release between the two.
    const lateSpawn = (program, args, options) => {
        const child = track(spawn(program, args, { ...options, stdio: ["ignore", "ignore", "pipe", "pipe"] }), { group: true });
        child.stderr.on("data", (text) => said.push(String(text)));
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
        return child;
    };
    const deps = { ...runDeps(ctx), spawn: lateSpawn, say, signals: new EventEmitter() };
    const code = await cmdRelease([], ctx, {
        say, print: say, cwd: () => box.repo, gitState, repoTop: () => box.top, now: Date.now, notify: () => {},
        run: (args, more) => runCommand(args, more, deps), wouldSkip: () => ({ skip: false }),
    });
    assert.equal(code, 0, said.join("\n"));
    assert.equal(current(box.live), head(box));
    assert.deepEqual(releaseLog(box).map((r) => `${r.event} ${r.outcome ?? ""}`.trim()), ["started", "end released"]);
    assert.deepEqual(journal(box).map((r) => [r.label, r.outcome, r.exit, r.nested ?? false]), [
        ["shop: tests", "ran", 0, true], ["shop: release security", "ran", 0, true], ["shop: release", "ran", 0, false],
    ]);
});

test("release: a dirty tree is refused before anything is queued, and a missing gitleaks (security exit 4) is refused", async () => {
    const box = sandbox();
    writeFileSync(join(box.repo, "notes.txt"), "not committed\n");
    const dirty = await cli(box, ["release"]);
    assert.equal(dirty.code, RELEASE_EXIT.refused, dirty.stderr);
    assert.match(dirty.stderr, /refused: exit 5; the working tree has uncommitted changes/);
    assert.deepEqual(journal(box), []);
    assert.deepEqual(calls(box.live), []);
    const noScanner = sandbox({ gitleaks: false });
    const ran = await cli(noScanner, ["release"]);
    assert.equal(ran.code, RELEASE_EXIT.refused, ran.stderr);
    assert.match(releaseLog(noScanner).at(-1).reason, /security could not run every check \(exit 4\)/);
    assert.deepEqual(calls(noScanner.live).filter((c) => c.startsWith("deploy")), []);
});

test("release: a pass of another command under the same label does not skip a check; a pass of the same command does", async () => {
    const box = sandbox();
    const other = await cli(box, ["run", "--label", "shop: tests", "--", NODE, "-e", "process.exit(0)"]);
    assert.equal(other.code, 0, other.stderr);
    const first = await cli(box, ["release"]);
    assert.equal(first.code, 0, first.stderr);
    assert.deepEqual(calls(box.live).filter((c) => c.startsWith("check")), ["check tests"], "the check ran");
    assert.doesNotMatch(first.stderr, /skipped:/);
    const second = await cli(box, ["release"]);
    assert.equal(second.code, 0, second.stderr);
    assert.match(second.stderr, /skipped: "shop: tests" already passed on commit/);
    assert.deepEqual(calls(box.live).filter((c) => c.startsWith("check")), ["check tests"], "skipped by run's own rule");
});

test("release: the rollback runs with the only slot held, never waits in line and runs after two failed rollbacks", async () => {
    const box = sandbox({ settings: { slots: 1, maxSlots: 1 } });
    setConfig(box, fullConfig(box.live, { verify: { command: [NODE, join(box.live, "verify.cjs")], tries: 2, everySec: 1 } }));
    const first = await cli(box, ["release"]);
    assert.equal(first.code, 0, first.stderr);
    const good = head(box);
    const bad = newCommit(box, "second\n");
    writeFileSync(join(box.live, "bad.txt"), `${bad}\n`);
    const rollback = cmdString([NODE, join(box.live, "rollback.cjs")]);
    const failedRollback = (n) => JSON.stringify({
        v: 1, label: "shop: rollback", project: "shop", projectKey: "shop", cwd: box.top, cmd: rollback, head: bad, clean: true,
        outcome: "ran", exit: 1, kind: "deploy", fp: "x", startedAt: new Date(Date.now() - n * 1000).toISOString(),
        endedAt: new Date(Date.now() - n * 1000 + 10).toISOString(), queuedAt: new Date(Date.now() - n * 1000).toISOString(),
    });
    writeFileSync(join(box.home, "journal.jsonl"), `${read(join(box.home, "journal.jsonl"))}${failedRollback(20)}\n${failedRollback(10)}\n`);
    const ran = await cli(box, ["release"]);
    assert.equal(ran.code, RELEASE_EXIT.rolledBack, ran.stderr);
    assert.equal(current(box.live), good);
    assert.match(ran.stderr, /rolled back: exit 6; verify failed 2 times after the deploy; commit [0-9a-f]{8} is live again/);
    assert.doesNotMatch(ran.stderr, /dotime-queue: in line:|refused:|gave up:/);
    assert.deepEqual(releaseLog(box).filter((r) => r.event === "end").map((r) => r.outcome), ["released", "rolled-back"]);
});

// Writes the release variables its step sees to live/envs as one JSON line, then runs the fake step named after it.
const ENV_LOG = `const fs = require("node:fs"), path = require("node:path");
const keys = ["DOTIME_RELEASE_COMMIT", "DOTIME_PREVIOUS_RELEASE", "DOTIME_VERIFY_COMMIT", "DOTIME_VERIFY_AFTER"];
const seen = Object.fromEntries(keys.filter((k) => k in process.env).map((k) => [k, process.env[k]]));
const [, , name, script, ...rest] = process.argv;
fs.appendFileSync(path.join(__dirname, "envs"), JSON.stringify([name, seen]) + "\\n");
process.argv = [process.argv[0], path.join(__dirname, script), ...rest];
require(path.join(__dirname, script));
`;

test("release: verify variables already in the release's own environment reach no step; verify gets its own values", async () => {
    const box = sandbox();
    box.env = { ...box.env, DOTIME_VERIFY_COMMIT: "0".repeat(40), DOTIME_VERIFY_AFTER: "deploy" };
    writeFileSync(join(box.live, "verify-commit.cjs"), VERIFY_COMMIT);
    writeFileSync(join(box.live, "env-log.cjs"), ENV_LOG);
    const logged = (name, script, ...rest) => [NODE, join(box.live, "env-log.cjs"), name, script, ...rest];
    setConfig(box, fullConfig(box.live, {
        checks: [{ label: "tests", command: logged("check", "mark.cjs", "tests") }],
        deploy: logged("deploy", "deploy.cjs"), rollback: logged("rollback", "rollback.cjs"),
        verify: { command: logged("verify", "verify-commit.cjs"), tries: 2, everySec: 1 },
    }));
    const first = await cli(box, ["release"]);
    assert.equal(first.code, 0, first.stderr);
    const good = head(box);
    const bad = newCommit(box, "second\n");
    writeFileSync(join(box.live, "bad.txt"), `${bad}\n`);
    const ran = await cli(box, ["release"]);
    assert.equal(ran.code, RELEASE_EXIT.rolledBack, ran.stderr);
    assert.equal(current(box.live), good);
    const envs = read(join(box.live, "envs")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const atFirst = { DOTIME_RELEASE_COMMIT: good, DOTIME_PREVIOUS_RELEASE: "" };
    const second = { DOTIME_RELEASE_COMMIT: bad, DOTIME_PREVIOUS_RELEASE: good };
    assert.deepEqual(envs, [
        ["check", {}], ["deploy", atFirst], ["verify", { ...atFirst, DOTIME_VERIFY_COMMIT: good, DOTIME_VERIFY_AFTER: "deploy" }],
        ["check", {}], ["deploy", second],
        ["verify", { ...second, DOTIME_VERIFY_COMMIT: bad, DOTIME_VERIFY_AFTER: "deploy" }],
        ["verify", { ...second, DOTIME_VERIFY_COMMIT: bad, DOTIME_VERIFY_AFTER: "deploy" }],
        ["rollback", second], ["verify", { ...second, DOTIME_VERIFY_COMMIT: good, DOTIME_VERIFY_AFTER: "rollback" }],
    ]);
});

test("release: a crash between the started and end lines reads unknown, exits 7 with a notice, and is never the previous release", async () => {
    const box = sandbox();
    const first = await cli(box, ["release"]);
    assert.equal(first.code, 0, first.stderr);
    const good = head(box);
    newCommit(box, "second\n");
    writeFileSync(join(box.live, "crash"), "");
    const ran = await cli(box, ["release"]);
    assert.equal(ran.code, RELEASE_EXIT.notRestored, ran.stderr);
    assert.match(ran.stderr, /NOT RESTORED: exit 7; outcome unknown/);
    assert.match(read(join(box.home, "notify.log")), /release outcome unknown/);
    const rows = releaseLog(box);
    assert.deepEqual(releasesOf(rows, box.key).map((r) => r.outcome), ["released", "unknown"]);
    assert.equal(previousRelease(rows, box.key).commit, good);
    const list = await cli(box, ["releases"]);
    assert.equal(list.code, 0);
    assert.match(list.stdout, /^unknown: commit [0-9a-f]{8}, previous [0-9a-f]{8}/m);
    assert.match(list.stdout, /^released: commit [0-9a-f]{8}, previous none/m);
});

test("release: two releases of one repository at once, the second is refused", async () => {
    const box = sandbox();
    writeFileSync(join(box.live, "hold"), "");
    const first = cli(box, ["release"]);
    await until(() => calls(box.live).some((c) => c.startsWith("deploy")), 30_000);
    const second = await cli(box, ["release"]);
    assert.equal(second.code, RELEASE_EXIT.refused, second.stderr);
    assert.match(second.stderr, new RegExp("another release of this repository is running: the release process pid \\d+, "
        + "its release job pid \\d+, its deploy step pid \\d+ \\(node\\); the claim is \\S+release-locks/[0-9a-f]{16}\\.json"));
    rmSync(join(box.live, "hold"));
    const done = await first;
    assert.equal(done.code, 0, done.stderr);
    assert.deepEqual(releasesOf(releaseLog(box), box.key).map((r) => r.outcome), ["released", "refused"]);
});
