// `dotime-queue cancel <pid>`, end to end through the real cli.mjs: a waiting job leaves the line, a running job is
// stopped the way the run limit stops it and frees its slot, a parent takes its nested runs with it, and anything that
// is not a job of this state folder is refused. Each test has a state folder of its own with a short kill grace.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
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
const { DEFAULTS, loadSettings, paths } = await import("./settings.mjs");
const { cancelJob, lookAt } = await import("./cancel.mjs");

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
/** What cli.mjs hands cancelJob() for the state folder of a sandbox. */
const ctxOf = (box) => ({ settings: loadSettings(box.env), files: paths(box.env), tz: "UTC" });
/** A run that waits in line behind a slot this test process holds, once it says so. */
async function waiterIn(box, label = "shop-api: lint") {
    takeSlot(process.pid, "docs-site: build", 1, {}, dirs(box));
    const waiter = start(box, ["run", "--label", label, "--", NODE, "-e", "console.log('started')"]);
    await until(() => waiter.seen.stderr.includes("in line"));
    return waiter;
}
/** A TERM that comes with no request of a cancel is a plain stop: the waiting run leaves with 130, as `left`. */
async function plainStop(box, waiter) {
    waiter.child.kill("SIGTERM");
    const result = await waiter.done;
    assert.deepEqual([result.code, result.stderr.includes("cancelled:")], [130, false], result.stderr);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit]), [["left", 130]]);
}
/** The pid of the nested run with this label, from a status line that also matches more, once status shows one. */
async function nestedPid(box, label, more = "") {
    const line = new RegExp(`\\n {2}nested "${label}": pid (\\d+), ${more}`);
    let pid = null;
    await until(async () => { pid = line.exec(await statusOf(box))?.[1] ?? null; return pid !== null; });
    return Number(pid);
}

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

test("cancel: a nested run cancelled by its own pid while it runs exits 8, and its parent's command decides the rest", async () => {
    const box = sandbox(), pidFile = join(box.work, "inner.pid");
    const inner = [NODE, CLI, "run", "--label", "docs-site: unit tests", "--", NODE, "-e", savePid(pidFile)];
    const outer = start(box, ["run", "--label", "docs-site: test suite", "--", ...inner]);
    await until(() => existsSync(pidFile));
    const innerJob = pidIn(pidFile);
    const innerRun = await nestedPid(box, "docs-site: unit tests");
    const cancelled = await cli(box, ["cancel", String(innerRun)]);
    assert.equal(cancelled.code, 0, cancelled.stderr);
    assert.equal(cancelled.stdout, `cancelled: "docs-site: unit tests", pid ${innerRun}, was running nested; its nested place is free\n`);
    await until(() => ended(innerJob), 10_000);
    // The parent's command is the nested run itself, so the parent ends with its exit, as a run whose command failed.
    const result = await outer.done;
    assert.equal(result.code, 8);
    assert.match(result.stderr, new RegExp(`dotime-queue: cancelled: exit 8, stopped after 0 min run, ${ASKED}\\n`));
    const rows = journal(box).map((line) => [line.label, line.outcome, line.exit, line.nested ?? false]);
    assert.deepEqual(rows[0], ["docs-site: unit tests", "cancelled", 8, true]);
    assert.deepEqual(rows.slice(1).map((r) => [r[0], r[1] === "cancelled", r[2], r[3]]), [["docs-site: test suite", false, 8, false]]);
    assert.deepEqual(files(box, "cancel"), []);
});

