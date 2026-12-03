// runCommand with a clock moved by hand: the run limit and its stop, the timers cancelled at the end, --priority,
// the long-run notice, and signals while the job waits or its commit is read.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { ended, pidIn, readNotices, savePid, until, withChild } from "./testkit.mjs";
import { journal, makeDeps, nestedBox, nestedDeps, nestedNotes, NODE, sandbox, settle, slots, untilFile } from "./run.testkit.mjs";

const { EXIT, runCommand } = await import("./run.mjs");
const { alive } = await import("./proctree.mjs");
const { takeSlot } = await import("./slots.mjs");
const { gitState } = await import("./git.mjs");

const count = (lines, part) => lines.filter((line) => line.includes(part)).length;

test("run: exit 124 at the run limit stops the whole process group", async () => {
    const box = sandbox(), pidFile = join(box.work, "child.pid"), d = makeDeps(box);
    const run = settle(runCommand(["run", "--label", "shop-api: e2e", "--max-run", "3", "--", NODE, "-e", withChild(pidFile)], box.ctx, d.deps));
    await until(() => existsSync(pidFile));
    const jobChild = pidIn(pidFile);
    assert.deepEqual(d.clock.advanceTo(2), [], "minute 2 is reached and nothing is due");
    assert.deepEqual([run.done, alive(jobChild)], [false, true]);
    assert.deepEqual(d.clock.advanceTo(3), [3]);
    assert.equal(await run.result, 124);
    assert.equal(d.said.includes('run limit: stopping "shop-api: e2e", KILL follows TERM after 0.25 s; '
        + "ran 3 min against a limit of 3 min, set by the --max-run flag"), true);
    assert.equal(d.said.some((line) => line.startsWith("timed out: exit 124, stopped after 3 min; hint: ")), true);
    await until(() => ended(jobChild), 10_000);
    assert.deepEqual([journal(box).map((line) => [line.outcome, line.exit]), slots(box)], [[["timed-out", 124]], []]);
    assert.deepEqual(journal(box)[0].reason, { class: "run-limit" });
});

test("run: a run-limit stop whose KILL is refused is reported and journalled as a failed stop", async () => {
    const box = sandbox(), pidFile = join(box.work, "job.pid"), timers = [];
    const refuse = (pid, signal) => {
        if (signal === 0) return process.kill(pid, 0);
        throw Object.assign(new Error("not permitted"), { code: "EPERM" });
    };
    const d = makeDeps(box, { later: (ms, fn) => { timers.push({ ms, fn }); return () => {}; }, kill: refuse });
    const args = ["run", "--label", "shop-api: e2e", "--max-run", "2", "--", NODE, "-e", savePid(pidFile)];
    const run = settle(runCommand(args, box.ctx, d.deps));
    await until(() => existsSync(pidFile));
    const job = pidIn(pidFile);
    assert.deepEqual(d.clock.advanceTo(2), [2]);
    assert.deepEqual(timers.map((t) => t.ms), [250, 5250], "the KILL after the grace, then the backstop");
    timers[0].fn();
    assert.equal(alive(job), true);
    timers[1].fn();
    assert.equal(await run.result, 124);
    const refused = /^KILL refused for group \d+ \(EPERM\), pid \d+ \(EPERM\)/;
    const said = d.said.find((line) => line.startsWith("timed out: "));
    assert.equal(said.startsWith("timed out: exit 124, stop failed after 2 min, KILL refused for group "), true, said);
    const [line] = journal(box);
    assert.deepEqual([line.outcome, line.exit, refused.test(line.stopFailed)], ["timed-out", 124, true]);
    process.kill(job, "SIGKILL");
    await until(() => !alive(job), 3000);
});

