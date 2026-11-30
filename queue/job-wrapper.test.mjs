// How the wrapper ends after its job, when it decides the queue process is gone, and what it reports after a failure.
// Most functions are pure; some tests start the real wrapper, with pipes or a file as its stdout and stderr.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { constants as osConstants } from "node:os";
import { fileURLToPath } from "node:url";
import { closeSync, existsSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanEnv, clockSeen, ended, fastClock, FOREVER, isolateProcess, pidIn, tempDir, track, until } from "./testkit.mjs";

const HOME = isolateProcess("job-wrapper");
const {
    exitPlan, groupOnlyStop, killRemembered, NO_START_EXIT, queueGone, readStartFailure, rememberPids, startFailureLine, wrapperEnd,
} = await import("./job-wrapper.mjs");
const WRAPPER = fileURLToPath(new URL("./job-wrapper.mjs", import.meta.url));

test("exitPlan: a job that exited by itself passes its code on", () => {
    assert.deepEqual(exitPlan({ code: 0, signal: null }), { exit: 0 });
    assert.deepEqual(exitPlan({ code: 4, signal: null }), { exit: 4 });
    assert.deepEqual(exitPlan({ code: null, signal: null }), { exit: 0 });
});

test("exitPlan: a job ended by a signal makes the wrapper die by the same signal", () => {
    for (const signal of ["SIGTERM", "SIGINT", "SIGKILL", "SIGPIPE"]) {
        assert.deepEqual(exitPlan({ code: null, signal }), { reraise: signal, orExit: 128 + osConstants.signals[signal] }, signal);
    }
});

test("exitPlan: SIGUSR1 is never raised again and ends with the code a shell gives", () => {
    assert.deepEqual(exitPlan({ code: null, signal: "SIGUSR1" }), { exit: 128 + osConstants.signals.SIGUSR1 });
});

test("queueGone: true once the queue process is no longer the parent or no longer alive", () => {
    assert.equal(queueGone({ ppid: 4100, queuePid: 4100, isAlive: () => true }), false);
    assert.equal(queueGone({ ppid: 1, queuePid: 4100, isAlive: () => true }), true);
    assert.equal(queueGone({ ppid: 4100, queuePid: 4100, isAlive: () => false }), true);
});

test("startFailureLine: one JSON line that names what went wrong", () => {
    assert.deepEqual(JSON.parse(startFailureLine("spawn sample-tool ENOENT")), { startFailed: "spawn sample-tool ENOENT" });
    assert.equal(startFailureLine("x").endsWith("\n"), true);
});

test("readStartFailure: reads back what the writer sent, and nothing from other text", () => {
    assert.equal(readStartFailure(startFailureLine("spawn sample-tool EACCES")), "spawn sample-tool EACCES");
    assert.equal(readStartFailure(`not json\n{"other":1}\n${startFailureLine("spawn sample-tool ENOENT")}`), "spawn sample-tool ENOENT");
    assert.equal(readStartFailure(startFailureLine("spawn sample-tool ENOENT").slice(0, 20)), null);
    for (const text of ["", "\n", "garbage", '{"startFailed": 3}', "null"]) assert.equal(readStartFailure(text), null, text);
});

const fakeWrapper = () => ({ child: new EventEmitter(), report: new PassThrough() });

test("wrapperEnd: resolves with the exit and the whole report once the report has ended", async () => {
    const { child, report } = fakeWrapper(), done = wrapperEnd(child, report, 5000);
    report.write("{\"startFailed\":");
    child.emit("exit", NO_START_EXIT, null);
    report.end('"spawn sample-tool ENOENT"}\n');
    assert.deepEqual(await done, { code: NO_START_EXIT, signal: null, report: startFailureLine("spawn sample-tool ENOENT") });
});

test("wrapperEnd: a report that never ends delays the result by the drain time only", async () => {
    const { child, report } = fakeWrapper(), began = Date.now(), done = wrapperEnd(child, report, 60);
    child.emit("exit", 0, null);
    assert.deepEqual(await done, { code: 0, signal: null, report: "" });
    assert.equal(Date.now() - began < 1000, true);
    assert.equal(report.destroyed, true);
});

test("wrapperEnd: an error on the report stream ends the wait and is not thrown", async () => {
    const { child, report } = fakeWrapper(), done = wrapperEnd(child, report, 5000);
    child.emit("exit", null, "SIGTERM");
    report.destroy(new Error("sample socket error"));
    assert.deepEqual(await done, { code: null, signal: "SIGTERM", report: "" });
});

