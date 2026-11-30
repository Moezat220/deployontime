// Real signals go only to processes that this file starts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isolateProcess, tempDir, track, until } from "./testkit.mjs";

isolateProcess("proctree");
const {
    alive, ancestors, descendants, jobCpu, killTree, signalGroup, stopGroup, stopLeftGroup, treeIndex, treePids, zombie,
} = await import("./proctree.mjs");
const { psRows } = await import("./ps.mjs");

const TABLE = [
    "  4100     1  4100   0:04.00",
    "  4101  4100  4100   0:06.50",
    "  4102  4101  4102   0:01.25",
    "  4103  4102  4102   0:00.25",
    "  4300     1  4100   0:02.00",
    "  4200     1  4200   0:30.00",
].join("\n");

test("alive: true for this process, false for a pid above the pid range", () => {
    assert.equal(alive(process.pid), true);
    assert.equal(alive(2 ** 30 + 7), false);
});

test("zombie: true only for a state that starts with Z; a process that runs, sleeps or that ps has no answer for is not", () => {
    const asked = [];
    const state = (text) => (pid) => { asked.push(pid); return text; };
    assert.equal(zombie(4100, { state: state("Z+\n") }), true);
    assert.equal(zombie(4100, { state: state("Z") }), true);
    for (const text of ["S\n", "R+", "Ss", "", undefined]) assert.equal(zombie(4100, { state: state(text) }), false, String(text));
    assert.deepEqual([...new Set(asked)], [4100]);
    assert.equal(zombie(process.pid), false, "this process runs");
});

test("zombie: a child that has ended and that its parent has not reaped yet", async () => {
    // The parent shell starts a long child, then becomes sleep, which never waits for it. The child is killed only once
    // the parent runs sleep: a shell could still reap it, sleep never does, so the child stays a zombie until the end.
    const parent = track(spawn("/bin/sh", ["-c", "sleep 600 & echo $!; exec sleep 600"], { stdio: ["ignore", "pipe", "ignore"] }));
    const pid = track(await new Promise((done) => parent.stdout.once("data", (d) => done(Number(String(d).trim())))));
    const command = () => spawnSync("ps", ["-o", "comm=", "-p", String(parent.pid)], { encoding: "utf8" }).stdout.trim();
    try {
        await until(() => command().endsWith("sleep"), 30_000);
        process.kill(pid, "SIGKILL");
        await until(() => zombie(pid), 30_000);
        assert.equal(alive(pid), true, "signal 0 still reaches a zombie");
    } finally {
        try { process.kill(pid, "SIGKILL"); } catch { /* a zombie already, or gone */ }
        parent.kill("SIGKILL");
    }
});

test("treePids: a leader's pids include a child that started a group of its own", () => {
    assert.deepEqual(treePids(4100, TABLE).sort(), [4100, 4101, 4102, 4103, 4300]);
    assert.deepEqual(treePids(4200, TABLE), [4200]);
    assert.deepEqual(treePids(4999, TABLE), [4999]);
});

test("jobCpu: sums the job's processes, and is null when its leader is gone", () => {
    const rows = psRows(TABLE);
    assert.equal(jobCpu({ pid: 4000, pgid: 4100 }, rows), 14);
    assert.equal(jobCpu({ pid: 4200 }, rows), 30);
    assert.equal(jobCpu({ pid: 4000, pgid: 4999 }, rows), null);
});

test("killTree: stops a started job together with a child that left its group", async () => {
    const child = "setInterval(() => {}, 1000)";
    const leaderCode =
        `const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}], ` +
        `{ detached: true, stdio: "ignore" }); console.log(c.pid); setInterval(() => {}, 1000);`;
    const leader = track(spawn(process.execPath, ["-e", leaderCode], { detached: true, stdio: ["ignore", "pipe", "ignore"] }), { group: true });
    const exited = new Promise((done) => leader.once("exit", done));
    const strayChild = track(await new Promise((done) => leader.stdout.once("data", (text) => done(Number(String(text).trim())))), { group: true });
    assert.deepEqual([alive(leader.pid), alive(strayChild)], [true, true]);
    const { pids: signalled, refused } = killTree(leader.pid, "SIGKILL");
    assert.deepEqual([signalled.includes(leader.pid), signalled.includes(strayChild), refused], [true, true, []]);
    await exited;
    await until(() => !alive(strayChild), 3000);
});

