// `dotime-queue cancel <pid>`, end to end through the real cli.mjs: a waiting job leaves the line, a running job is
// stopped the way the run limit stops it and frees its slot, a parent takes its nested runs with it, and anything that
// is not a job of this state folder is refused. Each test has a state folder of its own with a short kill grace.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cleanEnv, ended, FOREVER, isolateProcess, pidIn, savePid, tempDir, track, until } from "./testkit.mjs";

isolateProcess("cancel");
const { takeSlot } = await import("./slots.mjs");
const { failStop } = await import("./failstop.mjs");
const { flakyChecks } = await import("./flaky.mjs");
const { reasonsReport } = await import("./reasons.mjs");
const { summarize } = await import("./journal.mjs");
const { DEFAULTS } = await import("./settings.mjs");

const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url)), NODE = process.execPath;
const WIDE_OPEN = { loadPerCore: 1000, minFreeMemPct: 0, minFreeDiskGB: 0, minBatteryPct: 0 };
const J = JSON.stringify;
const ASKED = "as dotime-queue cancel asked; journalled as cancelled and not as failed";

function sandbox(config = {}) {
    const home = tempDir("cancel-home"), work = tempDir("cancel-work");
    const limits = { killGraceMs: 250, ...config.limits };
    writeFileSync(join(home, "config.json"), J({ pollMs: 60, slots: 1, ...config, health: WIDE_OPEN, limits }));
    return { home, work, env: cleanEnv(home) };
}
function start(box, args) {
    const child = track(spawn(NODE, [CLI, ...args], { cwd: box.work, env: box.env, stdio: ["ignore", "pipe", "pipe"] }));
    const seen = { stdout: "", stderr: "" };
    child.stdout.on("data", (text) => { seen.stdout += text; });
    child.stderr.on("data", (text) => { seen.stderr += text; });
    return { child, seen, done: new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal, ...seen }))) };
}
const cli = (box, args) => start(box, args).done;
const journal = (box) => {
    try {
        return readFileSync(join(box.home, "journal.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    } catch { return []; }
};
const files = (box, dir) => {
    try { return readdirSync(join(box.home, dir)).filter((name) => name.endsWith(".json")); } catch { return []; }
};
const dirs = (box) => ({ slots: join(box.home, "slots"), waitingLine: join(box.home, "line") });
const statusOf = async (box) => (await cli(box, ["status"])).stdout;
/** A job script that writes its pid to file and runs until the file named by release exists, then exits 0. */
const untilReleased = (pidFile, release) => `require("node:fs").writeFileSync(${J(pidFile)}, String(process.pid)); `
    + `const t = setInterval(() => { if (require("node:fs").existsSync(${J(release)})) { clearInterval(t); process.exit(0); } }, 20);`;

test("cancel: a waiting job leaves the line at once with exit 8, a cancelled: line and a cancelled journal line", async () => {
    const box = sandbox();
    takeSlot(process.pid, "docs-site: build", 1, {}, dirs(box));
    const waiter = start(box, ["run", "--label", "shop-api: lint", "--", NODE, "-e", "console.log('started')"]);
    await until(() => waiter.seen.stderr.includes("in line"));
    assert.match(await statusOf(box), new RegExp(`waiting 1 "shop-api: lint": pid ${waiter.child.pid}, `));
    const cancelled = await cli(box, ["cancel", String(waiter.child.pid)]);
    assert.equal(cancelled.code, 0, cancelled.stderr);
    assert.equal(cancelled.stdout, `cancelled: "shop-api: lint", pid ${waiter.child.pid}, was waiting in line; it has left the line\n`);
    const result = await waiter.done;
    assert.deepEqual([result.code, result.stdout], [8, ""]);
    assert.equal(result.stderr.endsWith(`\ndotime-queue: cancelled: exit 8, "shop-api: lint" left the line after 0 min waited, ${ASKED}\n`), true);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit, typeof line.cancelledAt]), [["cancelled", 8, "string"]]);
    assert.deepEqual([files(box, "line"), files(box, "cancel")], [[], []]);
});

test("cancel: a running job is stopped, journalled as cancelled, and its slot goes to the next job in line", async () => {
    const box = sandbox(), pidFile = join(box.work, "job.pid");
    const first = start(box, ["run", "--label", "shop-api: e2e", "--", NODE, "-e", savePid(pidFile)]);
    await until(() => existsSync(pidFile));
    const job = pidIn(pidFile);
    const second = start(box, ["run", "--label", "docs-site: lint", "--", NODE, "-e", "process.exit(0)"]);
    await until(() => second.seen.stderr.includes("in line"));
    const cancelled = await cli(box, ["cancel", String(first.child.pid)]);
    assert.equal(cancelled.code, 0, cancelled.stderr);
    assert.equal(cancelled.stdout, `cancelled: "shop-api: e2e", pid ${first.child.pid}, was running; its slot is free\n`);
    const ran = await first.done;
    assert.equal(ran.code, 8);
    assert.equal(ran.stderr, `dotime-queue: cancelled: exit 8, stopped after 0 min run, ${ASKED}\n`);
    await until(() => ended(job), 10_000);
    assert.equal((await second.done).code, 0);
    const rows = journal(box).map((line) => [line.label, line.outcome, line.exit, line.reason ?? null]);
    assert.deepEqual(rows, [["shop-api: e2e", "cancelled", 8, null], ["docs-site: lint", "ran", 0, null]]);
    assert.deepEqual([files(box, "slots"), files(box, "cancel")], [[], []]);
});