test("wrapper: a command that cannot start is reported on descriptor 3 and ends with exit 127", async () => {
    const child = track(spawn(process.execPath, [WRAPPER, String(process.pid), "dotime-command-that-is-not-installed"], {
        env: cleanEnv(HOME),
        stdio: ["ignore", "pipe", "pipe", "pipe"],
    }));
    let report = "", stderr = "";
    child.stdio[3].on("data", (text) => { report += text; });
    child.stderr.on("data", (text) => { stderr += text; });
    const code = await new Promise((resolve) => child.on("close", resolve));
    assert.deepEqual([code, stderr], [NO_START_EXIT, ""]);
    assert.equal(JSON.parse(report).startFailed.includes("ENOENT"), true);
});

// ---- the command starts only once the job's slot names its process group ----

const { GROUP_FILE, GROUP_WAIT_MS, groupNoted, lateGroupText, waitForGroup } = await import("./job-wrapper.mjs");

test("groupNoted: only a file that names the queue process as holder and the job's process group", () => {
    const noted = (held) => groupNoted("/state/slots/slot-0.json", { queuePid: 5100, pgid: 5101, read: () => held });
    assert.equal(noted({ pid: 5100, pgid: 5101 }), true);
    assert.equal(noted({ pid: 5100 }), false, "the group is not noted yet");
    assert.equal(noted({ pid: 5100, pgid: 5201 }), false, "the group of another job");
    assert.equal(noted({ pid: 5200, pgid: 5101 }), false, "held by another queue process");
    assert.equal(noted(null), false, "no file");
});

/** A clock and a timer for waitForGroup() that move only when it waits; looks counts the times it looked, each of
 *  which reads the clock once, after the one reading at the start. */
function groupWait({ notedFrom = Infinity, goneFrom = Infinity, limitMs = 100 } = {}) {
    let t = 0, readings = 0;
    const waiting = waitForGroup({
        noted: () => t >= notedFrom, gone: () => t >= goneFrom, limitMs, everyMs: 10,
        now: () => { readings++; return t; }, later: (fn, ms) => { t += ms; fn(); },
    });
    return waiting.then((how) => ({ how, looks: readings - 1, waited: t }));
}

test("waitForGroup: noted at the first look without a wait, later after a wait, gone once the queue process is", async () => {
    assert.deepEqual(await groupWait({ notedFrom: 0 }), { how: "noted", looks: 1, waited: 0 });
    assert.deepEqual(await groupWait({ notedFrom: 30 }), { how: "noted", looks: 4, waited: 30 });
    assert.deepEqual(await groupWait({ goneFrom: 20 }), { how: "gone", looks: 3, waited: 20 });
});

test("waitForGroup: a note counts only while the queue process that wrote it is still there", async () => {
    assert.deepEqual(await groupWait({ notedFrom: 0, goneFrom: 0 }), { how: "gone", looks: 1, waited: 0 }, "gone before the first look");
    assert.deepEqual(await groupWait({ notedFrom: 20, goneFrom: 20 }), { how: "gone", looks: 3, waited: 20 });
    assert.deepEqual(await groupWait({ notedFrom: 100, goneFrom: 100 }), { how: "gone", looks: 11, waited: 100 }, "at the limit too");
});

test("waitForGroup: late once the limit has passed, after one more look in which a note still counts", async () => {
    assert.deepEqual(await groupWait(), { how: "late", looks: 11, waited: 100 });
    assert.deepEqual(await groupWait({ notedFrom: 100 }), { how: "noted", looks: 11, waited: 100 });
    assert.equal(GROUP_WAIT_MS, 30_000);
    assert.equal(lateGroupText(5100, "/state/slots/slot-0.json"),
        "the queue process 5100 did not note this job's process group in slot-0.json within 30 s, so the command was not started");
});

/** Starts the wrapper as a queue process would that has not noted the job's process group yet: GROUP_FILE names a
 *  slot file this process holds, without the group. The command writes what it finds in GROUP_FILE to `ran`.
 *  note() writes the group into the slot file; closed resolves with { code, signal, report }; waiting() resolves
 *  once the wrapper has begun its wait for the note, which it shows by its first reading of the clock, made with
 *  its signal handlers for the wait in place. */