test("run: at the end every timer is cancelled: the warning, the long-run notice, the KILL and the backstop", async () => {
    const box = sandbox({ limits: { longRunUnmeasuredMin: 3 } }), pidFile = join(box.work, "job.pid"), short = [];
    const later = (ms, fn) => {
        const timer = { ms, fn, cancelled: false };
        short.push(timer);
        return () => { timer.cancelled = true; };
    };
    const d = makeDeps(box, { later });
    const args = ["run", "--priority", "--label", "shop-api: e2e", "--max-run", "2", "--", NODE, "-e", savePid(pidFile)];
    const run = settle(runCommand(args, box.ctx, d.deps));
    await until(() => existsSync(pidFile));
    assert.deepEqual(d.clock.pending, [2, 3, 4], "the warning, the long-run notice and the stop");
    assert.deepEqual(d.clock.advanceTo(2), [2]);
    process.kill(pidIn(pidFile), "SIGKILL");
    assert.equal(await run.result, 1, "the job ended by itself before its stop");
    assert.deepEqual([d.clock.pending, short], [[], []], "no timer is left once the job has ended");
    const box2 = sandbox(), pidFile2 = join(box2.work, "job.pid"), short2 = [];
    const later2 = (ms, fn) => {
        const timer = { ms, fn, cancelled: false };
        short2.push(timer);
        return () => { timer.cancelled = true; };
    };
    const d2 = makeDeps(box2, { later: later2 });
    const args2 = ["run", "--label", "shop-api: e2e", "--max-run", "2", "--", NODE, "-e", savePid(pidFile2)];
    const run2 = settle(runCommand(args2, box2.ctx, d2.deps));
    await until(() => existsSync(pidFile2));
    assert.deepEqual(d2.clock.advanceTo(2), [2]);
    assert.equal(await run2.result, 124);
    assert.deepEqual(short2.map((t) => [t.ms, t.cancelled]), [[250, true], [5250, true]],
        "the KILL after the grace and the backstop are cancelled once the job ended by its TERM");
});

test("run: with --priority the limit only warns, and the stop comes at double the limit", async () => {
    const box = sandbox(), pidFile = join(box.work, "job.pid"), d = makeDeps(box);
    const run = settle(runCommand(
        ["run", "--priority", "--label", "mobile-app: store upload", "--max-run", "4", "--", NODE, "-e", savePid(pidFile)],
        box.ctx,
        d.deps,
    ));
    await until(() => existsSync(pidFile));
    const job = pidIn(pidFile);
    assert.deepEqual([slots(box)[0].priority, slots(box)[0].limitMin, slots(box)[0].killMin], [true, 4, 8]);
    assert.deepEqual(d.clock.advanceTo(4), [4]);
    assert.deepEqual(d.clock.advanceTo(7), [], "minute 7 is reached and nothing is due");
    assert.deepEqual([run.done, alive(job), slots(box).length], [false, true, 1]);
    assert.deepEqual(d.said, ['priority warning: hard stop at 8 min, the 4 min limit (set by the --max-run flag) was passed by "mobile-app: store upload"']);
    assert.deepEqual(d.clock.advanceTo(8), [8]);
    assert.equal(await run.result, 124);
    assert.equal(d.said.some((line) => line.includes('run limit: stopping "mobile-app: store upload"')
        && line.includes("ran 8 min against a limit of 4 min")), true);
    await until(() => !alive(job), 3000);
    const [line] = journal(box);
    assert.deepEqual([line.outcome, line.priority, typeof line.warnedAt], ["timed-out", true, "string"]);
});

test("run: the long-run notice fires once", async () => {
    const box = sandbox({ limits: { longRunUnmeasuredMin: 20 } }), release = join(box.work, "release"), d = makeDeps(box);
    const run = settle(runCommand(["run", "--label", "docs-site: build", "--max-run", "50", "--", NODE, "-e", untilFile(release)], box.ctx, d.deps));
    await until(() => slots(box)[0]?.pgid);
    assert.deepEqual(d.clock.advanceTo(19), []);
    assert.equal(existsSync(box.ctx.files.notifyLog), false);
    assert.deepEqual(d.clock.advanceTo(20), [20]);
    for (const minutes of [21, 35, 49]) assert.deepEqual(d.clock.advanceTo(minutes), [], `minute ${minutes}`);
    writeFileSync(release, "");
    assert.equal(await run.result, 0);
    assert.equal(count(d.said, "long run:"), 1);
    assert.equal(d.said.some((line) => line.startsWith('long run: "docs-site: build" of project docs-site, pid ')), true);
    const logged = readFileSync(box.ctx.files.notifyLog, "utf8").split("\n").filter(Boolean);
    assert.deepEqual(logged.map((line) => line.split("\t")[1]), ["dotime: job running long"]);
    const stored = Object.values(readNotices(box.ctx.files.notices));
    assert.deepEqual(stored.map((entry) => [entry.type, entry.label, entry.waiting]), [["long-run", "docs-site: build", []]]);
    assert.equal(typeof journal(box)[0].longRunAt, "string");
});

