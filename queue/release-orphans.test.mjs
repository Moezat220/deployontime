// A release whose process or job dies part way: the unknown line and its notice, the claim held while the deploy
// runs on, and a cancel while a check runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CANCEL_EXIT } from "./exit-codes.mjs";
import { chmodSync, existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { ended, pidIn, savePid, tempDir, track, until } from "./testkit.mjs";
import {
    calls, CLI, cli, current, flow, fullConfig, ID, journal, liveTarget, NODE, outcomeOf, read, releaseLog, sandbox,
    setConfig,
} from "./release.testkit.mjs";

const { gitState } = await import("./git.mjs");
const { RELEASE_EXIT, releaseHolderGone, releaseLockHolder, settleRelease, stepGone } = await import("./release.mjs");

test("release settle: a job that exited 0, 6 or 7 with no end line of its own is unknown, exit 7 with a notice", () => {
    for (const exit of [0, RELEASE_EXIT.rolledBack, RELEASE_EXIT.notRestored]) {
        const file = join(tempDir("release-settle"), "releases.jsonl");
        const lines = [], notices = [], ends = [];
        const code = settleRelease({
            id: ID, key: "/work/shop/.git", project: "shop", exit, files: { releases: file }, say: (t) => lines.push(t),
            notify: (title) => notices.push(title), logEnd: (reason, outcome = "refused") => ends.push(outcome),
        });
        assert.equal(code, RELEASE_EXIT.notRestored, `exit ${exit}`);
        assert.match(lines.join("\n"), /NOT RESTORED: exit 7; outcome unknown/);
        assert.doesNotMatch(lines.join("\n"), /nothing was deployed/);
        assert.deepEqual(notices, ["shop: release outcome unknown"]);
        assert.deepEqual(ends, ["unknown"]);
    }
    const lines = [];
    const refused = settleRelease({
        id: ID, key: "/work/shop/.git", project: "shop", exit: 1, files: { releases: join(tempDir("release-settle"), "r.jsonl") },
        say: (t) => lines.push(t), notify: () => assert.fail("no notice"), logEnd: () => true,
    });
    assert.equal(refused, RELEASE_EXIT.refused);
    assert.match(lines.join("\n"), /nothing was deployed/);
});

test("release flow: told to stop after its release process died, the job writes unknown and sends the notice before it exits", async () => {
    const live = liveTarget();
    writeFileSync(join(live, "deploy-hangs"), "");
    const stops = [], exits = [];
    const box = flow({
        live, deployLimitMs: 1500,
        over: { onStop: (fn) => { stops.push(fn); return () => {}; }, orphaned: () => true, exit: (code) => exits.push(code) },
    });
    const going = box.go();
    await until(() => calls(live).some((c) => c.startsWith("deploy")), 10_000);
    stops.forEach((fn) => fn("SIGTERM"));
    assert.deepEqual(exits, [RELEASE_EXIT.notRestored]);
    assert.deepEqual(outcomeOf(box.seen), ["unknown"]);
    assert.match(box.seen.log.at(-1).reason, /the release process ended and the job was stopped by SIGTERM during the deploy/);
    assert.match(box.seen.notices[0].title, /release outcome unknown/);
    await going;
    assert.deepEqual(outcomeOf(box.seen), ["unknown"], "one end line per release");
});

// Once the release process is gone, the job wrapper sends the release job TERM, and KILL after killGraceMs; the job
// must write its end line in between. A long grace, so even a slow machine writes it long before the KILL could come;
// the job ends on the TERM itself, so the grace only bounds how long the wrapper waits after it.
const GRACE_MS = 10_000;
// The job wrapper below a release process. It may outlive the release job by up to the grace, so a test waits for it.
const wrapperBelow = (pid) => {
    const rows = spawnSync("ps", ["-A", "-o", "pid=,ppid=,args="], { encoding: "utf8" }).stdout.split("\n");
    const row = rows.map((line) => line.trim().split(/\s+/))
        .find(([, ppid, ...args]) => Number(ppid) === pid && args.some((arg) => arg.endsWith("job-wrapper.mjs")));
    return Number(row?.[0]);
};
const endOutcomes = (box) => releaseLog(box).filter((r) => r.event === "end").map((r) => r.outcome);

test("release: the release process killed during the deploy: unknown line and notice, and the claim held while the deploy runs", async () => {
    const box = sandbox({ settings: { limits: { killGraceMs: GRACE_MS, orphanCheckMs: 100 } } });
    writeFileSync(join(box.live, "hold"), "");
    const child = track(spawn(NODE, [CLI, "release"], { cwd: box.repo, env: box.env, stdio: "ignore" }));
    await until(() => calls(box.live).some((c) => c.startsWith("deploy")), 30_000);
    const wrapper = wrapperBelow(child.pid);
    assert.ok(wrapper > 1, "the release process runs its release job below a job wrapper");
    child.kill("SIGKILL");
    const unknownEnd = () => releaseLog(box).find((r) => r.event === "end" && r.outcome === "unknown");
    await until(() => !!unknownEnd(), 30_000);
    assert.match(unknownEnd().reason, /the release process ended and the job was stopped by SIGTERM during the deploy/);
    assert.deepEqual(endOutcomes(box), ["unknown"], "one end line per release");
    // The deploy step runs in its own session: stopping the job must leave it running, and the claim must name it.
    const claim = releaseLockHolder({ releaseLocks: join(box.home, "release-locks") }, box.key);
    assert.ok(claim?.step?.pid, "the claim names the deploy step");
    assert.equal(stepGone(claim.step), false, "the deploy step was stopped together with the release job");
    // The log line is written first and the notice just after it, so the notice may lag the line for a moment.
    await until(() => /release outcome unknown/.test(read(join(box.home, "notify.log"))), 30_000);
    assert.match(read(join(box.home, "notify.log")), /release outcome unknown/);
    assert.equal(stepGone(claim.step), false, "the deploy step was stopped after the outcome was written");
    const second = await cli(box, ["release"], { limitMs: 60_000 });
    assert.equal(second.code, RELEASE_EXIT.refused, second.stderr);
    assert.match(second.stderr, /another release of this repository is running: its deploy step pid \d+ \(node\)/);
    // The stop the queue sends once the release process is gone is not passed on: the deploy finishes on its own.
    rmSync(join(box.live, "hold"));
    await until(() => current(box.live) !== null, 30_000);
    assert.equal(current(box.live), gitState(box.repo).head);
    await until(() => releaseHolderGone(releaseLockHolder({ releaseLocks: join(box.home, "release-locks") }, box.key) ?? {}), 30_000);
    const third = await cli(box, ["release"]);
    assert.equal(third.code, 0, third.stderr);
    await until(() => ended(wrapper), 30_000);
});

test("release: the release process killed during the deploy and not yet reaped by its parent: unknown line, notice, the deploy left to run", async () => {
    const box = sandbox({ settings: { limits: { killGraceMs: GRACE_MS, orphanCheckMs: 100 } } });
    writeFileSync(join(box.live, "hold"), "");
    const pidFile = join(box.live, "release.pid");
    // A parent that never waits for its child: once killed, the release process stays a zombie until this shell ends.
    // It writes the pid under a temporary name and renames it, so the file is there only once the whole pid is.
    const parent = track(spawn("/bin/sh", ["-c", '"$0" "$1" release & echo $! > "$2.part" && mv "$2.part" "$2"; exec sleep 600', NODE, CLI, pidFile],
        { cwd: box.repo, env: box.env, stdio: "ignore" }));
    await until(() => calls(box.live).some((c) => c.startsWith("deploy")) && existsSync(pidFile), 30_000);
    const release = pidIn(pidFile);
    const wrapper = wrapperBelow(release);
    assert.ok(wrapper > 1, "the release process runs its release job below a job wrapper");
    // Kill the release process only once the parent runs sleep: a shell could still reap it, sleep never does, so it
    // stays a zombie until the parent ends. ps -o comm= can print a path, hence endsWith.
    const command = () => spawnSync("ps", ["-o", "comm=", "-p", String(parent.pid)], { encoding: "utf8" }).stdout.trim();
    await until(() => command().endsWith("sleep"), 30_000);
    process.kill(release, "SIGKILL");
    await until(() => ended(release), 30_000);
    assert.equal(spawnSync("ps", ["-o", "stat=", "-p", String(release)], { encoding: "utf8" }).stdout.trim()[0], "Z",
        "the release process is a zombie that its parent has not reaped");
    const unknownEnd = () => releaseLog(box).find((r) => r.event === "end" && r.outcome === "unknown");
    await until(() => releaseLog(box).some((r) => r.event === "end"), 30_000);
    assert.ok(unknownEnd(), JSON.stringify(releaseLog(box).filter((r) => r.event === "end")));
    assert.match(unknownEnd().reason, /the release process ended and the job was stopped by SIGTERM during the deploy/);
    assert.deepEqual(endOutcomes(box), ["unknown"], "one end line per release");
    await until(() => /release outcome unknown/.test(read(join(box.home, "notify.log"))), 30_000);
    const claim = releaseLockHolder({ releaseLocks: join(box.home, "release-locks") }, box.key);
    assert.ok(claim?.step?.pid, "the claim names the deploy step");
    assert.equal(stepGone(claim.step), false, "the deploy step was stopped together with the release job");
    assert.deepEqual(calls(box.live).filter((c) => c.startsWith("deploy")).length, 1);
    parent.kill("SIGKILL");
    rmSync(join(box.live, "hold"));
    await until(() => current(box.live) !== null, 30_000);
    assert.equal(current(box.live), gitState(box.repo).head);
    await until(() => ended(wrapper), 30_000);
});

// The release job below a job wrapper.
const jobBelow = (wrapper) => {
    const rows = spawnSync("ps", ["-A", "-o", "pid=,ppid=,args="], { encoding: "utf8" }).stdout.split("\n");
    const row = rows.map((line) => line.trim().split(/\s+/))
        .find(([, ppid, ...args]) => Number(ppid) === wrapper && args.some((arg) => arg.endsWith("release-job.mjs")));
    return Number(row?.[0]);
};
// A stand-in ps that, when the release job asks for the state of a zombie (-o stat= -p <pid>), writes the pid to the
// file paused in marks and waits for the file go before it runs the real ps. It does this once. Every other call,
// the step relay's among them, runs the real ps at once. While it waits it ignores TERM, so the time limit the job
// reads ps with cannot end the wait early: spawnSync waits for it all the same.
const pausingPs = (realPs, marks) => `#!/bin/sh
if [ "$1 $2 $3" = "-o stat= -p" ] && [ ! -e "${marks}/paused" ] \\
    && "${realPs}" -o stat= -p "$4" | grep -q Z && "${realPs}" -o args= -p "$PPID" | grep -q 'release-job[.]mjs'; then
    trap '' TERM
    echo "$4" > "${marks}/paused.part" && mv "${marks}/paused.part" "${marks}/paused"
    while [ ! -e "${marks}/go" ]; do sleep 0.01; done
fi
exec "${realPs}" "$@"
`;

test("release: the release process reaped while the release job reads whether it is a zombie: unknown line, notice, the deploy left to run", async () => {
    const box = sandbox({ settings: { limits: { killGraceMs: GRACE_MS, orphanCheckMs: 100 } } });
    writeFileSync(join(box.live, "hold"), "");
    const realPs = spawnSync("/bin/sh", ["-c", "command -v ps"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } }).stdout.trim();
    const marks = tempDir("ps-marks"), standIn = tempDir("ps-stand-in");
    writeFileSync(join(standIn, "ps"), pausingPs(realPs, marks));
    chmodSync(join(standIn, "ps"), 0o755);
    const env = { ...box.env, PATH: `${standIn}:${box.env.PATH}` };
    const pidFile = join(box.live, "release.pid");
    // As in the test above: a parent that never waits for its child, so the killed release process stays a zombie
    // until the test ends the parent.
    const parent = track(spawn("/bin/sh", ["-c", '"$0" "$1" release & echo $! > "$2.part" && mv "$2.part" "$2"; exec sleep 600', NODE, CLI, pidFile],
        { cwd: box.repo, env, stdio: "ignore" }));
    await until(() => calls(box.live).some((c) => c.startsWith("deploy")) && existsSync(pidFile), 30_000);
    const release = pidIn(pidFile);
    const wrapper = wrapperBelow(release);
    assert.ok(wrapper > 1, "the release process runs its release job below a job wrapper");
    const job = jobBelow(wrapper);
    assert.ok(job > 1, "the job wrapper runs the release job");
    const command = () => spawnSync("ps", ["-o", "comm=", "-p", String(parent.pid)], { encoding: "utf8" }).stdout.trim();
    await until(() => command().endsWith("sleep"), 30_000);
    const state = () => spawnSync("ps", ["-o", "stat=", "-p", String(release)], { encoding: "utf8" }).stdout.trim();
    process.kill(release, "SIGKILL");
    // The stop reaches the release job, which finds the release process a zombie and asks ps for its state: the
    // stand-in holds that reading while the parent reaps the release process, then lets the real ps answer.
    await until(() => existsSync(join(marks, "paused")), 30_000);
    assert.equal(pidIn(join(marks, "paused")), release);
    assert.equal(state()[0], "Z", "not reaped before the release job asked for its state");
    parent.kill("SIGKILL");
    await until(() => state() === "", 30_000);
    writeFileSync(join(marks, "go"), "");
    await until(() => ended(job), 30_000);
    const unknownEnd = () => releaseLog(box).find((r) => r.event === "end" && r.outcome === "unknown");
    assert.ok(unknownEnd(), JSON.stringify(releaseLog(box).filter((r) => r.event === "end")));
    assert.match(unknownEnd().reason, /the release process ended and the job was stopped by SIGTERM during the deploy/);
    assert.deepEqual(endOutcomes(box), ["unknown"], "one end line per release");
    await until(() => /release outcome unknown/.test(read(join(box.home, "notify.log"))), 30_000);
    const claim = releaseLockHolder({ releaseLocks: join(box.home, "release-locks") }, box.key);
    assert.ok(claim?.step?.pid, "the claim names the deploy step");
    assert.equal(stepGone(claim.step), false, "the deploy step was stopped together with the release job");
    assert.deepEqual(calls(box.live).filter((c) => c.startsWith("deploy")).length, 1);
    rmSync(join(box.live, "hold"));
    await until(() => current(box.live) !== null, 30_000);
    assert.equal(current(box.live), gitState(box.repo).head);
    await until(() => ended(wrapper), 30_000);
});