test("cancel: a nested run cancelled while it waits for a nested place leaves the wait with exit 8; the other runs on", async () => {
    const box = sandbox({ nestedPerJob: 1 }), first = join(box.work, "first.pid"), second = join(box.work, "second.exit");
    const run = (label, code) => J([CLI, "run", "--label", label, "--", NODE, "-e", code]);
    const parent = `const { spawn } = require("node:child_process"), fs = require("node:fs"); `
        + `spawn(${J(NODE)}, ${run("docs-site: unit tests", savePid(first))}, { stdio: "inherit" }); `
        + `const t = setInterval(() => { if (!fs.existsSync(${J(first)})) return; clearInterval(t); `
        + `spawn(${J(NODE)}, ${run("docs-site: lint", "process.exit(0)")}, { stdio: "inherit" }) `
        + `.on("close", (code) => fs.writeFileSync(${J(second)}, String(code))); }, 20); ${FOREVER}`;
    const outer = start(box, ["run", "--label", "docs-site: test suite", "--", NODE, "-e", parent]);
    await until(() => existsSync(first));
    const firstJob = pidIn(first);
    const waiting = await nestedPid(box, "docs-site: lint", ".*waiting for a nested place");
    const cancelled = await cli(box, ["cancel", String(waiting)]);
    assert.equal(cancelled.code, 0, cancelled.stderr);
    assert.equal(cancelled.stdout, `cancelled: "docs-site: lint", pid ${waiting}, was waiting for a nested place; it has left the wait\n`);
    await until(() => existsSync(second));
    assert.equal(readFileSync(second, "utf8"), "8");
    assert.match(outer.seen.stderr, /dotime-queue: cancelled: exit 8, "docs-site: lint" left the wait for a nested place after 0 min waited, /);
    assert.equal(ended(firstJob), false, "the nested run that holds the place runs on");
    assert.deepEqual(journal(box).map((line) => [line.label, line.outcome, line.exit, line.nested ?? false]),
        [["docs-site: lint", "cancelled", 8, true]]);
    assert.equal((await cli(box, ["cancel", String(outer.child.pid)])).code, 0);
    assert.equal((await outer.done).code, 8);
    await until(() => ended(firstJob), 10_000);
});

test("cancel: a run that vanishes between the look-up and the TERM already ended: exit 0, and its request is removed", async () => {
    // Already so before this test: a TERM answered with ESRCH is taken as the job's own end.
    const box = sandbox(), waiter = await waiterIn(box), pid = waiter.child.pid;
    const gone = Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    const done = await cancelJob(pid, ctxOf(box), { kill: () => { throw gone; } });
    assert.deepEqual([done.exit, done.end, done.out], [0, "ended", true]);
    assert.equal(done.line, `cancel: "shop-api: lint", pid ${pid}, already ended; nothing to cancel`);
    assert.deepEqual(files(box, "cancel"), []);
    await plainStop(box, waiter);
});

test("cancel: a TERM that cannot be sent exits 1, and its request is removed, so a later TERM is a plain stop", async () => {
    // Already so before this test: the request is removed when the TERM is refused.
    const box = sandbox(), waiter = await waiterIn(box), pid = waiter.child.pid;
    const refused = Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    const done = await cancelJob(pid, ctxOf(box), { kill: () => { throw refused; } });
    assert.deepEqual([done.exit, done.end, done.out], [1, "failed", false]);
    assert.equal(done.line, `cancel: could not signal "shop-api: lint", pid ${pid} (EPERM)`);
    assert.deepEqual(files(box, "cancel"), []);
    await plainStop(box, waiter);
});

test("cancel: a run still there after the grace plus 10 s exits 1, and its request is removed, so a later TERM is a plain stop", async () => {
    const box = sandbox(), waiter = await waiterIn(box), pid = waiter.child.pid;
    let clock = Date.now();
    const sent = [];
    const done = await cancelJob(pid, ctxOf(box), {
        kill: (to, signal) => { sent.push([to, signal]); }, now: () => clock, sleep: async (ms) => { clock += ms * 20; },
    });
    assert.deepEqual([done.exit, done.end, done.out], [1, "failed", false]);
    assert.equal(done.line, `cancel: asked "shop-api: lint", pid ${pid}, to stop, but it still runs 10 s later`);
    assert.deepEqual(sent, [[pid, "SIGTERM"]]);
    assert.deepEqual(files(box, "cancel"), []);
    await plainStop(box, waiter);
});