test("killTree: names each refused signal, and passes over processes that are gone", () => {
    const sent = [];
    const kill = (pid, signal) => {
        sent.push([pid, signal]);
        const code = { [-4100]: "EPERM", 4102: "EPERM", 4103: "ESRCH" }[pid];
        if (code) throw Object.assign(new Error("signal refused"), { code });
    };
    const result = killTree(4100, "SIGTERM", { ps: TABLE, kill });
    assert.deepEqual(result.refused, ["group 4100 (EPERM)", "pid 4102 (EPERM)"]);
    assert.deepEqual(sent.map(([pid]) => pid).sort(), [-4100, 4100, 4101, 4102, 4103, 4300].sort());
    assert.deepEqual(killTree(4200, "SIGKILL", { ps: TABLE, kill: () => {} }), { pids: [4200], refused: [] });
});

test("stopGroup: ends a started group, with KILL for a process that ignores TERM", async () => {
    const stubborn = track(spawn(
        process.execPath,
        ["-e", 'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000);'],
        { detached: true, stdio: ["ignore", "pipe", "ignore"] }
    ), { group: true });
    const exited = new Promise((done) => stubborn.once("exit", (code, signal) => done(signal)));
    await new Promise((done) => stubborn.stdout.once("data", done));
    assert.deepEqual(await stopGroup(stubborn.pid, [{ pid: stubborn.pid }], { graceMs: 150 }), { stopped: true });
    assert.equal(await exited, "SIGKILL");
    await until(() => !alive(stubborn.pid), 3000);
});

test("descendants: the roots and everything below them, also from a prebuilt index", () => {
    const rows = psRows(TABLE);
    assert.deepEqual([...descendants(rows, [4101])].sort(), [4101, 4102, 4103]);
    assert.deepEqual([...descendants(treeIndex(rows), [4100, 4200])].sort(), [4100, 4101, 4102, 4103, 4200]);
    assert.deepEqual([...descendants(rows, [4999])], [4999]);
    const loop = [{ pid: 0, ppid: 0 }, { pid: 1, ppid: 0 }];
    assert.deepEqual([...descendants(loop, [0])].sort(), [0, 1], "a process listed as its own parent ends the walk");
});

test("ancestors: the row and its parents nearest first, ending at a missing pid, a loop or the depth limit", () => {
    const rows = psRows(TABLE);
    assert.deepEqual(ancestors(rows, 4103).map((row) => row.pid), [4103, 4102, 4101, 4100]);
    assert.deepEqual(ancestors(rows, 4999), []);
    assert.deepEqual(ancestors([{ pid: 0, ppid: 0 }], 0).map((row) => row.pid), [0]);
    const chain = Array.from({ length: 200 }, (_, i) => ({ pid: i + 2, ppid: i + 3 }));
    assert.equal(ancestors(chain, 2).length, 64);
});

test("signalGroup: says whether the signal went out, and the error code when it did not", () => {
    const sent = [];
    assert.deepEqual(signalGroup(4100, "SIGTERM", (pid, signal) => sent.push([pid, signal])), { sent: true });
    assert.deepEqual(sent, [[-4100, "SIGTERM"]]);
    const refuse = (code) => () => { throw Object.assign(new Error(code), { code }); };
    assert.deepEqual(signalGroup(4100, "SIGTERM", refuse("EPERM")), { sent: false, code: "EPERM" });
    assert.deepEqual(signalGroup(2 ** 30 + 7, 0), { sent: false, code: "ESRCH" });
});

test("stopGroup: a refused signal is reported as a failed stop, a group that is already gone as stopped", async () => {
    const refuse = (code) => () => { throw Object.assign(new Error(code), { code }); };
    const procs = [{ pid: 2400 }, { pid: 2401 }];
    const termRefused = await stopGroup(2400, procs, { graceMs: 0, isAlive: () => true, kill: refuse("EPERM") });
    assert.deepEqual(termRefused, { stopped: false, why: "TERM refused (EPERM)" });
    const killRefused = await stopGroup(2400, procs, {
        graceMs: 0, isAlive: (pid) => pid === 2401, kill: (pid) => { if (pid > 0) refuse("EPERM")(); },
        ages: () => new Map([[2400, 60], [2401, 60]]), now: () => 1_000_000,
    });
    assert.deepEqual(killRefused, { stopped: false, why: "KILL refused for pid 2401 (EPERM)" });
    assert.deepEqual(await stopGroup(2400, procs, { graceMs: 0, isAlive: () => false, kill: refuse("ESRCH") }), { stopped: true });
});