test("release: cancelled by its pid while a check runs, it ends 5, refused, and the deploy never starts", async () => {
    // A long grace, so the release job ends on the TERM and writes its own end line long before any KILL could come.
    const box = sandbox({ settings: { limits: { killGraceMs: 10_000 } } });
    const checkPid = join(box.live, "check.pid");
    setConfig(box, fullConfig(box.live, { checks: [{ label: "tests", command: [NODE, "-e", savePid(checkPid)] }] }));
    const release = cli(box, ["release"], { limitMs: 60_000 });
    await until(() => existsSync(checkPid), 30_000);
    const check = pidIn(checkPid);
    const holder = JSON.parse(read(join(box.home, "slots", readdirSync(join(box.home, "slots")).find((n) => /^slot-\d+\.json$/.test(n)))));
    assert.equal(holder.label, "shop: release");
    const cancelled = await cli(box, ["cancel", String(holder.pid)], { limitMs: 30_000 });
    assert.equal(cancelled.code, 0, cancelled.stderr);
    assert.equal(cancelled.stdout, `cancelled: "shop: release", pid ${holder.pid}, was running; its slot is free\n`);
    const ran = await release;
    assert.equal(ran.code, RELEASE_EXIT.refused, ran.stderr);
    assert.match(ran.stderr, /release: refused: exit 5; stopped by SIGTERM before the deploy; nothing was deployed/);
    assert.match(ran.stderr, new RegExp(String.raw`dotime-queue: cancelled: exit ${CANCEL_EXIT}, stopped after \d+ min run, as dotime-queue cancel asked`));
    await until(() => ended(check), 10_000);
    assert.deepEqual(calls(box.live), [], "the deploy fake, verify and rollback were never started");
    assert.equal(current(box.live), null);
    const log = releaseLog(box);
    assert.deepEqual(log.map((r) => [r.event, r.outcome, r.reason]), [["end", "refused", "stopped by SIGTERM before the deploy"]]);
    const rows = journal(box);
    assert.deepEqual(rows.filter((r) => r.label === "shop: release").map((r) => [r.outcome, r.exit, typeof r.cancelledAt]),
        [["cancelled", CANCEL_EXIT, "string"]]);
    assert.deepEqual(rows.filter((r) => r.label === "shop: tests" && r.exit === 0), [], "the cancelled check is no pass");
    assert.deepEqual(readdirSync(join(box.home, "slots")).filter((n) => /^slot-\d+\.json$/.test(n)), []);
});