test("cancel: one failed reading of the process listing is not known yet, never the end of the run", async () => {
    const entry = { pid: 4120, born: 1_000_000 }, now = 1_000_000 + 90_000;
    const looks = { isAlive: () => true, readTicks: () => null, readBoot: () => "", now };
    assert.equal(lookAt(entry, { ...looks, ages: () => new Map() }), null, "an empty or failed ps");
    assert.equal(lookAt(entry, { ...looks, ages: () => new Map([[4120, 90]]) }), "same");
    assert.equal(lookAt(entry, { ...looks, ages: () => new Map([[4120, 3]]) }), "other", "another process under that pid");
    assert.equal(lookAt(entry, { ...looks, isAlive: () => false, ages: () => new Map() }), "gone");
    const ticked = { ...entry, ticks: 812, boot: "b-1" }, noPs = () => { throw new Error("ps is not read when ticks decide"); };
    assert.equal(lookAt(ticked, { ...looks, readBoot: () => "b-1", readTicks: () => 812, ages: noPs }), "same");
    assert.equal(lookAt(ticked, { ...looks, readBoot: () => "b-1", readTicks: () => 977, ages: noPs }), "other");

    const box = sandbox(), waiter = await waiterIn(box), pid = waiter.child.pid;
    // The run itself is never signalled here: only the readings say how it goes.
    const readings = ["same", null, "same", "gone"];
    let slept = 0;
    const done = await cancelJob(pid, ctxOf(box), {
        kill: () => {}, look: () => readings.shift() ?? "same", sleep: async () => { slept += 1; },
    });
    assert.deepEqual([done.exit, done.end, slept, readings], [0, "cancelled", 3, []]);
    await plainStop(box, waiter);
});

test("cancel: a look during the wait that finds another start under the pid ends the wait as cancelled", async () => {
    const box = sandbox(), waiter = await waiterIn(box), pid = waiter.child.pid;
    const readings = ["same", "same", "other", "same"];
    let slept = 0;
    const done = await cancelJob(pid, ctxOf(box), {
        kill: () => {}, look: () => readings.shift() ?? "same", sleep: async () => { slept += 1; },
    });
    assert.deepEqual([done.exit, done.end, slept, readings], [0, "cancelled", 2, ["same"]]);
    await plainStop(box, waiter);
});

test("cancel: a failed reading of the process list before the TERM is not known yet, and is looked at again", async () => {
    const box = sandbox(), waiter = await waiterIn(box), pid = waiter.child.pid;
    const before = [null, null, "same"], sent = [];
    const done = await cancelJob(pid, ctxOf(box), {
        kill: (to, signal) => { sent.push([to, signal]); }, sleep: async () => {},
        lookBefore: () => (before.length ? before.shift() : "gone"), look: () => "gone",
    });
    assert.deepEqual([done.exit, done.end, before, sent], [0, "cancelled", [], [[pid, "SIGTERM"]]], done.line);
    await plainStop(box, waiter);
});

test("cancel: a process list that cannot be read before the TERM exits 1, with nothing signalled and no request left", async () => {
    const box = sandbox(), waiter = await waiterIn(box), pid = waiter.child.pid;
    let clock = Date.now();
    const sent = [];
    // No ticks to go by and a ps that comes back empty, as on macOS when ps fails.
    const blind = (entry) => lookAt(entry, { readTicks: () => null, ages: () => new Map() });
    const done = await cancelJob(pid, ctxOf(box), {
        kill: (to, signal) => { sent.push([to, signal]); }, now: () => clock, sleep: async (ms) => { clock += ms; },
        lookBefore: blind,
    });
    assert.deepEqual([done.exit, done.end, done.out, sent], [1, "failed", false, []]);
    assert.equal(done.line, `cancel: could not tell whether pid ${pid} is still the run of "shop-api: lint", `
        + "as the process list could not be read; nothing was signalled");
    assert.deepEqual(files(box, "cancel"), []);
    await plainStop(box, waiter);
});

