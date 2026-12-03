// The command starts only once the job's slot names its process group: the note, the wait for it, and what the
// real wrapper does when the note never comes or the queue process is gone while it waits.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanEnv, clockSeen, ended, fastClock, FOREVER, pidIn, tempDir, track, until } from "./testkit.mjs";
import { HOME, WRAPPER } from "./job-wrapper.testkit.mjs";

const { NO_START_EXIT, readStartFailure } = await import("./job-wrapper.mjs");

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
