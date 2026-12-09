// `dotime-queue cancel <pid>`, end to end through the real cli.mjs: a waiting job leaves the line, a running job is
// stopped the way the run limit stops it and frees its slot, and a parent takes its nested runs with it. Each test
// has a state folder of its own with a short kill grace.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CANCEL_EXIT } from "./exit-codes.mjs";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ended, FOREVER, pidIn, savePid, until } from "./testkit.mjs";
import { CLI, cli, dirs, files, J, journal, NODE, sandbox, start, statusOf } from "./cancel.testkit.mjs";

const { takeSlot } = await import("./slots.mjs");
const { failStop } = await import("./failstop.mjs");
const { flakyChecks } = await import("./flaky.mjs");
const { reasonsReport } = await import("./reasons.mjs");
const { summarize } = await import("./journal.mjs");
const { DEFAULTS } = await import("./settings.mjs");

const ASKED = "as dotime-queue cancel asked; journalled as cancelled and not as failed";

/** A job script that writes its pid to file and runs until the file named by release exists, then exits 0. */
const untilReleased = (pidFile, release) => `require("node:fs").writeFileSync(${J(pidFile)}, String(process.pid)); `
    + `const t = setInterval(() => { if (require("node:fs").existsSync(${J(release)})) { clearInterval(t); process.exit(0); } }, 20);`;
/** The pid of the nested run with this label, from a status line that also matches more, once status shows one. */
async function nestedPid(box, label, more = "") {
    const line = new RegExp(`\\n {2}nested "${label}": pid (\\d+), ${more}`);
    let pid = null;
    await until(async () => { pid = line.exec(await statusOf(box))?.[1] ?? null; return pid !== null; });
    return Number(pid);
}

test(`cancel: a waiting job leaves the line at once with exit ${CANCEL_EXIT}, a cancelled: line and a cancelled journal line`, async () => {
    const box = sandbox();
    takeSlot(process.pid, "docs-site: build", 1, {}, dirs(box));
    const waiter = start(box, ["run", "--label", "shop-api: lint", "--", NODE, "-e", "console.log('started')"]);
    await until(() => waiter.seen.stderr.includes("in line"));
    assert.match(await statusOf(box), new RegExp(`waiting 1 "shop-api: lint": pid ${waiter.child.pid}, `));
    const cancelled = await cli(box, ["cancel", String(waiter.child.pid)]);
    assert.equal(cancelled.code, 0, cancelled.stderr);
    assert.equal(cancelled.stdout, `cancelled: "shop-api: lint", pid ${waiter.child.pid}, was waiting in line; it has left the line\n`);
    const result = await waiter.done;
    assert.deepEqual([result.code, result.stdout], [CANCEL_EXIT, ""]);
    assert.equal(result.stderr.endsWith(`\ndotime-queue: cancelled: exit ${CANCEL_EXIT}, "shop-api: lint" left the line after 0 min waited, ${ASKED}\n`), true);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit, typeof line.cancelledAt]), [["cancelled", CANCEL_EXIT, "string"]]);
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
    assert.equal(ran.code, CANCEL_EXIT);
    assert.equal(ran.stderr, `dotime-queue: cancelled: exit ${CANCEL_EXIT}, stopped after 0 min run, ${ASKED}\n`);
    await until(() => ended(job), 10_000);
    assert.equal((await second.done).code, 0);
    const rows = journal(box).map((line) => [line.label, line.outcome, line.exit, line.reason ?? null]);
    assert.deepEqual(rows, [["shop-api: e2e", "cancelled", CANCEL_EXIT, null], ["docs-site: lint", "ran", 0, null]]);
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
    assert.equal((await run.done).code, CANCEL_EXIT);
    await until(() => ended(job), 10_000);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit, line.stopFailed ?? null]), [["cancelled", CANCEL_EXIT, null]]);
});

test("cancel: cancelling a parent stops the nested runs inside it with it", async () => {
    const box = sandbox(), pidFile = join(box.work, "inner.pid");
    const inner = [NODE, CLI, "run", "--label", "docs-site: unit tests", "--", NODE, "-e", savePid(pidFile)];
    const outer = start(box, ["run", "--label", "docs-site: test suite", "--", ...inner]);
    await until(() => existsSync(pidFile));
    const innerJob = pidIn(pidFile);
    await until(async () => /\n {2}nested "docs-site: unit tests": pid \d+, .*no slot of its own\n/.test(await statusOf(box)));
    assert.equal((await cli(box, ["cancel", String(outer.child.pid)])).code, 0);
    assert.equal((await outer.done).code, CANCEL_EXIT);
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
        assert.equal((await run.done).code, CANCEL_EXIT);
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

test(`cancel: a nested run cancelled by its own pid while it runs exits ${CANCEL_EXIT}, and its parent's command decides the rest`, async () => {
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
    assert.equal(result.code, CANCEL_EXIT);
    assert.match(result.stderr, new RegExp(`dotime-queue: cancelled: exit ${CANCEL_EXIT}, stopped after 0 min run, ${ASKED}\\n`));
    const rows = journal(box).map((line) => [line.label, line.outcome, line.exit, line.nested ?? false]);
    assert.deepEqual(rows[0], ["docs-site: unit tests", "cancelled", CANCEL_EXIT, true]);
    assert.deepEqual(rows.slice(1).map((r) => [r[0], r[1] === "cancelled", r[2], r[3]]), [["docs-site: test suite", false, CANCEL_EXIT, false]]);
    assert.deepEqual(files(box, "cancel"), []);
});

test(`cancel: a nested run cancelled while it waits for a nested place leaves the wait with exit ${CANCEL_EXIT}; the other runs on`, async () => {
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
    assert.equal(readFileSync(second, "utf8"), `${CANCEL_EXIT}`);
    assert.match(outer.seen.stderr,
        new RegExp(String.raw`dotime-queue: cancelled: exit ${CANCEL_EXIT}, "docs-site: lint" left the wait for a nested place after 0 min waited, `));
    assert.equal(ended(firstJob), false, "the nested run that holds the place runs on");
    assert.deepEqual(journal(box).map((line) => [line.label, line.outcome, line.exit, line.nested ?? false]),
        [["docs-site: lint", "cancelled", CANCEL_EXIT, true]]);
    assert.equal((await cli(box, ["cancel", String(outer.child.pid)])).code, 0);
    assert.equal((await outer.done).code, CANCEL_EXIT);
    await until(() => ended(firstJob), 10_000);
});