test("stopGroup: after the grace, KILL goes only to the processes that still have the start time read when the stop began", async () => {
    const sent = [];
    const kill = (pid, signal) => { sent.push([pid, signal]); };
    let clock = 1_000_000;
    const now = () => clock;
    // 2500 keeps its start; 2501 was given to another process during the grace; 2502 is gone from ps.
    const readings = [new Map([[2500, 60], [2501, 60], [2502, 60]]), new Map([[2500, 61], [2501, 0]])];
    const ages = () => { const reading = readings.shift(); clock += 1000; return reading; };
    const procs = [{ pid: 2500 }, { pid: 2501 }, { pid: 2502 }];
    assert.deepEqual(await stopGroup(2500, procs, { graceMs: 0, isAlive: () => true, kill, ages, now }), { stopped: true });
    assert.deepEqual(sent, [[-2500, "SIGTERM"], [2500, "SIGKILL"]]);
});

test("stopGroup: a live pid with no start time read, before or after the grace, as when ps answers nothing, gets no KILL and fails the stop", async () => {
    const procs = [{ pid: 2600 }, { pid: 2601 }];
    for (const [name, readings] of [
        ["no first reading", [new Map(), new Map([[2600, 61], [2601, 61]])]],
        ["no second reading", [new Map([[2600, 60], [2601, 60]]), new Map()]],
    ]) {
        const sent = [];
        const kill = (pid, signal) => { sent.push([pid, signal]); };
        const ages = () => readings.shift();
        const result = await stopGroup(2600, procs, { graceMs: 0, isAlive: (pid) => pid === 2601, kill, ages, now: () => 1_000_000 });
        assert.deepEqual(result, { stopped: false, why: "no start time could be read for pid 2601, so no KILL was sent" }, name);
        assert.deepEqual(sent, [[-2600, "SIGTERM"]], name);
    }
});

test("stopLeftGroup: nothing for an empty group; TERM, then KILL after the grace only while a member is left; a refusal is told", async () => {
    const gone = Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    /** A group whose members leave after the signals named in leavesOn; kill() records what was sent. */
    const group = (leavesOn, refuse = {}) => {
        const sent = [];
        let members = leavesOn === null ? 0 : 1;
        const kill = (pid, signal) => {
            if (refuse[signal]) throw Object.assign(new Error(refuse[signal]), { code: refuse[signal] });
            if (signal !== 0) sent.push([pid, signal]);
            if (!members) throw gone;
            if (leavesOn?.includes(signal)) members = 0;
        };
        return { sent, kill };
    };
    const slept = [];
    const sleep = async (ms) => { slept.push(ms); };
    const empty = group(null);
    assert.equal(await stopLeftGroup(4100, { graceMs: 250, sleep, kill: empty.kill }), null);
    assert.deepEqual(empty.sent, []);
    const leaves = group(["SIGTERM"]);
    assert.deepEqual(await stopLeftGroup(4100, { graceMs: 250, sleep, kill: leaves.kill }), { stoppedBy: "SIGTERM" });
    assert.deepEqual([leaves.sent, slept], [[[-4100, "SIGTERM"]], []]);
    const stays = group(["SIGKILL"]);
    assert.deepEqual(await stopLeftGroup(4100, { graceMs: 120, sleep, kill: stays.kill }), { stoppedBy: "SIGKILL" });
    assert.deepEqual([stays.sent, slept], [[[-4100, "SIGTERM"], [-4100, "SIGKILL"]], [50, 50, 20]], "the grace in steps, then KILL");
    const refused = group(["SIGKILL"], { SIGKILL: "EPERM" });
    assert.deepEqual(await stopLeftGroup(4100, { graceMs: 0, sleep, kill: refused.kill }), { stoppedBy: null, refused: "KILL refused for group 4100 (EPERM)" });
});

test("stopLeftGroup: a real group is stopped with TERM, and one that ignores TERM with KILL", async () => {
    const dir = tempDir("proctree-group");
    for (const ignore of [false, true]) {
        // The shell makes the ready file once its trap (if any) is in place and sleep has started.
        const ready = join(dir, `ready-${ignore}`);
        const script = `${ignore ? "trap '' TERM; " : ""}sleep 47 & : > "$1"; wait`;
        const child = track(spawn("sh", ["-c", script, "sh", ready], { detached: true, stdio: "ignore" }), { group: true });
        await until(() => existsSync(ready));
        const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
        const left = await stopLeftGroup(child.pid, { graceMs: 300, sleep });
        assert.deepEqual(left, { stoppedBy: ignore ? "SIGKILL" : "SIGTERM" });
        await until(() => signalGroup(child.pid, 0).code === "ESRCH", 3000);
    }
});
