// What the run tests share. The steps of `run` are driven in this process: a made-up health reading, a clock that
// moves only when a test moves it, and a timer in minutes that the test fires by hand. Jobs are real processes
// started through the real wrapper; signals go only to processes started here, and a stand-in takes the signal
// handlers instead of this process.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fakeTimers, fakeWatch, isolateProcess, tempDir, track } from "./testkit.mjs";

isolateProcess("run");
const { runCommand } = await import("./run.mjs");
const { readHealth } = await import("./health.mjs");
const { DEFAULTS, paths } = await import("./settings.mjs");
const { capacityPlan } = await import("./capacity.mjs");
const { takePlace, takeSlot } = await import("./slots.mjs");
const { placeKey } = await import("./nested.mjs");
const { notify } = await import("./notify.mjs");
const { addNotice } = await import("./notices.mjs");
const { gitState } = await import("./git.mjs");
const { afterMs } = await import("./timer.mjs");
const { watchChanges } = await import("./wake.mjs");
const { probeGroupOf, probeProcessAges } = await import("./probes.mjs");
const { parseElapsed } = await import("./ps.mjs");

export const NODE = process.execPath, MINUTE = 60_000;
export const CALM = { load: 0.4, cores: 4, freePct: 70, diskGB: 150, battery: null };
export const NOW = Date.UTC(2031, 3, 7, 9, 0);

// Job scripts, run with `node -e`.
export const untilFile = (file) => "const fs = require(\"node:fs\"); "
    + `const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(file)})) { clearInterval(t); } }, 20);`;

/** A state folder and a work folder, with the settings the e2e tests use: short polls and a short kill grace. The
 *  capacity plan counts slots as set by the user, and maxSlots when config gives it, so extra slots are off unless
 *  config sets maxSlots and the tests of the base slots do not depend on the cores. plan: { userSet, cores, cpuLimit }
 *  for another plan. */