function unnoted(nodeArgs = []) {
    const dir = tempDir("wrapper-group"), slot = join(dir, "slot-0.json"), ran = join(dir, "ran"), began = join(dir, "began");
    writeFileSync(slot, JSON.stringify({ pid: process.pid, label: "docs-site: build" }));
    const script = `require("node:fs").writeFileSync(${JSON.stringify(ran)}, String(process.env.${GROUP_FILE}))`;
    const words = [...nodeArgs, ...clockSeen(began), WRAPPER, String(process.pid), process.execPath, "-e", script];
    const child = track(spawn(process.execPath, words, {
        env: cleanEnv(HOME, { [GROUP_FILE]: slot }), stdio: ["ignore", "ignore", "pipe", "pipe"],
    }));
    let report = "", stderr = "";
    child.stdio[3].on("data", (text) => { report += text; });
    child.stderr.on("data", (text) => { stderr += text; });
    const closed = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal, report, stderr })));
    const note = () => {
        writeFileSync(`${slot}.part`, JSON.stringify({ pid: process.pid, label: "docs-site: build", pgid: child.pid }));
        renameSync(`${slot}.part`, slot);
    };
    return { child, ran, note, closed, waiting: () => until(() => existsSync(began)) };
}
// A real 30 seconds must never pass in a test of the limit: the wrapper's clock is sped up.
const NO_REAL_WAIT_MS = 10_000;

test("wrapper: the command starts only once the slot names the job's process group, and never finds GROUP_FILE", async () => {
    const job = unnoted();
    await job.waiting();
    // A few looks at a slot that does not name the group yet.
    await new Promise((done) => setTimeout(done, 100));
    assert.equal(existsSync(job.ran), false, "the command started before its process group was in the slot");
    job.note();
    assert.deepEqual(await job.closed, { code: 0, signal: null, report: "", stderr: "" });
    assert.equal(readFileSync(job.ran, "utf8"), "undefined");
});

test("wrapper: a TERM while it waits for the note ends it by that signal, and the command never starts", async () => {
    const job = unnoted();
    // Before the wait a TERM would end the wrapper by itself; only one sent during the wait shows what the wait does.
    await job.waiting();
    job.child.kill("SIGTERM");
    let limit = null;
    const end = await Promise.race([job.closed, new Promise((done) => { limit = setTimeout(done, 5000, "still waiting"); })]);
    clearTimeout(limit);
    assert.deepEqual(end, { code: null, signal: "SIGTERM", report: "", stderr: "" });
    job.note();
    await new Promise((done) => setTimeout(done, 100));
    assert.equal(existsSync(job.ran), false);
});

test("wrapper: a note that does not come within the limit is a start failure with its reason, exit 127, and no command", async () => {
    // The wrapper's clock runs a thousand times as fast, so its 30 seconds pass in a moment.
    const from = Date.now(), job = unnoted(fastClock());
    const end = await job.closed;
    assert.ok(Date.now() - from < NO_REAL_WAIT_MS, "the wait ran on the real clock");
    assert.deepEqual([end.code, end.signal, end.stderr], [NO_START_EXIT, null, ""]);
    assert.equal(readStartFailure(end.report), lateGroupText(process.pid, "slot-0.json"));
    assert.equal(existsSync(job.ran), false);
});

test("wrapper: once the queue process is gone while it waits for the note, it ends without starting the command", async () => {
    const dir = tempDir("wrapper-group-orphan"), slot = join(dir, "slot-0.json"), ran = join(dir, "ran"), pidFile = join(dir, "wrapper.pid");
    const script = `require("node:fs").writeFileSync(${JSON.stringify(ran)}, "ran")`, began = join(dir, "began");
    // A stand-in for a queue process that holds the slot, starts the wrapper and never notes its process group.
    const queue = `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(slot)}, JSON.stringify({ pid: process.pid })); `
        + `const c = require("node:child_process").spawn(process.execPath, `
        + `[...${JSON.stringify(clockSeen(began))}, ${JSON.stringify(WRAPPER)}, String(process.pid), process.execPath, "-e", ${JSON.stringify(script)}], `
        + `{ detached: true, stdio: "ignore", env: { ...process.env, ${GROUP_FILE}: ${JSON.stringify(slot)} } }); `
        + `fs.writeFileSync(${JSON.stringify(`${pidFile}.part`)}, String(c.pid)); `
        + `fs.renameSync(${JSON.stringify(`${pidFile}.part`)}, ${JSON.stringify(pidFile)}); ${FOREVER}`;
    const standIn = track(spawn(process.execPath, ["-e", queue], { env: cleanEnv(HOME), stdio: "ignore" }));
    await until(() => existsSync(pidFile));
    const wrapperPid = track(pidIn(pidFile), { group: true });
    await until(() => existsSync(began));
    assert.equal(ended(wrapperPid), false);
    standIn.kill("SIGKILL");
    await until(() => ended(wrapperPid), 5000);
    assert.equal(existsSync(ran), false);
});