test("release: the release job killed during the deploy while the release process lives: the claim stays until the deploy ends", async () => {
    const box = sandbox({ settings: { limits: { killGraceMs: 250, orphanCheckMs: 100 } } });
    writeFileSync(join(box.live, "hold"), "");
    writeFileSync(join(box.live, "crash"), "");
    const first = await cli(box, ["release"]);
    assert.equal(first.code, RELEASE_EXIT.notRestored, first.stderr);
    assert.match(first.stderr, /NOT RESTORED: exit 7; outcome unknown/);
    const dirs = { releaseLocks: join(box.home, "release-locks"), lost: join(box.home, "lost") };
    const held = releaseLockHolder(dirs, box.key);
    assert.ok(held, "the claim file stays while the deploy runs");
    assert.equal(held.left, true, "the release process has let go of its own part");
    assert.equal(releaseHolderGone(held), false);
    rmSync(join(box.live, "crash"));
    const second = await cli(box, ["release"]);
    assert.equal(second.code, RELEASE_EXIT.refused, second.stderr);
    assert.match(second.stderr, /another release of this repository is running: its deploy step pid \d+ \(node\); the claim is /);
    assert.doesNotMatch(second.stderr, /the release process pid/);
    rmSync(join(box.live, "hold"));
    await until(() => current(box.live) !== null, 30_000);
    await until(() => releaseHolderGone(releaseLockHolder(dirs, box.key) ?? {}), 30_000);
    const third = await cli(box, ["release"]);
    assert.equal(third.code, 0, third.stderr);
    assert.equal(releaseLockHolder(dirs, box.key), null, "a release that ends with nothing left running removes its claim");
});
