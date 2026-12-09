// runJob: exit codes, signals and cancel requests passed on to the job, and a wrapper that never finds its process
// group or finds it broken.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CANCEL_EXIT } from "./exit-codes.mjs";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { ended, fastClock, pidIn, savePid, track, until } from "./testkit.mjs";
import { journal, makeDeps, NODE, NOW, sandbox, settle, slots } from "./run.testkit.mjs";

const { EXIT, journalWriter, runCommand, runJob } = await import("./run.mjs");
const { GROUP_FILE, lateGroupText } = await import("./job-wrapper.mjs");
const { tempName } = await import("./files.mjs");
const { alive } = await import("./proctree.mjs");
const { OWNER, takeSlot } = await import("./slots.mjs");
const { afterMs } = await import("./timer.mjs");

// ---- runJob ----

function startJob(box, cmd, fields = {}) {
    const d = makeDeps(box, fields.deps);
    const slot = takeSlot(process.pid, "docs-site: build", 1, {}, box.ctx.files);
    const writer = journalWriter({
        label: "docs-site: build", folder: "docs-site", cwd: box.work, priority: false, queuedAt: Date.now(),
        command: cmd.join(" "), details: { kind: "build" }, file: box.ctx.files.journal, now: Date.now,
    });
    const limit = { limitMin: 30, killMin: 30, longRunMin: 20, notifyLongRun: false, basis: "the default" };
    const job = {
        pid: process.pid, label: "docs-site: build", project: "docs-site", cwd: box.work, cmd, priority: false, kind: "build",
        limit, waitFrom: Date.now(), ...box.ctx, journal: writer, ...(fields.cancelAsked ? { cancelAsked: fields.cancelAsked } : {}),
    };
    return { ...d, slot, run: settle(runJob(job, slot, d.deps)) };
}

test("runJob: passes the job's exit code on, journals the run and frees the slot", async () => {
    const box = sandbox(), job = startJob(box, [NODE, "-e", "process.exit(4)"]);
    assert.equal(await job.run.result, 4);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit, line.kind, typeof line.startedAt]), [["ran", 4, "build", "string"]]);
    assert.deepEqual([slots(box), job.clock.pending, job.signals.eventNames()], [[], [], []]);
});

test("runJob: a signal on the watched process goes on to the job, and the run is journalled as stopped", async () => {
    const box = sandbox(), pidFile = join(box.work, "job.pid"), job = startJob(box, [NODE, "-e", savePid(pidFile)]);
    await until(() => existsSync(pidFile));
    const pid = pidIn(pidFile);
    job.signals.emit("SIGTERM");
    assert.equal(await job.run.result, 1);
    await until(() => !alive(pid), 3000);
    const [line] = journal(box);
    assert.deepEqual([line.outcome, line.signal, typeof line.stoppedAt], ["stopped", "SIGTERM", "string"]);
    assert.deepEqual(job.said, ["stopped: signal SIGTERM, 0 min run, journalled as stopped and not as failed"]);
});

test(`runJob: a TERM with a cancel request takes the run-limit stop: TERM, KILL after the grace, the backstop, exit ${CANCEL_EXIT}`, async () => {
    const box = sandbox(), pidFile = join(box.work, "job.pid"), timers = [];
    const later = (ms, fn) => { timers.push(ms); return afterMs(ms, fn); };
    const job = startJob(box, [NODE, "-e", savePid(pidFile)], { deps: { later }, cancelAsked: () => NOW });
    await until(() => existsSync(pidFile));
    job.signals.emit("SIGTERM");
    assert.equal(await job.run.result, EXIT.cancelled);
    await until(() => !alive(pidIn(pidFile)), 3000);
    assert.deepEqual(timers, [250, 5250], "the same KILL after the grace and backstop as at the run limit");
    assert.deepEqual(job.clock.advanceTo(30), [], "the run limit is cancelled with the rest");
    const [line] = journal(box);
    assert.deepEqual([line.outcome, line.exit, line.cancelledAt], ["cancelled", CANCEL_EXIT, new Date(NOW).toISOString()]);
    assert.deepEqual([line.reason, line.signal], [undefined, undefined], "no failure reason and no stop signal");
    const said = `cancelled: exit ${CANCEL_EXIT}, stopped after 0 min run, as dotime-queue cancel asked; journalled as cancelled and not as failed`;
    assert.deepEqual(job.said, [said]);
    assert.deepEqual([slots(box), job.signals.eventNames()], [[], []]);
});

test("run: a cancel request left by an earlier process with this pid and another start keeps a TERM a plain stop", async () => {
    const box = sandbox(), pidFile = join(box.work, "job.pid"), d = makeDeps(box);
    mkdirSync(box.ctx.files.cancels, { recursive: true });
    const stale = join(box.ctx.files.cancels, `${process.pid}.json`);
    writeFileSync(stale, JSON.stringify({ pid: process.pid, born: OWNER.born - 60_000, at: NOW }));
    const run = settle(runCommand(["run", "--label", "docs-site: build", "--", NODE, "-e", savePid(pidFile)], box.ctx, d.deps));
    await until(() => existsSync(pidFile));
    d.signals.emit("SIGTERM");
    assert.equal(await run.result, 1);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.signal]), [["stopped", "SIGTERM"]]);
    assert.equal(existsSync(stale), true, "a request that is not this process's own is left alone");
});