test("wrapper: a note left by a queue process that is gone before the wrapper first looks starts no command", async () => {
    const dir = tempDir("wrapper-group-left"), slot = join(dir, "slot-0.json"), ran = join(dir, "ran"), pidFile = join(dir, "wrapper.pid");
    const script = `require("node:fs").writeFileSync(${JSON.stringify(ran)}, "ran")`;
    // A stand-in for a queue process that starts the wrapper and is killed at once. It stops the wrapper the moment
    // it has spawned it, so the wrapper cannot look while this process still lives, however slow or fast either is;
    // the note is written below, once the stand-in is dead, and only then is the wrapper let go on. So at the look
    // that follows, the note is there and its writer is gone, in every order the two processes may have run in.
    const queue = "const fs = require(\"node:fs\"); const c = require(\"node:child_process\").spawn(process.execPath, "
        + `[${JSON.stringify(WRAPPER)}, String(process.pid), process.execPath, "-e", ${JSON.stringify(script)}], `
        + `{ detached: true, stdio: "ignore", env: { ...process.env, ${GROUP_FILE}: ${JSON.stringify(slot)} } }); `
        + "process.kill(c.pid, \"SIGSTOP\"); "
        + `fs.writeFileSync(${JSON.stringify(`${pidFile}.part`)}, String(c.pid)); `
        + `fs.renameSync(${JSON.stringify(`${pidFile}.part`)}, ${JSON.stringify(pidFile)}); process.kill(process.pid, "SIGKILL");`;
    const standIn = track(spawn(process.execPath, ["-e", queue], { env: cleanEnv(HOME), stdio: "ignore" }));
    await new Promise((resolve) => standIn.on("close", resolve));
    const wrapperPid = track(pidIn(pidFile), { group: true });
    assert.equal(ended(wrapperPid), false, "the stopped wrapper is still there");
    writeFileSync(slot, JSON.stringify({ pid: standIn.pid, pgid: wrapperPid }));
    process.kill(wrapperPid, "SIGCONT");
    await until(() => ended(wrapperPid), 5000);
    assert.equal(existsSync(ran), false, "the command started with no queue process left to stop it");
});

test("wrapper: once the queue process is gone, a child of the job that started a session of its own is stopped too", async () => {
    const home = tempDir("job-wrapper-orphan");
    writeFileSync(join(home, "config.json"), JSON.stringify({ limits: { killGraceMs: 250, orphanCheckMs: 80 } }));
    const pidFile = join(home, "child.pid");
    // The job starts a child in a session of its own (detached), writes the child's pid, and runs on.
    const job = `const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(FOREVER)}], `
        + `{ detached: true, stdio: "ignore" }); require("node:fs").writeFileSync(${JSON.stringify(`${pidFile}.part`)}, String(c.pid)); `
        + `require("node:fs").renameSync(${JSON.stringify(`${pidFile}.part`)}, ${JSON.stringify(pidFile)}); ${FOREVER}`;
    // A stand-in for the queue process: it starts the wrapper in a group of its own, as run does, and runs on.
    const queue = `require("node:child_process").spawn(process.execPath, `
        + `[${JSON.stringify(WRAPPER)}, String(process.pid), process.execPath, "-e", ${JSON.stringify(job)}], `
        + `{ detached: true, stdio: "ignore" }); ${FOREVER}`;
    const standIn = track(spawn(process.execPath, ["-e", queue], { env: cleanEnv(home), stdio: "ignore" }));
    await until(() => { try { return pidIn(pidFile); } catch { return false; } });
    const childPid = track(pidIn(pidFile));
    assert.equal(ended(childPid), false);
    standIn.kill("SIGKILL");
    await until(() => ended(childPid), 80 + 250 + 5000);
});