test("cancel: a job that ignores TERM gets KILL after the grace, as at the run limit", async () => {
    const box = sandbox(), pidFile = join(box.work, "job.pid");
    const script = `process.on("SIGTERM", () => {}); ${savePid(pidFile)}`;
    const run = start(box, ["run", "--label", "shop-api: e2e", "--", NODE, "-e", script]);
    await until(() => existsSync(pidFile));
    const job = pidIn(pidFile);
    const began = Date.now();
    assert.equal((await cli(box, ["cancel", String(run.child.pid)])).code, 0);
    const took = Date.now() - began;
    assert.equal(took >= 250, true, "the job outlived the TERM until the grace was over");
    assert.equal(took < 4000, true, `the KILL after the grace ended it, not the backstop 5.25 s later: ${took} ms`);
    assert.equal((await run.done).code, 8);
    await until(() => ended(job), 10_000);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit, line.stopFailed ?? null]), [["cancelled", 8, null]]);
});

test("cancel: cancelling a parent stops the nested runs inside it with it", async () => {
    const box = sandbox(), pidFile = join(box.work, "inner.pid");
    const inner = [NODE, CLI, "run", "--label", "docs-site: unit tests", "--", NODE, "-e", savePid(pidFile)];
    const outer = start(box, ["run", "--label", "docs-site: test suite", "--", ...inner]);
    await until(() => existsSync(pidFile));
    const innerJob = pidIn(pidFile);
    await until(async () => /\n {2}nested "docs-site: unit tests": pid \d+, .*no slot of its own\n/.test(await statusOf(box)));
    assert.equal((await cli(box, ["cancel", String(outer.child.pid)])).code, 0);
    assert.equal((await outer.done).code, 8);
    await until(() => ended(innerJob), 10_000);
    // The nested run may be stopped by the KILL before it writes its own line, as at the run limit.
    const rows = journal(box).map((line) => [line.label, line.outcome, line.nested ?? false]);
    assert.deepEqual(rows.filter((r) => r[1] === "cancelled"), [["docs-site: test suite", "cancelled", false]]);
    await until(async () => (await statusOf(box)) === "slots: 0 of 1 taken, 0 waiting; 1, set in settings\ngate: open\n", 10_000);
});

test("cancel: a cancelled run is no failure: the same check cancelled twice still runs a third time", async () => {
    const box = sandbox(), release = join(box.work, "release");
    const args = (n) => ["run", "--label", "shop-api: integration suite", "--", NODE, "-e", untilReleased(join(box.work, `job-${n}.pid`), release)];
    for (const n of [1, 2]) {
        const run = start(box, args(n));
        await until(() => existsSync(join(box.work, `job-${n}.pid`)));
        assert.equal((await cli(box, ["cancel", String(run.child.pid)])).code, 0);
        assert.equal((await run.done).code, 8);
    }
    writeFileSync(release, "");
    const third = await cli(box, args(3));
    assert.equal(third.code, 0, third.stderr);
    assert.deepEqual(journal(box).map((line) => line.outcome), ["cancelled", "cancelled", "ran"]);
    const history = (await cli(box, ["history", "--days", "1"])).stdout.split("\n")[1];
    assert.match(history, /^all projects: jobs 3, failed 0, stopped 0, timed out 0, refused 0, gave up 0, lost 0, cancelled 2, /);
});

test("cancelled journal lines count toward no repeated-failure stop, no flaky check and no failure reason", () => {
    const at = (min) => new Date(Date.now() - min * 60_000).toISOString();
    const row = (min) => ({
        label: "shop-api: unit tests", project: "shop-api", projectKey: "shop-api", cwd: "/srv/shop-api", cmd: "npm test",
        head: "ab12cd34ef", clean: true, fp: "f00d", outcome: "cancelled", exit: 8, startedAt: at(min + 1), endedAt: at(min),
    });
    const rows = [row(3), row(2), { ...row(1), outcome: "ran", exit: 0 }, row(0)];
    const job = { label: "shop-api: unit tests", cmd: "npm test", project: "shop-api", cwd: "/srv/shop-api", head: "ab12cd34ef", fingerprint: "f00d" };
    assert.equal(failStop(rows.slice(0, 2), job, DEFAULTS.limits, "UTC").refuse, false);
    assert.deepEqual(flakyChecks(rows), []);
    const report = reasonsReport(rows);
    assert.deepEqual([report.total.failures, report.total.unrecorded, report.classes], [0, 0, []]);
    const { all } = summarize(rows.map((r) => J({ ...r, queuedAt: r.startedAt })));
    assert.deepEqual([all.jobs, all.failed, all.stopped, all.cancelled], [4, 0, 0, 3]);
});