test("run: a signal while waiting comes back as exit 130 through the return value, with the line cleaned up", async () => {
    const box = sandbox({ slots: 1 }), d = makeDeps(box, { spawn: assert.fail });
    takeSlot(process.pid, "docs-site: build", 1, {}, box.ctx.files);
    const run = settle(runCommand(["run", "--label", "shop-api: lint", "--", NODE, "-e", "console.log('started')"], box.ctx, d.deps));
    await until(() => d.said.some((line) => line.startsWith("in line")));
    d.signals.emit("SIGINT");
    assert.equal(await run.result, EXIT.left);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit, line.signal, line.waitBy]), [["left", 130, "SIGINT", {}]]);
    assert.deepEqual([readdirSync(join(box.home, "line")), d.signals.eventNames()], [[], []]);
});

/** A stand-in for how a process takes a signal: with no listener the process ends at once, as Node's default does,
 *  and with one the listeners present when the code running now has finished receive it, as a real signal is
 *  delivered between steps of the event loop. */
function signalStandIn() {
    const signals = new EventEmitter();
    signals.endedBy = null;
    signals.arrive = (signal) => {
        if (signals.listenerCount(signal) === 0) signals.endedBy = signal;
        else setImmediate(() => signals.emit(signal));
    };
    return signals;
}

test("run: a signal while the commit is read for a job that just got its slot stops the job and frees the slot", async () => {
    const box = sandbox(), signals = signalStandIn();
    let reads = 0;
    const slowGit = (cwd) => {
        if (++reads === 2) signals.arrive("SIGINT");
        return gitState(cwd);
    };
    const d = makeDeps(box, { gitState: slowGit, signals });
    const args = ["run", "--label", "docs-site: build", "--", NODE, "-e", "setTimeout(() => {}, 1500)"];
    const code = await runCommand(args, box.ctx, d.deps);
    assert.equal(signals.endedBy, null, "the signal found no listener and would have ended the process");
    assert.equal(code, 1);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit, line.signal]), [["stopped", 1, "SIGINT"]]);
    assert.deepEqual([slots(box), readdirSync(join(box.home, "line")), signals.eventNames()], [[], [], []]);
});

test("run: a signal while the commit is read for a nested job stops the job and removes its note", async () => {
    const box = nestedBox(), signals = signalStandIn();
    let reads = 0, notesThen = null;
    const slowGit = (cwd) => {
        if (++reads === 2) {
            notesThen = nestedNotes(box).length;
            signals.arrive("SIGINT");
        }
        return gitState(cwd);
    };
    const d = nestedDeps(box, { gitState: slowGit, signals });
    const args = ["run", "--label", "docs-site: unit tests", "--", NODE, "-e", "setTimeout(() => {}, 1500)"];
    const code = await runCommand(args, box.ctx, d.deps);
    assert.equal(notesThen, 1, "the signal came after the nested run was noted");
    assert.equal(signals.endedBy, null, "the signal found no listener and would have ended the process");
    assert.equal(code, 1);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit, line.signal, line.nested]), [["stopped", 1, "SIGINT", true]]);
    assert.deepEqual([nestedNotes(box), signals.eventNames()], [[], []]);
    assert.deepEqual(slots(box).map((slot) => slot.pid), [process.ppid], "the outer job keeps its slot");
});