test("wrapper: once the queue process is gone, a child in a session of its own that ignores TERM gets KILL after the job ended", async () => {
    const home = tempDir("job-wrapper-stubborn");
    writeFileSync(join(home, "config.json"), JSON.stringify({ limits: { killGraceMs: 250, orphanCheckMs: 80 } }));
    const pidFile = join(home, "child.pid");
    const readyFile = join(home, "child.ready");
    // The child ignores TERM and makes its ready file once that handler is set; the job itself ends at TERM, so the
    // child is no longer below the wrapper after it.
    const stubborn = `process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(${JSON.stringify(`${readyFile}.part`)}, ""); `
        + `require("node:fs").renameSync(${JSON.stringify(`${readyFile}.part`)}, ${JSON.stringify(readyFile)}); ${FOREVER}`;
    const job = `const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(stubborn)}], `
        + `{ detached: true, stdio: "ignore" }); require("node:fs").writeFileSync(${JSON.stringify(`${pidFile}.part`)}, String(c.pid)); `
        + `require("node:fs").renameSync(${JSON.stringify(`${pidFile}.part`)}, ${JSON.stringify(pidFile)}); ${FOREVER}`;
    const queue = `require("node:child_process").spawn(process.execPath, `
        + `[${JSON.stringify(WRAPPER)}, String(process.pid), process.execPath, "-e", ${JSON.stringify(job)}], `
        + `{ detached: true, stdio: "ignore" }); ${FOREVER}`;
    const standIn = track(spawn(process.execPath, ["-e", queue], { env: cleanEnv(home), stdio: "ignore" }));
    await until(() => { try { return pidIn(pidFile); } catch { return false; } });
    const childPid = track(pidIn(pidFile));
    await until(() => existsSync(readyFile));
    standIn.kill("SIGKILL");
    await until(() => ended(childPid), 80 + 250 + 5000);
});

test("rememberPids and killRemembered: KILL only to a remembered pid that still has its start time, none without a reading", () => {
    const remembered = rememberPids([4100, 4101, 4102], { ages: () => new Map([[4100, 30], [4101, 30]]), marks: () => ({}), now: () => 100_000 });
    assert.deepEqual([...remembered], [[4100, { startedAt: 70_000 }], [4101, { startedAt: 70_000 }]]);
    const sent = [];
    const same = (pid, startedAt, opts) => pid === 4100 && startedAt === 70_000 && opts.strict === true;
    assert.deepEqual(killRemembered(remembered, { same, kill: (pid, signal) => sent.push([pid, signal]) }), [4100]);
    assert.deepEqual(sent, [[4100, "SIGKILL"]]);
});

// ---- the failure reason ----

const { failureReport, readReason, reasonLine } = await import("./job-wrapper.mjs");

/** Starts a command, directly or through the wrapper, and collects both streams as bytes and descriptor 3 as text.
 *  file: a path both streams are appended to instead of pipes. */
function collect(args, { wrapped, file } = {}) {
    const argv = wrapped ? [WRAPPER, String(process.pid), process.execPath, ...args] : args;
    const fd = file ? openSync(file, "a") : null;
    const stdio = fd === null ? ["ignore", "pipe", "pipe", "pipe"] : ["ignore", fd, fd, "pipe"];
    const child = track(spawn(process.execPath, argv, { env: cleanEnv(HOME), stdio }));
    if (fd !== null) closeSync(fd);
    const out = [], err = [];
    let report = "";
    child.stdout?.on("data", (b) => out.push(b));
    child.stderr?.on("data", (b) => err.push(b));
    child.stdio[3].on("data", (t) => { report += t; });
    return new Promise((resolve) => child.on("close", (code, signal) => resolve({
        code, signal, out: Buffer.concat(out), err: Buffer.concat(err), report,
    })));
}

// Writes 1 MB to stdout and 1 MB to stderr in chunks of differing size, in turns, each chunk numbered so a cut or a
// change of order shows; then exits with the code in the argument, or by the signal named there.
const NOISY = `
const end = process.argv[1];
const chunk = (stream, i, size) => Buffer.from(String(stream + i + ":").padEnd(size, String.fromCharCode(97 + (i % 26))) + "\\n");
let i = 0, out = 0, err = 0;
const MB = 1024 * 1024;
const next = () => {
    while (out < MB || err < MB) {
        const size = 100 + ((i * 7919) % 4000);
        let ok = true;
        if (out < MB) { const b = chunk("o", i, size); out += b.length; ok = process.stdout.write(b) && ok; }
        if (err < MB) { const b = chunk("e", i, size + 13); err += b.length; ok = process.stderr.write(b) && ok; }
        i += 1;
        if (!ok) { setImmediate(next); return; }
    }
    if (end.startsWith("SIG")) process.stdout.write("", () => process.kill(process.pid, end));
    else process.exitCode = Number(end);
};
next();
`;