test("cancel: a missing pid, extra words, a word that is not a pid or an option is a usage error, exit 2", async () => {
    const box = sandbox();
    for (const [args, said] of [
        [["cancel"], "cancel: needs the pid of a running or waiting job, as dotime-queue status shows it"],
        [["cancel", "4120", "4121"], "cancel: takes one pid, not 2 words"],
        [["cancel", "abc"], 'cancel: "abc" is not a pid; give the pid of a running or waiting job, as dotime-queue status shows it'],
        [["cancel", "1"], 'cancel: "1" is not a pid; give the pid of a running or waiting job, as dotime-queue status shows it'],
        [["cancel", "--force", "4120"], "cancel: takes no options, not --force"],
    ]) {
        const result = await cli(box, args);
        assert.deepEqual([result.code, result.stdout, result.stderr], [2, "", `dotime-queue: ${said}\n`], args.join(" "));
    }
    assert.deepEqual(journal(box), []);
});

test("cancel: a pid that is no job of this state folder is refused with exit 2 and nothing is signalled", async () => {
    const box = sandbox(), other = sandbox(), pidFile = join(other.work, "job.pid");
    const stranger = track(spawn(NODE, ["-e", FOREVER], { stdio: "ignore" }));
    const elsewhere = start(other, ["run", "--label", "shop-api: e2e", "--", NODE, "-e", savePid(pidFile)]);
    await until(() => existsSync(pidFile));
    for (const pid of [stranger.pid, elsewhere.child.pid]) {
        const result = await cli(box, ["cancel", String(pid)]);
        assert.equal(result.code, 2);
        assert.equal(result.stderr, `dotime-queue: refused: cancel: pid ${pid} is no running or waiting job in the state folder `
            + `${box.home}; dotime-queue status lists the jobs and their pids\n`);
    }
    assert.equal(ended(stranger.pid), false, "a process the queue does not know is never signalled");
    assert.equal(ended(pidIn(pidFile)), false, "a job of another state folder is never signalled");
    assert.equal((await cli(other, ["cancel", String(elsewhere.child.pid)])).code, 0);
    assert.equal((await elsewhere.done).code, 8);
    stranger.kill("SIGKILL");
});

test("cancel: a slot whose pid now names another start is never signalled, even while the job's group lives on", async () => {
    const box = sandbox();
    // Its own group keeps the slot looking held to the readers of the slots, as a job group left by a killed run does.
    const stranger = track(spawn(NODE, ["-e", FOREVER], { stdio: "ignore", detached: true }), { group: true });
    const hourAgo = Date.now() - 3_600_000;
    takeSlot(stranger.pid, "shop-api: e2e", 1, { born: hourAgo, pgid: stranger.pid, startedAt: hourAgo }, dirs(box));
    assert.match(await statusOf(box), new RegExp(`running "shop-api: e2e": pid ${stranger.pid}, `));
    const result = await cli(box, ["cancel", String(stranger.pid)]);
    assert.deepEqual([result.code, result.stderr], [0, ""]);
    assert.equal(result.stdout, `cancel: "shop-api: e2e", pid ${stranger.pid}, already ended: its run process is gone and pid `
        + `${stranger.pid} belongs to another process now; nothing was signalled, and its entry in the queue is freed once what `
        + "it left in its process group has ended\n");
    assert.equal(ended(stranger.pid), false, "nothing was signalled");
    assert.deepEqual(files(box, "cancel"), []);
    stranger.kill("SIGKILL");
});

test("cancel: an entry that keeps no start time is refused with exit 2 and nothing is signalled", async () => {
    const box = sandbox();
    const stranger = track(spawn(NODE, ["-e", FOREVER], { stdio: "ignore" }));
    takeSlot(stranger.pid, "shop-api: e2e", 1, {}, dirs(box));
    const result = await cli(box, ["cancel", String(stranger.pid)]);
    assert.equal(result.code, 2);
    const said = `dotime-queue: refused: cancel: the entry of "shop-api: e2e", pid ${stranger.pid}, keeps no start time`;
    assert.equal(result.stderr.startsWith(said), true, result.stderr);
    assert.equal(ended(stranger.pid), false, "nothing was signalled");
    stranger.kill("SIGKILL");
});

test("cancel: a job that already ended is said so, with how it ended, and exits 0", async () => {
    const box = sandbox();
    assert.equal((await cli(box, ["run", "--label", "docs-site: build", "--", NODE, "-e", "process.exit(4)"])).code, 4);
    const [line] = journal(box);
    const result = await cli(box, ["cancel", String(line.pid)]);
    assert.equal(result.code, 0, result.stderr);
    const said = `^cancel: "docs-site: build", pid ${line.pid}, already ended: ran, exit 4, at \\d{2}:\\d{2} UTC; nothing to cancel\\n$`;
    assert.match(result.stdout, new RegExp(said));
    assert.equal(journal(box).length, 1);
});