test("cancel: a pid found gone right before the TERM already ended: exit 0, nothing signalled", async () => {
    const box = sandbox(), waiter = await waiterIn(box), pid = waiter.child.pid;
    const sent = [];
    const done = await cancelJob(pid, ctxOf(box), { kill: (to, signal) => { sent.push([to, signal]); }, lookBefore: () => "gone" });
    assert.deepEqual([done.exit, done.end, done.line, sent], [0, "ended", `cancel: "shop-api: lint", pid ${pid}, already ended; nothing to cancel`, []]);
    assert.deepEqual(files(box, "cancel"), []);
    await plainStop(box, waiter);
});

test("cancel: a running job that took the TERM as a cancel stays cancelled after cancel exits 1 and a later TERM", async () => {
    const box = sandbox({ limits: { killGraceMs: 1500 } }), pidFile = join(box.work, "job.pid");
    const script = `process.on("SIGTERM", () => {}); ${savePid(pidFile)}`;
    const run = start(box, ["run", "--label", "shop-api: e2e", "--", NODE, "-e", script]);
    await until(() => existsSync(pidFile));
    const job = pidIn(pidFile);
    let clock = Date.now();
    const done = await cancelJob(run.child.pid, ctxOf(box), {
        now: () => clock, sleep: async (ms) => { await new Promise((wake) => setTimeout(wake, 5)); clock += ms * 20; },
    });
    assert.deepEqual([done.exit, done.end], [1, "failed"], done.line);
    assert.deepEqual(files(box, "cancel"), []);
    run.child.kill("SIGTERM");
    const result = await run.done;
    assert.equal(result.code, 8, result.stderr);
    await until(() => ended(job), 10_000);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit]), [["cancelled", 8]]);
});

test("cancel: only requests named for a pid that no longer runs are dropped, unread; any other file is left alone", async () => {
    const box = sandbox(), folder = join(box.home, "cancel");
    const stranger = track(spawn(NODE, ["-e", FOREVER], { stdio: "ignore" }));
    const dead = spawn(NODE, ["-e", "0"], { stdio: "ignore" });
    await new Promise((done) => dead.on("close", done));
    mkdirSync(folder, { recursive: true });
    // Named for a pid that has ended: dropped, even though what it holds names a live process.
    writeFileSync(join(folder, `${dead.pid}.json`), J({ pid: stranger.pid, born: Date.now(), at: Date.now() }));
    // Named for a live pid: never read, so even a file that cannot be read stays, as does a write still in progress.
    writeFileSync(join(folder, `${stranger.pid}.json`), "{ not json");
    writeFileSync(join(folder, `${dead.pid}.json.tmp-${dead.pid}`), "{");
    const waiter = await waiterIn(box);
    assert.equal((await cli(box, ["cancel", String(waiter.child.pid)])).code, 0);
    assert.equal((await waiter.done).code, 8);
    assert.deepEqual(readdirSync(folder).sort(), [`${dead.pid}.json.tmp-${dead.pid}`, `${stranger.pid}.json`].sort());
    stranger.kill("SIGKILL");
});

test("cancel: a temporary file a killed cancel left in the cancel folder is removed once it is a minute old", async () => {
    const box = sandbox(), folder = join(box.home, "cancel");
    mkdirSync(folder, { recursive: true });
    // Left by a cancel killed between its write and its rename, ten minutes ago: removed.
    const left = join(folder, "4242.json.tmp-4343");
    writeFileSync(left, "{");
    const tenMinutesAgo = (Date.now() - 10 * 60_000) / 1000;
    utimesSync(left, tenMinutesAgo, tenMinutesAgo);
    // Written just now, so a write still in progress: it stays.
    writeFileSync(join(folder, "4444.json.tmp-4545"), "{");
    const waiter = await waiterIn(box);
    assert.equal((await cli(box, ["cancel", String(waiter.child.pid)])).code, 0);
    assert.equal((await waiter.done).code, 8);
    assert.deepEqual(readdirSync(folder), ["4444.json.tmp-4545"]);
});