export function sandbox(config = {}, plan = {}) {
    const home = tempDir("run-home"), work = tempDir("run-work");
    const settings = {
        ...DEFAULTS, pollMs: 60, ...config,
        health: { ...DEFAULTS.health, ...config.health }, limits: { ...DEFAULTS.limits, killGraceMs: 250, ...config.limits },
    };
    const { userSet = { slots: true, maxSlots: config.maxSlots !== undefined }, cores = 8, cpuLimit = null } = plan;
    const capacity = capacityPlan({ settings, userSet, cores, cpuLimit });
    return { home, work, ctx: { settings, capacity, files: paths({ DOTIME_HOME: home }), tz: "UTC", cwd: work } };
}
export const journal = (box) => {
    try {
        return readFileSync(box.ctx.files.journal, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    } catch { return []; }
};
export const slots = (box) => {
    try {
        return readdirSync(join(box.home, "slots"))
            .filter((name) => name.endsWith(".json"))
            .map((name) => JSON.parse(readFileSync(join(box.home, "slots", name), "utf8")));
    } catch { return []; }
};

/** A timer in minutes that fires only when the test says how many minutes have passed. advanceTo() returns the
 *  marks it fired, so a test can see that a moment was reached and nothing was due. A cancelled timer counts as
 *  fired. */
export function fakeMinutes() {
    const timers = [];
    return {
        after: (min, fn) => {
            const timer = { min, fn, fired: false };
            timers.push(timer);
            return () => { timer.fired = true; };
        },
        advanceTo(minutes) {
            const due = timers.filter((t) => !t.fired && t.min <= minutes).sort((a, b) => a.min - b.min);
            for (const t of due) { t.fired = true; t.fn(); }
            return due.map((t) => t.min);
        },
        get pending() { return timers.filter((t) => !t.fired).map((t) => t.min).sort((a, b) => a - b); },
    };
}
/** A wall clock that moves only by sleeping. */
export function fakeClock(start = NOW) {
    let t = start;
    return { now: () => t, sleep: async (ms) => { t += ms; } };
}
/** Deps for runCommand and its steps. Jobs start with their output dropped, and their groups are tracked. */
export function makeDeps(box, overrides = {}) {
    const said = [], clock = fakeMinutes(), signals = new EventEmitter();
    const deps = {
        now: Date.now, sleep: (ms) => new Promise((done) => setTimeout(done, ms)), readHealth: () => CALM,
        spawn: (program, args, options) => track(spawn(program, args, { ...options, stdio: ["ignore", "ignore", "ignore", "pipe"] }), { group: true }),
        say: (text) => said.push(text), usage: (text) => said.push(text), after: clock.after,
        later: afterMs, kill: (pid, signal) => process.kill(pid, signal),
        notify: (title, message) => notify(title, message, { env: { DOTIME_NOTIFY: "log" }, logFile: box.ctx.files.notifyLog }),
        addNotice, gitState, signals, ...overrides,
    };
    return { said, clock, signals, deps };
}
export const settle = (promise) => {
    const state = { done: false };
    state.result = promise.then((code) => { state.done = true; return code; });
    return state;
};

// ---- waitForSlot ----

export const waiter = (box, fields = {}) => ({
    pid: process.pid, label: "shop-api: lint", maxWait: 60, slotMeta: { kind: "lint" },
    settings: box.ctx.settings, capacity: box.ctx.capacity, files: box.ctx.files, ...fields,
});

// ---- waking a waiting job: watchers on fakeWatch, settle timers on fakeTimers, and polls that end only when the
// test ends them, so nothing here passes because a poll happened to pass ----

export function wakeKit() {
    const w = fakeWatch(), timers = fakeTimers(), polls = [], opened = [];
    let leaving = null;
    const watchFolders = (dirs) => {
        const changes = watchChanges(dirs, { watch: w.watch, later: timers.later });
        opened.push(dirs);
        return changes;
    };
    const sleep = (ms, { signal } = {}) => new Promise((end) => { polls.push({ ms, signal, end }); });
    return {
        w, timers, polls, opened, watchFolders, sleep, leaving: () => leaving,
        /** An entry of dir changed: the watchers report it and the settle time passes. */
        change(dir, name) { w.emit(dir, name); timers.fire(); },
        /** Ends every wait still under way: a signal asks the job to leave and every poll ends. */
        stop() { leaving = "SIGTERM"; for (const poll of polls) poll.end(); },
    };
}
/** "ended" when the promise has settled once every pending callback has run, else "waiting". */
export const state = (promise) => Promise.race([promise.then(() => "ended", () => "ended"), new Promise((r) => setImmediate(() => r("waiting")))]);
export const slotDeps = (kit, fields = {}) => ({
    now: () => NOW, sleep: kit.sleep, readHealth: () => CALM, say: () => {}, leaving: kit.leaving, watchFolders: kit.watchFolders, ...fields,
});

// ---- nested runs: this file's parent stands in for the queue process of the outer job ----

export const nestedNotes = (box) => {
    try { return readdirSync(join(box.home, "nested")); } catch { return []; }
};
export const places = (box) => {
    try { return readdirSync(join(box.home, "places")); } catch { return []; }
};
/** A sandbox whose only slot is held by an ancestor of this process, and deps whose environment names that slot. The
 *  slot file carries the start time and process group a real holder has. */
export function nestedBox() {
    const box = sandbox({ slots: 1 });
    const born = Date.now() - parseElapsed(probeProcessAges([process.ppid])).get(process.ppid) * 1000;
    takeSlot(process.ppid, "docs-site: test suite", 1, { born, pgid: probeGroupOf(process.ppid) }, box.ctx.files);
    return box;
}
export const nestedDeps = (box, overrides = {}) => makeDeps(box, { env: { DOTIME_JOB: "slot-0" }, readHealth: assert.fail, ...overrides });

/** A nested sandbox with nestedPerJob 1 whose one place under the outer job is held by this file's parent. */
export function fullPlacesBox(config = {}) {
    const box = sandbox({ slots: 1, nestedPerJob: 1, ...config });
    const born = Date.now() - parseElapsed(probeProcessAges([process.ppid])).get(process.ppid) * 1000;
    const slot = takeSlot(process.ppid, "docs-site: test suite", 1, { born, pgid: probeGroupOf(process.ppid) }, box.ctx.files);
    const outer = JSON.parse(readFileSync(slot, "utf8"));
    const blocker = takePlace(process.ppid, "docs-site: lint", placeKey({ file: slot, born: outer.born }), 1, box.ctx.files);
    return { box, blocker };
}

// ---- skipping a check that already passed on the same clean commit ----

export const HEAD = "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567", OTHER_HEAD = "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432";
export const skippedText = (label, minutes = 0, head = HEAD) =>
    `skipped: "${label}" already passed on commit ${head.slice(0, 8)} (${minutes} min ago); --no-skip runs it anyway`;
/** A job script that counts its runs in a folder of its own, outside the work folder, so the code fingerprint never
 *  changes, and ends with the code set by failWith(), 0 until then. args(label, { flags, tail }) gives the words of
 *  `run`; a tail is one more word for the script and makes another command line. */
export function countingJob() {
    const dir = tempDir("run-skip"), runs = join(dir, "runs"), exit = join(dir, "exit"), script = join(dir, "job.js");
    writeFileSync(script, `const fs = require("node:fs"); fs.appendFileSync(${JSON.stringify(runs)}, "x"); `
        + `process.exit(fs.existsSync(${JSON.stringify(exit)}) ? Number(fs.readFileSync(${JSON.stringify(exit)}, "utf8")) : 0);\n`);
    return {
        args: (label, { flags = [], tail } = {}) => ["run", "--label", label, ...flags, "--", NODE, script, ...(tail ? [tail] : [])],
        runs: () => (existsSync(runs) ? readFileSync(runs, "utf8").length : 0),
        failWith: (n) => (n ? writeFileSync(exit, String(n)) : rmSync(exit, { force: true })),
    };
}
/** Runs the words with git reporting the given commit and tree for the work folder. nested: with the deps of a run
 *  inside the job that holds the slot. */
export async function runAt(box, args, { head = HEAD, clean = true, nested = false, now, env } = {}) {
    const overrides = { gitState: () => ({ head, clean }), ...(now ? { now } : {}), ...(env ? { env } : {}) };
    const d = (nested ? nestedDeps : makeDeps)(box, overrides);
    return { code: await runCommand(args, box.ctx, d.deps), said: d.said, signals: d.signals };
}
export const outcomes = (box) => journal(box).map((line) => line.outcome);