test("runJob: a cancel that comes after the run limit has begun its stop leaves it a run-limit stop", async () => {
    const box = sandbox(), pidFile = join(box.work, "job.pid");
    const job = startJob(box, [NODE, "-e", savePid(pidFile)], { cancelAsked: () => NOW });
    await until(() => existsSync(pidFile));
    assert.deepEqual(job.clock.advanceTo(30), [30]);
    job.signals.emit("SIGTERM");
    assert.equal(await job.run.result, EXIT.timedOut);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit]), [["timed-out", 124]]);
});

test("runJob: a command that cannot start ends with 127 and is journalled as could-not-start", async () => {
    const box = sandbox(), job = startJob(box, ["dotime-command-that-is-not-installed"]);
    assert.equal(await job.run.result, EXIT.noStart);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit]), [["could-not-start", 127]]);
    assert.equal(job.said[0].startsWith("start failed: exit 127, "), true);
});

// A real 30 seconds must never pass in these tests: the wrapper's clock is sped up, or the job ends before any wait.
const NO_REAL_WAIT_MS = 10_000;

test("runJob: a wrapper that never finds its process group in the file it was given starts no command: exit 127, with the reason", async () => {
    const box = sandbox(), ran = join(box.work, "ran"), other = join(box.work, "slot-9.json");
    writeFileSync(other, JSON.stringify({ pid: process.pid, label: "docs-site: build" }));
    // The wrapper is pointed at a file that never names its group, and its clock runs a thousand times as fast, so
    // its wait for the note ends in a moment.
    const spawnJob = (program, args, options) => track(spawn(program, [...fastClock(), ...args], {
        ...options, env: { ...options.env, [GROUP_FILE]: other }, stdio: ["ignore", "ignore", "ignore", "pipe"],
    }), { group: true });
    const script = `require("node:fs").writeFileSync(${JSON.stringify(ran)}, "ran")`;
    const from = Date.now(), job = startJob(box, [NODE, "-e", script], { deps: { spawn: spawnJob } });
    assert.equal(await job.run.result, EXIT.noStart);
    assert.ok(Date.now() - from < NO_REAL_WAIT_MS, "the wait ran on the real clock");
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit]), [["could-not-start", 127]]);
    assert.deepEqual(job.said, [`start failed: exit 127, ${lateGroupText(process.pid, "slot-9.json")}`]);
    assert.equal(existsSync(ran), false, "the command ran without its process group in the file");
    assert.deepEqual([slots(box), job.clock.pending, job.signals.eventNames()], [[], [], []]);
});

// What breaks the note of the job's process group, once the wrapper has been started.
const BROKEN_NOTES = {
    "a slot file that is gone": (slotFile) => rmSync(slotFile),
    // A folder in the place of the temporary file makes the write fail, as a full disk does; the slot file stays.
    "a slot file that cannot be written": (slotFile) => mkdirSync(tempName(slotFile)),
};
for (const [what, breakNote] of Object.entries(BROKEN_NOTES)) {
    test(`runJob: ${what} when the process group is noted ends the job at once: exit 127, the wrapper stopped, the slot freed`, async () => {
        const box = sandbox(), ran = join(box.work, "ran");
        let wrapper = null;
        const spawnJob = (program, args, options) => {
            wrapper = track(spawn(program, args, { ...options, stdio: ["ignore", "ignore", "ignore", "pipe"] }), { group: true });
            breakNote(join(box.home, "slots", "slot-0.json"));
            return wrapper;
        };
        const script = `require("node:fs").writeFileSync(${JSON.stringify(ran)}, "ran")`;
        const from = Date.now(), job = startJob(box, [NODE, "-e", script], { deps: { spawn: spawnJob } });
        assert.equal(await job.run.result, EXIT.noStart);
        assert.ok(Date.now() - from < NO_REAL_WAIT_MS, "the job was held until the wrapper gave up by itself");
        assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit]), [["could-not-start", 127]]);
        assert.deepEqual(job.said, ["start failed: exit 127, the job's process group could not be noted in slot-0.json: "
            + "the file is gone, held by another process or could not be written; the command was not started"]);
        assert.equal(ended(wrapper.pid), true, "the wrapper still waits for the note");
        assert.equal(existsSync(ran), false, "the command ran without its process group in the slot");
        assert.deepEqual([slots(box), job.clock.pending, job.signals.eventNames()], [[], [], []]);
    });
}

test("runJob: the job finds the marker of its slot in DOTIME_JOB and DOTIME_PARENT, for a run of the queue inside it", async () => {
    const box = sandbox(), seen = join(box.work, "marker");
    const script = `const e = process.env; require("node:fs").writeFileSync(${JSON.stringify(seen)}, e.DOTIME_JOB + " " + e.DOTIME_PARENT)`;
    const job = startJob(box, [NODE, "-e", script]);
    assert.equal(await job.run.result, 0);
    assert.equal(readFileSync(seen, "utf8"), "slot-0 slot-0");
});
