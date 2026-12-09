// Cancel against a moving target: a run that vanishes or a process list that cannot be read around the TERM, and
// the request files that cancel leaves or removes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CANCEL_EXIT } from "./exit-codes.mjs";
import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { ended, FOREVER, pidIn, savePid, track, until } from "./testkit.mjs";
import { cli, dirs, files, J, journal, NODE, sandbox, start } from "./cancel.testkit.mjs";

const { takeSlot } = await import("./slots.mjs");
const { loadSettings, paths } = await import("./settings.mjs");
const { cancelJob, lookAt } = await import("./cancel.mjs");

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
    assert.equal(result.code, CANCEL_EXIT, result.stderr);
    await until(() => ended(job), 10_000);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit]), [["cancelled", CANCEL_EXIT]]);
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
    assert.equal((await waiter.done).code, CANCEL_EXIT);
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
    assert.equal((await waiter.done).code, CANCEL_EXIT);
    assert.deepEqual(readdirSync(folder), ["4444.json.tmp-4545"]);
});