test("wrapper: the job's output reaches the same pipes unchanged, and is not read: exit code and signal are kept", async () => {
    const direct = await collect(["-e", NOISY, "3"]);
    const wrapped = await collect(["-e", NOISY, "3"], { wrapped: true });
    assert.equal(direct.out.length > 1024 * 1024 && direct.err.length > 1024 * 1024, true);
    assert.equal(wrapped.out.equals(direct.out), true, "stdout differs");
    assert.equal(wrapped.err.equals(direct.err), true, "stderr differs");
    assert.deepEqual([wrapped.code, wrapped.signal], [3, null]);
    assert.deepEqual(readReason(wrapped.report), { seen: false, found: null, source: "pipe" });
    const killed = await collect(["-e", NOISY, "SIGTERM"], { wrapped: true });
    assert.deepEqual([killed.code, killed.signal], [null, "SIGTERM"]);
    assert.equal(killed.out.equals(direct.out), true);
});

test("wrapper: a failed command's class, read back from its file, goes on descriptor 3 without its output", async () => {
    const dir = tempDir("wrapper-sink");
    const script = "console.log('TOKEN=abc123secret'); console.error('Error: listen EADDRINUSE :::3000'); process.exit(1)";
    const failed = await collect(["-e", script], { wrapped: true, file: join(dir, "failed.txt") });
    assert.equal(failed.code, 1);
    assert.equal(readFileSync(join(dir, "failed.txt"), "utf8"), "TOKEN=abc123secret\nError: listen EADDRINUSE :::3000\n");
    assert.deepEqual(readReason(failed.report), { seen: true, found: { class: "port", sign: "EADDRINUSE" } });
    assert.equal(failed.report.includes("abc123"), false);
    const passed = await collect(["-e", "console.log('Error: read ECONNRESET')"], { wrapped: true, file: join(dir, "passed.txt") });
    assert.deepEqual([passed.code, passed.report], [0, ""]);
});

test("failureReport: nothing for a pass, the output read for an exit code, the sinks alone for a signal", () => {
    const sinks = [{ fd: 1, kind: "file", dev: 1, ino: 2, size: 0 }, { fd: 2, kind: "tty" }];
    let reads = 0;
    const read = (given) => { reads += 1; assert.equal(given, sinks); return { text: "Error: read ECONNRESET" }; };
    assert.equal(failureReport({ code: 0, signal: null }, sinks, read), null);
    assert.deepEqual(failureReport({ code: 1, signal: null }, sinks, read), { seen: true, found: { class: "network", sign: "ECONNRESET" } });
    assert.deepEqual(failureReport({ code: null, signal: "SIGTERM" }, sinks, read), { seen: false, source: "tty" });
    assert.equal(reads, 1, "a signal reads nothing");
    assert.deepEqual(failureReport({ code: 2, signal: null }, sinks, () => ({ source: "unread" })), { seen: false, source: "unread" });
});

test("reasonLine and readReason: read back what was sent, and nothing from other lines", () => {
    assert.deepEqual(readReason(reasonLine({ seen: false })), { seen: false, found: null, source: null });
    assert.deepEqual(readReason(reasonLine({ seen: false, source: "pipe" })), { seen: false, found: null, source: "pipe" });
    const sent = reasonLine({ seen: true, found: { class: "test", sign: "# fail" } });
    assert.deepEqual(readReason(`garbage\n${startFailureLine("x")}${sent}`), { seen: true, found: { class: "test", sign: "# fail" } });
    for (const text of ["", "null", '{"seen":"yes"}', sent.slice(0, 10)]) assert.equal(readReason(text), null, text);
});

test("the queue's own release job keeps the group-only stop, so its detached deploy step is never stopped halfway", () => {
    const releaseJob = fileURLToPath(new URL("./release-job.mjs", import.meta.url));
    assert.equal(groupOnlyStop(process.execPath, [releaseJob, "--repo", "x"]), true);
    // Any other command, the same file under another program, or another file under this node: the full stop.
    assert.equal(groupOnlyStop(process.execPath, ["-e", "1"]), false);
    assert.equal(groupOnlyStop("/bin/sh", [releaseJob]), false);
    assert.equal(groupOnlyStop(process.execPath, [fileURLToPath(new URL("./security-scan.mjs", import.meta.url))]), false);
});
