// The steps of `run`, driven in this process: a made-up health reading, a clock that moves only when a test moves it,
// and a timer in minutes that the test fires by hand. Jobs are real processes started through the real wrapper;
// signals go only to processes started here, and a stand-in takes the signal handlers instead of this process.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
    appendFileSync, chmodSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
    ended, fakeTimers, fakeWatch, fastClock, FOREVER, isolateProcess, pidIn, readNotices, savePid, tempDir, track, until, withChild,
} from "./testkit.mjs";

isolateProcess("run");
const { EXIT, journalWriter, lowRoomHint, ownJobOf, planJob, realDeps, reasonOf, runCommand, runJob, viaNested, waitForSlot } = await import("./run.mjs");
const { GROUP_FILE, lateGroupText, reasonLine } = await import("./job-wrapper.mjs");
const { tempName } = await import("./files.mjs");
const { cmdStatus, runDeps } = await import("./cli.mjs");
const { readHealth } = await import("./health.mjs");
const { DEFAULTS, paths } = await import("./settings.mjs");
const { capacityPlan } = await import("./capacity.mjs");
const { alive } = await import("./proctree.mjs");
const { addNested, enqueue, OWNER, takePlace, takeSlot } = await import("./slots.mjs");
const { placeKey } = await import("./nested.mjs");
const { notify, runNotifyCommand } = await import("./notify.mjs");
const { addNotice } = await import("./notices.mjs");
const { gitState } = await import("./git.mjs");
const { afterMs, sleepMs } = await import("./timer.mjs");
const { SETTLE_MS, watchChanges } = await import("./wake.mjs");
const { probeGroupOf, probeProcessAges } = await import("./probes.mjs");
const { parseElapsed } = await import("./ps.mjs");

const NODE = process.execPath, MINUTE = 60_000;
const CALM = { load: 0.4, cores: 4, freePct: 70, diskGB: 150, battery: null };
const NOW = Date.UTC(2031, 3, 7, 9, 0);

// Job scripts, run with `node -e`.
const untilFile = (file) => "const fs = require(\"node:fs\"); "
    + `const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(file)})) { clearInterval(t); } }, 20);`;
const count = (lines, part) => lines.filter((line) => line.includes(part)).length;

/** A state folder and a work folder, with the settings the e2e tests use: short polls and a short kill grace. The
 *  capacity plan counts slots as set by the user, and maxSlots when config gives it, so extra slots are off unless
 *  config sets maxSlots and the tests of the base slots do not depend on the cores. plan: { userSet, cores, cpuLimit }
 *  for another plan. */
function sandbox(config = {}, plan = {}) {
    const home = tempDir("run-home"), work = tempDir("run-work");
    const settings = {
        ...DEFAULTS, pollMs: 60, ...config,
        health: { ...DEFAULTS.health, ...config.health }, limits: { ...DEFAULTS.limits, killGraceMs: 250, ...config.limits },
    };
    const { userSet = { slots: true, maxSlots: config.maxSlots !== undefined }, cores = 8, cpuLimit = null } = plan;
    const capacity = capacityPlan({ settings, userSet, cores, cpuLimit });
    return { home, work, ctx: { settings, capacity, files: paths({ DOTIME_HOME: home }), tz: "UTC", cwd: work } };
}
const journal = (box) => {
    try {
        return readFileSync(box.ctx.files.journal, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    } catch { return []; }
};
const slots = (box) => {
    try {
        return readdirSync(join(box.home, "slots"))
            .filter((name) => name.endsWith(".json"))
            .map((name) => JSON.parse(readFileSync(join(box.home, "slots", name), "utf8")));
    } catch { return []; }
};

/** A timer in minutes that fires only when the test says how many minutes have passed. advanceTo() returns the
 *  marks it fired, so a test can see that a moment was reached and nothing was due. A cancelled timer counts as
 *  fired. */
function fakeMinutes() {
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
function fakeClock(start = NOW) {
    let t = start;
    return { now: () => t, sleep: async (ms) => { t += ms; } };
}
/** Deps for runCommand and its steps. Jobs start with their output dropped, and their groups are tracked. */
function makeDeps(box, overrides = {}) {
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
const settle = (promise) => {
    const state = { done: false };
    state.result = promise.then((code) => { state.done = true; return code; });
    return state;
};

// ---- planJob ----

const passedRun = (fields = {}) => ({
    projectKey: "docs-site", label: "docs-site: build", cmd: "pnpm run build", kind: "build", outcome: "ran", exit: 0, runMin: 8,
    endedAt: new Date(NOW - 60 * MINUTE).toISOString(), ...fields,
});
const failedRun = (minutesAgo) => ({
    projectKey: "shop-api", label: "shop-api: unit tests", cmd: "pnpm test", cwd: "/srv/shop-api", outcome: "ran", exit: 4,
    head: "ab12cd34ef", fp: "f00d", endedAt: new Date(NOW - minutesAgo * MINUTE).toISOString(),
});
const request = (fields = {}) => ({
    label: "docs-site: build", command: "pnpm run build", maxRun: null, priority: false, afterFix: null, project: "docs-site",
    cwd: "/srv/docs-site", head: "ab12cd34ef", fingerprint: "f00d", queuedAt: NOW, tz: "UTC", ...fields,
});

test("planJob: the limit comes from the journal rows, and the details name it", () => {
    const rows = Array.from({ length: 5 }, () => passedRun());
    const plan = planJob(request(), DEFAULTS, rows);
    assert.deepEqual([plan.kind, plan.stem, plan.limit.limitMin, plan.refusal, plan.afterFixUsed], ["build", "pnpm run build", 12, null, false]);
    assert.deepEqual(plan.details, { kind: "build", stem: "pnpm run build", limitMin: 12, limitBasis: plan.limit.basis, fp: "f00d" });
    assert.equal(planJob(request({ maxRun: 45 }), DEFAULTS, rows).limit.basis, "the --max-run flag");
    assert.equal(planJob(request({ kind: "Deploy" }), DEFAULTS, []).kind, "deploy");
});

test("planJob: refuses a check that failed twice on unchanged code, unless --after-fix is given", () => {
    const rows = [failedRun(90), failedRun(30)];
    const asked = request({ label: "shop-api: unit tests", command: "pnpm test", project: "shop-api", cwd: "/srv/shop-api" });
    const refused = planJob(asked, DEFAULTS, rows);
    assert.equal(refused.refusal.reason.startsWith('same check failed twice on unchanged code: "shop-api: unit tests", commit ab12cd34, exit 4 at '), true);
    const allowed = planJob({ ...asked, afterFix: "raised the pool size" }, DEFAULTS, rows);
    assert.deepEqual([allowed.refusal, allowed.afterFixUsed, allowed.details.afterFix], [null, true, "raised the pool size"]);
    assert.deepEqual([planJob({ ...asked, fingerprint: "beef" }, DEFAULTS, rows).refusal, planJob(asked, DEFAULTS, []).refusal], [null, null]);
});

test("planJob: --kind security or release keeps the repeated-failure stop unless the command is the queue's own job", () => {
    const rows = [failedRun(90), failedRun(30)];
    const asked = request({ label: "shop-api: unit tests", command: "pnpm test", project: "shop-api", cwd: "/srv/shop-api" });
    for (const kind of ["security", "Security", "release"]) {
        assert.notEqual(planJob({ ...asked, kind }, DEFAULTS, rows).refusal, null, kind);
        assert.equal(planJob({ ...asked, kind, ownJob: true }, DEFAULTS, rows).refusal, null, `${kind}, the queue's own job`);
    }
    assert.notEqual(planJob({ ...asked, kind: "test", ownJob: true }, DEFAULTS, rows).refusal, null, "only those two kinds are let through");
});

test("ownJobOf: only this node running the queue's own scanner or release job", () => {
    const scanner = fileURLToPath(new URL("./security-scan.mjs", import.meta.url));
    const releaseJob = fileURLToPath(new URL("./release-job.mjs", import.meta.url));
    assert.equal(ownJobOf("security", [process.execPath, scanner, "--fail-on=high"]), true);
    assert.equal(ownJobOf("release", [process.execPath, releaseJob, "--top=/srv/shop"]), true);
    assert.equal(ownJobOf("security", [process.execPath, releaseJob]), false);
    assert.equal(ownJobOf("release", ["node", releaseJob]), false);
    assert.equal(ownJobOf("security", ["sh", "-c", "exit 1"]), false);
    assert.equal(ownJobOf("test", [process.execPath, scanner]), false);
    assert.equal(ownJobOf("constructor", [process.execPath, scanner]), false);
});

// ---- waitForSlot ----

const waiter = (box, fields = {}) => ({
    pid: process.pid, label: "shop-api: lint", maxWait: 60, slotMeta: { kind: "lint" },
    settings: box.ctx.settings, capacity: box.ctx.capacity, files: box.ctx.files, ...fields,
});

test("waitForSlot: takes a free slot at once when the gate is open", async () => {
    const box = sandbox(), clock = fakeClock(), said = [];
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    const got = await waitForSlot(waiter(box), { ...clock, readHealth: () => CALM, say: (t) => said.push(t) });
    assert.deepEqual([typeof got.slot, got.tally, got.waitFrom, said], ["string", {}, NOW, []]);
    assert.deepEqual(slots(box).map((s) => [s.pid, s.label, s.kind]), [[process.pid, "shop-api: lint", "lint"]]);
});

test("waitForSlot: books the wait to the full slots, says why, and starts once a slot is free", async () => {
    const box = sandbox({ slots: 1 }), clock = fakeClock(), said = [];
    const blocker = takeSlot(process.pid, "docs-site: build", 1, {}, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    let polls = 0;
    const sleep = async (ms) => { await clock.sleep(ms); if (++polls === 3) writeFileSync(blocker, "{}"); };
    const got = await waitForSlot(waiter(box), { now: clock.now, sleep, readHealth: () => CALM, say: (t) => said.push(t) });
    assert.equal(polls, 3);
    assert.deepEqual([typeof got.slot, got.tally], ["string", { slots: 3 * 60 }]);
    assert.deepEqual(said, ['in line: position 1, 0 min waited, wait limit 60 min; no free slot: 1 of 1 taken, by "docs-site: build"']);
});

test("waitForSlot: takes one health reading per poll, also when it prints why it waits", async () => {
    const box = sandbox({ slots: 2, health: { minFreeDiskGB: 12 } }), clock = fakeClock(), said = [];
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    let readings = 0;
    const readHealth = () => { readings++; return { ...CALM, diskGB: 3 }; };
    const got = await waitForSlot(waiter(box, { maxWait: 0.003 }), { ...clock, readHealth, say: (t) => said.push(t) });
    assert.equal(got.gaveUp, true);
    assert.deepEqual([said.length, readings], [2, 4], "four polls, each with one reading");
});

test("waitForSlot: the first wait held by low memory or disk says what to do, and only once", async () => {
    const box = sandbox({ slots: 2, health: { minFreeDiskGB: 12 } }), clock = fakeClock(), said = [];
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    let polls = 0;
    const readHealth = () => ({ ...CALM, diskGB: 3 });
    const sleep = async () => { await clock.sleep(MINUTE + 1); polls++; };
    const leaving = () => (polls >= 2 ? "SIGTERM" : null);
    const got = await waitForSlot(waiter(box, { maxWait: 0 }), { now: clock.now, sleep, readHealth, say: (t) => said.push(t), leaving });
    assert.equal(got.left, "SIGTERM");
    const hint = "; hint: the job starts once there is more free disk; to start with less, lower health.minFreeDiskGB in "
        + box.ctx.files.config;
    assert.deepEqual(said.map((line) => line.endsWith(hint)), [true, false]);
});

test("lowRoomHint: names each low resource and its setting, and says nothing for other reasons", () => {
    const memory = { gate: "memory", text: "memory too low" }, disk = { gate: "disk", text: "disk too low" };
    assert.equal(lowRoomHint([memory, disk], "/h/config.json"), "; hint: the job starts once there is more free memory or disk; "
        + "to start with less, lower health.minFreeMemPct and health.minFreeDiskGB in /h/config.json");
    assert.equal(lowRoomHint([{ gate: "load", text: "load too high" }, { gate: "slots", text: "no free slot" }], "/h/config.json"), "");
});

test("waitForSlot: carries on an earlier wait, so the wait limit counts from its start and its time is booked with it", async () => {
    const box = sandbox({ slots: 1 }), clock = fakeClock(), said = [];
    takeSlot(process.pid, "docs-site: build", 1, {}, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    const earlier = { waitFrom: NOW - 2 * MINUTE, tally: { nested: 2 * MINUTE } };
    const got = await waitForSlot(waiter(box, { maxWait: 2, ...earlier }), { ...clock, readHealth: () => CALM, say: (t) => said.push(t) });
    assert.deepEqual([got.gaveUp, got.tally], [true, { nested: 2 * MINUTE }]);
    assert.equal(said[0].startsWith("gave up: exit 75, position 1, 2 min waited; "), true, said[0]);
});

test("waitForSlot: leaves the line when a signal asks for it", async () => {
    const box = sandbox({ slots: 1 }), clock = fakeClock();
    takeSlot(process.pid, "docs-site: build", 1, {}, box.ctx.files);
    let leaving = null;
    const sleep = async (ms) => { await clock.sleep(ms); leaving = "SIGTERM"; };
    const got = await waitForSlot(waiter(box), { now: clock.now, sleep, readHealth: () => CALM, say: () => {}, leaving: () => leaving });
    assert.deepEqual(got, { left: "SIGTERM", tally: {} }, "a poll that ends with a signal pending is not booked");
});

test("waitForSlot: takes an extra slot once the base slots are taken, while the CPU has room and no job just started", async () => {
    const box = sandbox({ slots: 2, maxSlots: 3 }), clock = fakeClock(), said = [];
    for (const label of ["docs-site: build", "mobile-app: bundle"]) takeSlot(process.pid, label, 2, { startedAt: NOW - MINUTE }, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    const got = await waitForSlot(waiter(box), { ...clock, readHealth: () => ({ ...CALM, busyCpuPct: 20 }), say: (t) => said.push(t) });
    assert.deepEqual([typeof got.slot, got.extra, got.tally, said], ["string", true, {}, []]);
    assert.deepEqual(slots(box).filter((s) => s.extra).map((s) => s.label), ["shop-api: lint"]);
});

test("waitForSlot: no extra slot while the CPU is busy, while a job just started, or with no CPU reading", async () => {
    const cases = [
        [{ ...CALM, busyCpuPct: 80 }, MINUTE, "no extra slot: CPU 80% busy now, extra slots only below 60%"],
        [{ ...CALM, busyCpuPct: 20 }, 3000, "no extra slot: a job started 3 s ago, extra slots wait 5 s after a start"],
        [CALM, MINUTE, "no extra slot: the live CPU reading is unknown"],
    ];
    for (const [reading, ago, why] of cases) {
        const box = sandbox({ slots: 2, maxSlots: 3 }), clock = fakeClock(), said = [];
        takeSlot(process.pid, "docs-site: build", 2, { startedAt: NOW - 5 * MINUTE }, box.ctx.files);
        takeSlot(process.pid, "mobile-app: bundle", 2, { startedAt: NOW - ago }, box.ctx.files);
        enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
        const got = await waitForSlot(waiter(box, { maxWait: 0.0001 }), { ...clock, readHealth: () => reading, say: (t) => said.push(t) });
        assert.equal(got.gaveUp, true, why);
        assert.equal(said.at(-1), 'gave up: exit 75, position 1, 0 min waited; no free slot: 2 of 2 taken, by "docs-site: build" and '
            + `"mobile-app: bundle"; ${why}; hint: --max-wait 0 waits without limit`);
        assert.equal(slots(box).length, 2);
    }
});

test("waitForSlot: the health gate holds a job out of an extra slot as out of any slot", async () => {
    const box = sandbox({ slots: 1, maxSlots: 2, health: { minFreeDiskGB: 12 } }), clock = fakeClock(), said = [];
    takeSlot(process.pid, "docs-site: build", 1, { startedAt: NOW - MINUTE }, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    const reading = { ...CALM, busyCpuPct: 10, diskGB: 3 };
    const got = await waitForSlot(waiter(box, { maxWait: 0.0001 }), { ...clock, readHealth: () => reading, say: (t) => said.push(t) });
    assert.equal(got.gaveUp, true);
    assert.equal(said.at(-1), "gave up: exit 75, position 1, 0 min waited; disk too low: 3.0 GB free, 12 GB needed; hint: --max-wait 0 waits without limit");
});

test("run and status: a job in an extra slot is journalled with extraSlot, and status counts it apart", async () => {
    const box = sandbox({ slots: 1, maxSlots: 2 }), clock = fakeClock();
    takeSlot(process.pid, "docs-site: build", 1, { startedAt: Date.now() - MINUTE }, box.ctx.files);
    const roomy = { ...CALM, busyCpuPct: 25 };
    const d = makeDeps(box, { now: clock.now, sleep: clock.sleep, readHealth: () => roomy });
    const done = join(box.work, "done");
    const run = settle(runCommand(["run", "--label", "shop-api: lint", "--", NODE, "-e", untilFile(done)], box.ctx, d.deps));
    await until(() => slots(box).some((s) => s.extra && s.pgid));
    const printed = [], asked = [];
    cmdStatus(box.ctx, { readHealth: (options) => { asked.push(options); return { ...roomy, busyCpuPct: 70 }; }, print: (t) => printed.push(t) });
    assert.deepEqual(asked, [{ limits: box.ctx.settings.health, cpuSince: null }], "with every extra slot taken, no CPU reading is asked for");
    assert.equal(printed[0], "slots: 2 taken (1 of 1 base, 1 extra), 0 waiting; "
        + "up to 2 while the CPU has room (maxSlots set in settings)");
    assert.match(printed[2], /^running "shop-api: lint": pid \d+, extra slot, kind lint, /);
    assert.equal(printed.at(-1), 'gate: shut; no free slot: 2 taken (1 of 1 base, 1 extra), by '
        + `${slots(box).map((s) => `"${s.label}"`).join(" and ")}; no extra slot: all 2 slots taken, extra ones included`);
    writeFileSync(done, "");
    assert.equal(await run.result, 0);
    assert.equal(d.said.includes("extra slot: starts beyond the 1 base slot while the CPU has room"), true);
    const [line] = journal(box);
    assert.deepEqual([line.outcome, line.extraSlot], ["ran", true]);
});

test("run: a job in a base slot is journalled without extraSlot", async () => {
    const box = sandbox({ slots: 1, maxSlots: 2 }), d = makeDeps(box, { readHealth: () => ({ ...CALM, busyCpuPct: 5 }) });
    assert.equal(await runCommand(["run", "--label", "shop-api: lint", "--", NODE, "-e", "process.exit(0)"], box.ctx, d.deps), 0);
    assert.equal("extraSlot" in journal(box)[0], false);
});

test("run: a folder handed to it is where the command starts, not the current folder", async () => {
    const box = sandbox(), d = makeDeps(box), seen = join(box.home, "seen");
    const script = `require("node:fs").writeFileSync(${JSON.stringify(seen)}, process.cwd())`;
    assert.notEqual(realpathSync(box.work), process.cwd());
    assert.equal(await runCommand(["run", "--label", "shop-api: lint", "--", NODE, "-e", script], box.ctx, d.deps), 0);
    assert.equal(readFileSync(seen, "utf8"), realpathSync(box.work));
    assert.equal(journal(box)[0].cwd, box.work);
});

test("run: a folder handed to it that is gone when the job starts: could-not-start, exit 127, the folder named and the slot freed", async () => {
    const box = sandbox(), d = makeDeps(box), ran = join(box.home, "ran");
    rmSync(box.work, { recursive: true });
    const script = `require("node:fs").writeFileSync(${JSON.stringify(ran)}, "")`;
    assert.equal(await runCommand(["run", "--label", "shop-api: lint", "--", NODE, "-e", script], box.ctx, d.deps), EXIT.noStart);
    assert.equal(existsSync(ran), false);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit]), [["could-not-start", 127]]);
    assert.deepEqual(d.said.filter((line) => line.startsWith("start failed")), [`start failed: exit 127, the folder ${box.work} is gone`]);
    assert.deepEqual([slots(box), d.clock.pending, d.signals.eventNames()], [[], [], []]);
});

test("run: a job whose end fields cannot be worked out ends as exit 4, not checked, and never as a pass", async () => {
    const box = sandbox({ slots: 1, maxSlots: 2 }), d = makeDeps(box, { readHealth: () => ({ ...CALM, busyCpuPct: 5 }) });
    const ctx = { ...box.ctx, endFields: () => { throw new Error("no fields"); } };
    for (const code of [0, 1]) {
        const words = ["run", "--label", `shop-api: own job ${code}`, "--", NODE, "-e", `process.exit(${code})`];
        assert.equal(await runCommand(words, ctx, d.deps), 4, `a job that exited ${code}`);
    }
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit, line.reason]), [
        ["ran", 4, { class: "not-checked" }], ["ran", 4, { class: "not-checked" }],
    ]);
    const plain = ["run", "--label", "shop-api: lint", "--", NODE, "-e", "process.exit(0)"];
    assert.equal(await runCommand(plain, { ...box.ctx, endFields: () => ({ note: "kept" }) }, d.deps), 0, "end fields that are given change no code");
    assert.deepEqual([journal(box).at(-1).exit, journal(box).at(-1).note], [0, "kept"]);
});

test("status: with extra slots on and a job in line, an open gate says why an extra slot is free", () => {
    const box = sandbox({ slots: 1, maxSlots: 3 }), printed = [];
    takeSlot(process.pid, "docs-site: build", 1, { startedAt: Date.now() - MINUTE }, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    const asked = [];
    cmdStatus(box.ctx, { readHealth: (options) => { asked.push(options); return { ...CALM, busyCpuPct: 31 }; }, print: (t) => printed.push(t) });
    assert.deepEqual(asked, [{ limits: box.ctx.settings.health, cpuSince: null, liveCpu: true }]);
    assert.deepEqual([printed[0], printed.at(-1)], [
        "slots: 1 of 1 taken, 1 waiting; up to 3 while the CPU has room (maxSlots set in settings)",
        "gate: open; extra slot free while the CPU has room: CPU 31% busy now, below 60%",
    ]);
});

test("status: with extra slots on and nobody in line, it takes no live CPU reading and says an extra slot waits for a job", () => {
    const box = sandbox({ slots: 1, maxSlots: 3 }), printed = [], asked = [];
    takeSlot(process.pid, "docs-site: build", 1, { startedAt: Date.now() - MINUTE }, box.ctx.files);
    cmdStatus(box.ctx, { readHealth: (options) => { asked.push(options); return { ...CALM, busyCpuPct: 31 }; }, print: (t) => printed.push(t) });
    assert.deepEqual(asked, [{ limits: box.ctx.settings.health, cpuSince: null }]);
    assert.deepEqual([printed[0], printed.at(-1)], [
        "slots: 1 of 1 taken, 0 waiting; up to 3 while the CPU has room (maxSlots set in settings)",
        'gate: shut; no free slot: 1 of 1 taken, by "docs-site: build"; an extra slot is judged on the live CPU reading once a job waits',
    ]);
});

// The default settings, with nothing set by the user, on a computer of 8 cores, so extra slots are on whatever this
// computer is.
const DEFAULT_PLAN = { userSet: { slots: false, maxSlots: false }, cores: 8 };
/** The probes of a calm computer, on a CPU clock that moves only while a reading waits. waits: each wait in ms. */
function calmProbes() {
    const m = { waits: [], cpuMs: 0 };
    m.probes = {
        load: () => ({ load: 0.5, cores: 8 }), memory: () => 70, disk: () => 100, battery: () => null,
        cpuTimes: () => ({ at: m.cpuMs, cpus: [{ times: { user: m.cpuMs / 5, nice: 0, sys: 0, idle: (m.cpuMs * 4) / 5, irq: 0 } }] }),
        wait: (ms) => { m.waits.push(ms); m.cpuMs += ms; },
    };
    return m;
}

test("run: with the default settings, a job that finds a base slot free takes no live CPU reading and does not wait for one", async () => {
    const box = sandbox({}, DEFAULT_PLAN), m = calmProbes(), asked = [];
    const read = (options) => { asked.push(options); return readHealth({ ...options, probes: m.probes }); };
    const d = makeDeps(box, { readHealth: runDeps(box.ctx, read).readHealth });
    assert.equal(await runCommand(["run", "--label", "docs-site: build", "--", NODE, "-e", "process.exit(0)"], box.ctx, d.deps), 0);
    assert.deepEqual([asked.map((options) => options.liveCpu), m.waits], [[undefined], []]);
});

test("status: with the default settings and a base slot free, it takes no live CPU reading and does not wait for one", () => {
    const box = sandbox({}, DEFAULT_PLAN), m = calmProbes(), asked = [], printed = [];
    takeSlot(process.pid, "docs-site: build", 1, { startedAt: Date.now() - MINUTE }, box.ctx.files);
    const read = (options) => { asked.push(options); return readHealth({ ...options, probes: m.probes }); };
    cmdStatus(box.ctx, { readHealth: read, print: (t) => printed.push(t) });
    assert.deepEqual([asked.map((options) => options.liveCpu), m.waits, printed.at(-1)], [[undefined], [], "gate: open"]);
});

test("waitForSlot: with the base slots taken, only the first in line asks the health reading for the live CPU reading", async () => {
    const box = sandbox({ slots: 1, maxSlots: 3 }), clock = fakeClock(), asked = [];
    takeSlot(process.pid, "docs-site: build", 1, { startedAt: NOW - MINUTE }, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    const readHealth = (options) => { asked.push(options); return { ...CALM, busyCpuPct: 20 }; };
    const got = await waitForSlot(waiter(box), { ...clock, readHealth, say: () => {} });
    assert.deepEqual([got.extra, asked], [true, [{ liveCpu: true }]]);
    const later = sandbox({ slots: 1, maxSlots: 3 }), seen = [];
    takeSlot(process.pid, "docs-site: build", 1, { startedAt: NOW - MINUTE }, later.ctx.files);
    enqueue(process.pid, "mobile-app: bundle", false, later.ctx.files, Date.now() - 1000);
    enqueue(process.pid + 1, "shop-api: lint", false, later.ctx.files);
    const second = await waitForSlot(waiter(later, { pid: process.pid + 1, maxWait: 0.0001 }), {
        ...fakeClock(), readHealth: (options) => { seen.push(options); return CALM; }, say: () => {},
    });
    assert.deepEqual([second.gaveUp, [...new Set(seen.map((options) => JSON.stringify(options)))]], [true, ["{}"]],
        "a waiter behind the first takes the plain reading at every poll");
});

test("waitForSlot: a job that takes a base slot freed a moment earlier is not marked as in an extra slot", async () => {
    const box = sandbox({ slots: 2, maxSlots: 3 }), clock = fakeClock();
    const first = takeSlot(process.pid, "docs-site: build", 2, { startedAt: NOW - MINUTE }, box.ctx.files);
    takeSlot(process.pid, "mobile-app: bundle", 2, { startedAt: NOW - MINUTE }, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    // The first job ends while this one reads the health, after it judged that an extra slot is free.
    const readHealth = () => { rmSync(first, { force: true }); return { ...CALM, busyCpuPct: 20 }; };
    const got = await waitForSlot(waiter(box), { ...clock, readHealth, say: () => {} });
    assert.deepEqual([got.slot, got.extra], [first, undefined]);
    assert.deepEqual(slots(box).map((s) => [s.label, s.extra]), [["shop-api: lint", undefined], ["mobile-app: bundle", undefined]]);
});

test("waitForSlot: a base slot freed while a job holds an extra slot is taken at once, also with the CPU busy", async () => {
    const box = sandbox({ slots: 2, maxSlots: 3 }), clock = fakeClock(), said = [];
    const first = takeSlot(process.pid, "docs-site: build", 3, { startedAt: NOW - MINUTE }, box.ctx.files);
    takeSlot(process.pid, "mobile-app: bundle", 3, { startedAt: NOW - MINUTE }, box.ctx.files);
    takeSlot(process.pid, "shop-api: e2e", 3, { startedAt: NOW - 1000, extra: true }, box.ctx.files);
    rmSync(first);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    const got = await waitForSlot(waiter(box, { maxWait: 0.0001 }), { ...clock, readHealth: () => ({ ...CALM, busyCpuPct: 95 }), say: (t) => said.push(t) });
    assert.deepEqual([got.slot, got.extra, got.tally, said], [first, undefined, {}, []]);
});

test("waitForSlot: held back only by the settle time, the first in line looks again as soon as it has passed", async () => {
    const box = sandbox({ slots: 2, maxSlots: 3, pollMs: 3000, extraSlotSettleSec: 10 }), clock = fakeClock(), naps = [];
    takeSlot(process.pid, "docs-site: build", 2, { startedAt: NOW - MINUTE }, box.ctx.files);
    takeSlot(process.pid, "mobile-app: bundle", 2, { startedAt: NOW - 8500 }, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    const sleep = async (ms) => { naps.push(ms); await clock.sleep(ms); };
    const got = await waitForSlot(waiter(box), { now: clock.now, sleep, readHealth: () => ({ ...CALM, busyCpuPct: 20 }), say: () => {} });
    assert.deepEqual([got.extra, naps], [true, [1500]]);
});

test("waitForSlot: a job that took an extra slot gives it back when another job took a base slot first inside the settle time", async () => {
    const box = sandbox({ slots: 2, maxSlots: 3, pollMs: 3000, extraSlotSettleSec: 10 }), clock = fakeClock(), naps = [], held = [];
    const first = takeSlot(process.pid, "docs-site: build", 2, { startedAt: NOW - MINUTE }, box.ctx.files);
    takeSlot(process.pid, "mobile-app: bundle", 2, { startedAt: NOW - MINUTE }, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    // While this job reads the health, the first job ends and a --priority job takes its base slot.
    let calls = 0;
    const readHealth = () => {
        if (calls++ === 0) {
            rmSync(first);
            takeSlot(process.pid, "docs-site: hotfix", 1, { startedAt: clock.now(), priority: true }, box.ctx.files);
        }
        return { ...CALM, busyCpuPct: 20 };
    };
    const sleep = async (ms) => { naps.push(ms); held.push(slots(box).map((s) => s.label).sort()); await clock.sleep(ms); };
    const got = await waitForSlot(waiter(box), { now: clock.now, sleep, readHealth, say: () => {} });
    assert.deepEqual(held[0], ["docs-site: hotfix", "mobile-app: bundle"], "the extra slot was given back");
    assert.deepEqual([got.extra, naps.reduce((a, b) => a + b, 0) >= 10_000], [true, true], "it waited the settle time");
});

// ---- the capacity plan ----

test("small computer: with 2 to 5 cores and nothing set, no extra slot, no live CPU reading, and today's lines", async () => {
    for (const cores of [2, 3, 4, 5]) {
        const box = sandbox({ pollMs: 3000 }, { userSet: { slots: false, maxSlots: false }, cores }), clock = fakeClock(), said = [], asked = [];
        assert.deepEqual([box.ctx.capacity.base, box.ctx.capacity.max, box.ctx.capacity.source], [2, 2, "cores"]);
        for (const label of ["docs-site: build", "mobile-app: bundle"]) takeSlot(process.pid, label, 2, { startedAt: NOW - 5 * MINUTE }, box.ctx.files);
        enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
        const readHealth = (options) => { asked.push(options); return { ...CALM, busyCpuPct: 3 }; };
        const naps = [];
        const sleep = async (ms) => { naps.push(ms); await clock.sleep(ms); };
        const got = await waitForSlot(waiter(box, { maxWait: 0.1 }), { now: clock.now, sleep, readHealth, say: (t) => said.push(t) });
        assert.equal(got.gaveUp, true, `${cores} cores`);
        assert.deepEqual([...new Set(asked.map((o) => JSON.stringify(o)))], ["{}"], "never asks for the live CPU reading");
        assert.deepEqual([...new Set(naps)], [3000], "polls at pollMs, with no settle-time nap");
        const full = 'no free slot: 2 of 2 taken, by "docs-site: build" and "mobile-app: bundle"';
        assert.deepEqual(said, [`in line: position 1, 0 min waited, wait limit 0.1 min; ${full}`,
            `gave up: exit 75, position 1, 0 min waited; ${full}; hint: --max-wait 0 waits without limit`]);
        assert.equal(slots(box).some((slot) => "extra" in slot), false);
        const printed = [];
        cmdStatus(box.ctx, { readHealth: () => ({ ...CALM, busyCpuPct: 3 }), print: (t) => printed.push(t) });
        assert.deepEqual([printed[0], printed.at(-1)], [
            `slots: 2 of 2 taken, 1 waiting; 2, this computer has ${cores} core${cores === 1 ? "" : "s"}`, `gate: shut; ${full}`,
        ]);
    }
});

test("small CPU budget: under 2 CPUs and nothing set, one slot, and status says why and how to set it", async () => {
    for (const [cores, cpuLimit, cpus] of [[1, null, "1 CPU"], [8, 1.5, "1.5 CPUs"], [64, 0.5, "0.5 CPUs"]]) {
        const box = sandbox({}, { userSet: { slots: false, maxSlots: false }, cores, cpuLimit }), clock = fakeClock(), said = [];
        assert.deepEqual([box.ctx.capacity.base, box.ctx.capacity.max], [1, 1], `${cores} cores, limit ${cpuLimit}`);
        takeSlot(process.pid, "docs-site: build", 1, { startedAt: NOW - 5 * MINUTE }, box.ctx.files);
        enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
        const got = await waitForSlot(waiter(box, { maxWait: 0.0001 }), { ...clock, readHealth: () => CALM, say: (t) => said.push(t) });
        assert.equal(got.gaveUp, true);
        assert.match(said.at(-1), /no free slot: 1 of 1 taken, by "docs-site: build"/);
        const printed = [];
        cmdStatus(box.ctx, { readHealth: () => CALM, print: (t) => printed.push(t) });
        assert.equal(printed[0], `slots: 1 of 1 taken, 1 waiting; 1, the CPU budget is ${cpus}, under 2; set slots in config.json for more`);
    }
    const set = sandbox({ slots: 2 }, { userSet: { slots: true, maxSlots: false }, cores: 8, cpuLimit: 1.5 });
    const printed = [];
    cmdStatus(set.ctx, { readHealth: () => CALM, print: (t) => printed.push(t) });
    assert.equal(printed[0], "slots: 0 of 2 taken, 0 waiting; 2, set in settings", "an explicit slots is never lowered");
});

test("run: with the default lowered to 1 and maxSlots set, an extra slot names the 1 base slot", async () => {
    const box = sandbox({ maxSlots: 2 }, { userSet: { slots: false, maxSlots: true }, cores: 8, cpuLimit: 1.5 }), clock = fakeClock();
    assert.deepEqual([box.ctx.settings.slots, box.ctx.capacity.base, box.ctx.capacity.max], [2, 1, 2]);
    takeSlot(process.pid, "docs-site: build", 1, { startedAt: Date.now() - MINUTE }, box.ctx.files);
    const d = makeDeps(box, { now: clock.now, sleep: clock.sleep, readHealth: () => ({ ...CALM, busyCpuPct: 25 }) });
    assert.equal(await runCommand(["run", "--label", "shop-api: lint", "--", NODE, "-e", "0"], box.ctx, d.deps), 0);
    assert.equal(d.said.includes("extra slot: starts beyond the 1 base slot while the CPU has room"), true, d.said.join("\n"));
});

test("capacity: slots set by the user without maxSlots is exactly that many on a many-core computer", async () => {
    const box = sandbox({ slots: 2 }, { userSet: { slots: true, maxSlots: false }, cores: 32 }), clock = fakeClock(), said = [];
    for (const label of ["docs-site: build", "mobile-app: bundle"]) takeSlot(process.pid, label, 2, { startedAt: NOW - 5 * MINUTE }, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    const got = await waitForSlot(waiter(box, { maxWait: 0.0001 }), { ...clock, readHealth: () => ({ ...CALM, busyCpuPct: 3 }), say: (t) => said.push(t) });
    assert.equal(got.gaveUp, true);
    assert.equal(said.at(-1), 'gave up: exit 75, position 1, 0 min waited; no free slot: 2 of 2 taken, by "docs-site: build" and '
        + '"mobile-app: bundle"; hint: --max-wait 0 waits without limit');
});

test("capacity: with the default settle time, an extra slot may start 5 s after the last start, a base refill included", async () => {
    // A light job that started in a base slot 6 s ago: with a settle time of 10 s every start, base refills included,
    // held the next extra slot back so long that light work never got more than one extra slot at a time.
    const box = sandbox({}, { userSet: { slots: false, maxSlots: false }, cores: 12 }), clock = fakeClock();
    takeSlot(process.pid, "docs-site: lint", 2, { startedAt: NOW - MINUTE }, box.ctx.files);
    takeSlot(process.pid, "mobile-app: lint", 2, { startedAt: NOW - 6000 }, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    const got = await waitForSlot(waiter(box, { maxWait: 0.0001 }), { ...clock, readHealth: () => ({ ...CALM, busyCpuPct: 20 }), say: () => {} });
    assert.equal(got.extra, true);
});

test("capacity: with nothing set on a many-core computer, the next job takes an extra slot up to half the cores", async () => {
    const box = sandbox({}, { userSet: { slots: false, maxSlots: false }, cores: 12 }), clock = fakeClock();
    assert.deepEqual([box.ctx.capacity.max, box.ctx.capacity.reason], [6, "up to 6 while the CPU has room (half of 12 cores)"]);
    const labels = ["docs-site: build", "mobile-app: bundle", "shop-api: e2e", "shop-api: unit tests", "docs-site: lint", "mobile-app: lint"];
    for (const [n, label] of labels.entries()) takeSlot(process.pid, label, n + 1, { startedAt: NOW - 5 * MINUTE }, box.ctx.files);
    assert.equal(slots(box).length, 6);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    const said = [];
    const full = await waitForSlot(waiter(box, { maxWait: 0.0001 }), { ...clock, readHealth: () => ({ ...CALM, busyCpuPct: 3 }), say: (t) => said.push(t) });
    assert.equal(full.gaveUp, true);
    assert.match(said.at(-1), /no extra slot: all 6 slots taken, extra ones included; hint:/);
    rmSync(join(box.home, "slots", "slot-4.json"));
    const got = await waitForSlot(waiter(box), { ...clock, readHealth: () => ({ ...CALM, busyCpuPct: 3 }), say: () => {} });
    assert.deepEqual([got.extra, got.slot.endsWith("slot-4.json")], [true, true]);
});

// ---- waking a waiting job: watchers on fakeWatch, settle timers on fakeTimers, and polls that end only when the
// test ends them, so nothing here passes because a poll happened to pass ----

function wakeKit() {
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
const state = (promise) => Promise.race([promise.then(() => "ended", () => "ended"), new Promise((r) => setImmediate(() => r("waiting")))]);
const slotDeps = (kit, fields = {}) => ({
    now: () => NOW, sleep: kit.sleep, readHealth: () => CALM, say: () => {}, leaving: kit.leaving, watchFolders: kit.watchFolders, ...fields,
});

test("waitForSlot: a freed slot starts the next job at once, with no poll having passed", async () => {
    const box = sandbox({ slots: 1 }), kit = wakeKit();
    const blocker = takeSlot(process.pid, "docs-site: build", 1, {}, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    const waiting = waitForSlot(waiter(box), slotDeps(kit));
    try {
        await until(() => kit.polls.length === 1);
        assert.deepEqual(kit.opened, [[box.ctx.files.slots, box.ctx.files.waitingLine]], "the slots and the line are watched");
        rmSync(blocker);
        kit.change(box.ctx.files.slots, "slot-0.json");
        assert.equal(await state(waiting), "ended");
        const got = await waiting;
        assert.deepEqual([typeof got.slot, kit.polls.length, kit.polls[0].ms, kit.polls[0].signal.aborted], ["string", 1, 60, true]);
        assert.deepEqual([kit.w.live(), kit.timers.pending], [[], []], "every watcher and timer is closed");
    } finally { kit.stop(); }
});

test("waitForSlot: a slot freed while the job looks at the line, before it waits, starts it with no poll having passed", async () => {
    const box = sandbox({ slots: 1 }), kit = wakeKit();
    const blocker = takeSlot(process.pid, "docs-site: build", 1, {}, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    let looks = 0;
    // The first look reads the health for the line it prints; the slot is given back right then, after the slots were read.
    const readHealth = () => {
        if (++looks === 1) { rmSync(blocker); kit.w.emit(box.ctx.files.slots, "slot-0.json"); }
        return CALM;
    };
    const waiting = waitForSlot(waiter(box), slotDeps(kit, { readHealth }));
    try {
        await until(() => kit.polls.length === 1);
        assert.deepEqual(kit.timers.pending, [SETTLE_MS], "the change before the wait is remembered");
        kit.timers.fire();
        const got = await waiting;
        assert.deepEqual([typeof got.slot, kit.polls.length, kit.polls[0].signal.aborted], ["string", 1, true]);
    } finally { kit.stop(); }
});

test("waitForSlot: a woken look that finds the slots full reads no health and is followed by a full poll", async () => {
    const box = sandbox({ slots: 1 }), kit = wakeKit();
    takeSlot(process.pid, "docs-site: build", 1, {}, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    let readings = 0;
    const waiting = waitForSlot(waiter(box), slotDeps(kit, { readHealth: () => { readings++; return CALM; } }));
    try {
        await until(() => kit.polls.length === 1);
        assert.equal(readings, 1, "the first look reads the health for the line it prints");
        enqueue(process.pid, "mobile-app: lint", false, box.ctx.files);
        kit.change(box.ctx.files.waitingLine, "1700000000000-4242.json");
        await until(() => kit.polls.length === 2);
        assert.deepEqual([readings, kit.polls[1].ms, kit.timers.pending], [1, 60, []]);
        assert.equal(await state(waiting), "waiting", "a look that changes nothing for the job ends in a normal wait");
    } finally { kit.stop(); }
    assert.equal((await waiting).left, "SIGTERM");
});

test("waitForSlot: what it writes itself in a look, a pruned ticket and an extra slot taken and given back, does not end its nap", async () => {
    const box = sandbox({ slots: 2, maxSlots: 3, extraSlotSettleSec: 10 }), kit = wakeKit();
    const { slots: slotsDir, waitingLine } = box.ctx.files;
    const first = takeSlot(process.pid, "docs-site: build", 2, { startedAt: NOW - MINUTE }, box.ctx.files);
    takeSlot(process.pid, "mobile-app: bundle", 2, { startedAt: NOW - MINUTE }, box.ctx.files);
    const stale = enqueue(2 ** 30 + 9, "docs-site: lint", false, box.ctx.files, Date.now() - 5000);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    // While this job reads the health, the first job ends and a --priority job takes its base slot, so the extra slot
    // this job then takes is given back.
    let calls = 0;
    const readHealth = () => {
        if (calls++ === 0) {
            rmSync(first);
            takeSlot(process.pid, "docs-site: hotfix", 1, { startedAt: NOW, priority: true }, box.ctx.files);
        }
        return { ...CALM, busyCpuPct: 20 };
    };
    const waiting = waitForSlot(waiter(box), slotDeps(kit, { readHealth }));
    try {
        await until(() => kit.polls.length === 1);
        assert.deepEqual([existsSync(stale), slots(box).map((s) => s.label).sort()], [false, ["docs-site: hotfix", "mobile-app: bundle"]],
            "the look pruned the stale ticket and gave the extra slot back");
        // The events the folders give for those writes: the ticket removed, slot-2 linked and removed.
        kit.w.emit(waitingLine, stale.split("/").at(-1));
        kit.w.emit(slotsDir, "slot-2.json");
        kit.w.emit(slotsDir, "slot-2.json");
        assert.deepEqual([kit.timers.made, await state(waiting), kit.polls.length], [0, "waiting", 1], "no settle timer and no new look");
        // The other job's change in that look still wakes it, and that look ends in a normal wait.
        kit.change(slotsDir, "slot-0.json");
        await until(() => kit.polls.length === 2);
        assert.deepEqual([kit.timers.pending, await state(waiting)], [[], "waiting"]);
    } finally { kit.stop(); }
    assert.equal((await waiting).left, "SIGTERM");
});

test("waitForSlot: with a bad health reading a freed slot does not start the job; the poll starts it once the reading is good", async () => {
    const box = sandbox({ slots: 1, health: { minFreeDiskGB: 12 } }), kit = wakeKit();
    const blocker = takeSlot(process.pid, "docs-site: build", 1, {}, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    let reading = { ...CALM, diskGB: 3 };
    const waiting = waitForSlot(waiter(box), slotDeps(kit, { readHealth: () => reading }));
    try {
        await until(() => kit.polls.length === 1);
        rmSync(blocker);
        kit.change(box.ctx.files.slots, "slot-0.json");
        await until(() => kit.polls.length === 2);
        assert.deepEqual([slots(box), await state(waiting)], [[], "waiting"], "the health gate holds it as before");
        reading = CALM;
        const made = kit.timers.made;
        kit.polls[1].end();
        const got = await waiting;
        assert.deepEqual([typeof got.slot, kit.polls.length, kit.timers.made], ["string", 2, made], "started on the poll, with no event");
    } finally { kit.stop(); }
});

test("waitForSlot: the wait limit still ends a wait that watches, and closes every watcher and timer", async () => {
    const box = sandbox({ slots: 1 }), kit = wakeKit();
    takeSlot(process.pid, "docs-site: build", 1, {}, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    let now = NOW;
    const sleep = async (ms) => { now += ms; };
    const got = await waitForSlot(waiter(box, { maxWait: 0.003 }), slotDeps(kit, { now: () => now, sleep }));
    assert.deepEqual([got.gaveUp, kit.opened.length, kit.w.made.length, kit.w.live(), kit.timers.pending], [true, 1, 2, [], []]);
});

test("waitForSlot: a signal still takes a watching job out of the line, and its watchers are closed", async () => {
    const box = sandbox({ slots: 1 }), kit = wakeKit();
    takeSlot(process.pid, "docs-site: build", 1, {}, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    const waiting = waitForSlot(waiter(box), slotDeps(kit));
    await until(() => kit.polls.length === 1);
    kit.stop();
    assert.deepEqual(await waiting, { left: "SIGTERM", tally: {} });
    assert.deepEqual([kit.w.made.length, kit.w.live()], [2, []]);
});

test("waitForSlot: an exception from the health gate closes the watchers before it is passed on", async () => {
    const box = sandbox({ slots: 1 }), kit = wakeKit();
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    const readHealth = () => { throw new Error("the health probe failed"); };
    await assert.rejects(waitForSlot(waiter(box), slotDeps(kit, { readHealth })), /the health probe failed/);
    assert.deepEqual([kit.w.made.length, kit.w.live()], [2, []]);
});

test("waitForSlot: when a slot is freed every waiter may wake, and still they start in line order, one per free slot", async () => {
    const box = sandbox({ slots: 1 }), kit = wakeKit();
    const blocker = takeSlot(process.pid, "docs-site: build", 1, {}, box.ctx.files);
    const jobs = ["first", "second", "third"].map((name, n) => {
        const pid = track(spawn(NODE, ["-e", FOREVER], { stdio: "ignore" })).pid;
        const ticket = enqueue(pid, `shop-api: ${name}`, false, box.ctx.files, Date.now() - 3000 + n);
        return { pid, ticket, name };
    });
    const waits = jobs.map((job) => waitForSlot(waiter(box, { pid: job.pid, label: `shop-api: ${job.name}` }), slotDeps(kit)));
    const started = [];
    const holders = () => slots(box).map((s) => jobs.find((job) => job.pid === s.pid)?.name ?? "blocker");
    try {
        await until(() => kit.polls.length === 3);
        let free = blocker;
        for (const job of jobs) {
            rmSync(free);
            kit.change(box.ctx.files.slots, "slot-0.json");
            const states = await Promise.all(waits.map(state));
            const now = jobs.filter((_, n) => states[n] === "ended" && !started.includes(jobs[n].name)).map((j) => j.name);
            started.push(...now);
            assert.deepEqual([now, holders()], [[job.name], [job.name]], "one job starts, the first in line, and holds the only slot");
            free = (await waits[jobs.indexOf(job)]).slot;
            rmSync(job.ticket);
        }
        assert.deepEqual(started, ["first", "second", "third"]);
    } finally { kit.stop(); }
});

test("run: a nested run starts as soon as its parent's place is freed, with no poll having passed", async () => {
    const { box, blocker } = fullPlacesBox({ pollMs: 60_000 }), kit = wakeKit();
    const d = nestedDeps(box, { sleep: kit.sleep, watchFolders: kit.watchFolders });
    const run = settle(runCommand(["run", "--label", "docs-site: unit tests", "--max-wait", "0", "--", NODE, "-e", "process.exit(0)"], box.ctx, d.deps));
    const started = "starts now that a nested place is free: no slot, no place in line, no health gate";
    try {
        await until(() => d.said.length === 1 && kit.polls.length === 1);
        const { places: placesDir, nested, slots: slotsDir } = box.ctx.files;
        assert.deepEqual(kit.opened, [[placesDir, nested, slotsDir]], "the places, the nested notes and the slots are watched");
        rmSync(blocker);
        kit.change(placesDir, blocker.split("/").at(-1));
        await new Promise((r) => setImmediate(r));
        assert.equal(d.said.at(-1), `nested: inside "docs-site: test suite", pid ${process.ppid}; ${started}`);
        assert.equal(await run.result, 0);
        assert.deepEqual([kit.polls.length, kit.polls[0].ms, kit.polls[0].signal.aborted, kit.w.live()], [1, 60_000, true, []]);
    } finally {
        if (!run.done) { kit.stop(); d.signals.emit("SIGTERM"); }
    }
});

test("run: a nested run that prunes a dead run's note in its look is not woken by that removal", async () => {
    const { box } = fullPlacesBox({ pollMs: 60_000 }), kit = wakeKit();
    const parent = JSON.parse(readFileSync(join(box.home, "slots", "slot-0.json"), "utf8"));
    const dead = addNested(2 ** 30 + 9, "docs-site: lint", { marker: "slot-0", pid: parent.pid, born: parent.born }, box.ctx.files, { waiting: true });
    const d = nestedDeps(box, { sleep: kit.sleep, watchFolders: kit.watchFolders });
    const run = settle(runCommand(["run", "--label", "docs-site: unit tests", "--max-wait", "0", "--", NODE, "-e", "process.exit(0)"], box.ctx, d.deps));
    try {
        await until(() => kit.polls.length === 1);
        assert.equal(existsSync(dead), false, "the look pruned the dead run's note");
        kit.w.emit(box.ctx.files.nested, dead.split("/").at(-1));
        assert.deepEqual([kit.timers.made, kit.polls.length, run.done], [0, 1, false], "no settle timer and no new look");
    } finally {
        kit.stop();
        d.signals.emit("SIGTERM");
    }
    assert.equal(await run.result, EXIT.left);
});

test("run: a nested run that waits for a place closes its watchers when it gives up and when a signal takes it out", async () => {
    const args = ["run", "--label", "docs-site: unit tests", "--max-wait", "0.5", "--", NODE, "-e", "process.exit(0)"];
    const limited = fullPlacesBox(), kit = wakeKit();
    let now = NOW;
    const sleep = async (ms) => { now += ms; };
    const d = nestedDeps(limited.box, { now: () => now, sleep, watchFolders: kit.watchFolders, spawn: assert.fail });
    assert.equal(await runCommand(args, limited.box.ctx, d.deps), EXIT.gaveUp);
    assert.deepEqual([kit.opened.length, kit.w.made.length, kit.w.live(), kit.timers.pending], [1, 3, [], []]);
    const left = fullPlacesBox(), other = wakeKit();
    const e = nestedDeps(left.box, { sleep: other.sleep, watchFolders: other.watchFolders, spawn: assert.fail });
    const run = settle(runCommand(args, left.box.ctx, e.deps));
    await until(() => other.polls.length === 1);
    e.signals.emit("SIGTERM");
    other.stop();
    assert.equal(await run.result, EXIT.left);
    assert.deepEqual([other.w.made.length, other.w.live()], [3, []]);
});

// A wait that a change ends is booked like one a poll ends: the time from the start of the nap to its end, per gate.
test("waitForSlot: a nap a freed slot ends is booked to the slots, and so is one a change before the nap ends", async () => {
    for (const before of [false, true]) {
        const box = sandbox({ slots: 1 }), kit = wakeKit();
        let now = NOW;
        const blocker = takeSlot(process.pid, "docs-site: build", 1, {}, box.ctx.files);
        enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
        let looks = 0;
        // The first look reads the health for the line it prints; with before, the slot is given back right then.
        const readHealth = () => {
            if (before && ++looks === 1) { rmSync(blocker); kit.w.emit(box.ctx.files.slots, "slot-0.json"); }
            return CALM;
        };
        const waiting = waitForSlot(waiter(box), slotDeps(kit, { now: () => now, readHealth }));
        try {
            await until(() => kit.polls.length === 1);
            now += 4000;
            if (before) kit.timers.fire();
            else { rmSync(blocker); kit.change(box.ctx.files.slots, "slot-0.json"); }
            const got = await waiting;
            assert.deepEqual([typeof got.slot, got.tally, kit.polls.length], ["string", { slots: 4000 }, 1], `before: ${before}`);
        } finally { kit.stop(); }
    }
});

test("run: a nested run's wait for a place that a change ends is journalled under nested, also when its parent ended", async () => {
    for (const how of ["place freed", "parent ended", "place freed before the nap"]) {
        const { box, blocker } = fullPlacesBox({ pollMs: 60_000 }), kit = wakeKit();
        const { places: placesDir, slots: slotsDir } = box.ctx.files;
        let now = NOW;
        // The nested run says its place in line just before its first nap; with the third way, the place is freed then.
        const said = [];
        const say = (text) => {
            said.push(text);
            if (how === "place freed before the nap" && said.length === 1) { rmSync(blocker); kit.w.emit(placesDir, blocker.split("/").at(-1)); }
        };
        const d = nestedDeps(box, { now: () => now, sleep: kit.sleep, watchFolders: kit.watchFolders, readHealth: () => CALM, say });
        const run = settle(runCommand(["run", "--label", "docs-site: unit tests", "--max-wait", "0", "--", NODE, "-e", "process.exit(0)"], box.ctx, d.deps));
        try {
            await until(() => kit.polls.length === 1);
            assert.match(said[0], /^in line for a nested place: position 1, /);
            now += 3 * MINUTE;
            if (how === "place freed") { rmSync(blocker); kit.change(placesDir, blocker.split("/").at(-1)); }
            else if (how === "parent ended") kit.change(slotsDir, rmParentSlot(box));
            else kit.timers.fire();
            assert.equal(await run.result, 0, how);
            const [line] = journal(box);
            assert.deepEqual([line.outcome, line.nested ?? false, line.waitBy.nested], ["ran", how !== "parent ended", 3], how);
        } finally {
            if (!run.done) { kit.stop(); d.signals.emit("SIGTERM"); }
        }
    }
});

// ---- realDeps ----

test("realDeps: the real command reads git and stores notices through the same deps the tests replace", () => {
    const real = realDeps({ readHealth: () => CALM, notify: () => {}, after: () => null });
    assert.deepEqual([real.gitState, real.addNotice, real.signals], [gitState, addNotice, process]);
});

test("realDeps: a wait sleeps on a timer it can cut short, and watches its folders with watchChanges", () => {
    const real = realDeps({ readHealth: () => CALM, notify: () => {}, after: () => null });
    assert.deepEqual([real.sleep, real.watchFolders], [sleepMs, watchChanges]);
});

// ---- journalWriter ----

test("journalWriter: note() fills in the start, commit, wait and details, and finish() writes one line", () => {
    const box = sandbox();
    const writer = journalWriter({
        label: "docs-site: build", folder: "docs-site", cwd: box.work, priority: false, queuedAt: NOW,
        command: "pnpm run build", details: { kind: "build" }, file: box.ctx.files.journal, now: () => NOW + 3 * MINUTE,
        pid: 4321,
    });
    writer.note({ commit: { head: "ab12cd34ef", clean: true }, tally: { slots: 60_000 } });
    writer.note({ startedAt: NOW + MINUTE, details: { kind: "lint" } });
    writer.finish("ran", 0);
    writer.finish("ran", 1);
    const lines = journal(box);
    const facts = (line) => [line.outcome, line.exit, line.head, line.clean, line.waitBy.slots, line.runMin, line.kind, line.pid];
    assert.deepEqual(lines.map(facts), [["ran", 0, "ab12cd34ef", true, 1, 2, "lint", 4321]]);
});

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

test("runJob: a TERM with a cancel request takes the run-limit stop: TERM, KILL after the grace, the backstop, exit 8", async () => {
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
    assert.deepEqual([line.outcome, line.exit, line.cancelledAt], ["cancelled", 8, new Date(NOW).toISOString()]);
    assert.deepEqual([line.reason, line.signal], [undefined, undefined], "no failure reason and no stop signal");
    assert.deepEqual(job.said, ["cancelled: exit 8, stopped after 0 min run, as dotime-queue cancel asked; journalled as cancelled and not as failed"]);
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

// ---- nested runs: this file's parent stands in for the queue process of the outer job ----

const nestedNotes = (box) => {
    try { return readdirSync(join(box.home, "nested")); } catch { return []; }
};
const places = (box) => {
    try { return readdirSync(join(box.home, "places")); } catch { return []; }
};
/** A sandbox whose only slot is held by an ancestor of this process, and deps whose environment names that slot. The
 *  slot file carries the start time and process group a real holder has. */
function nestedBox() {
    const box = sandbox({ slots: 1 });
    const born = Date.now() - parseElapsed(probeProcessAges([process.ppid])).get(process.ppid) * 1000;
    takeSlot(process.ppid, "docs-site: test suite", 1, { born, pgid: probeGroupOf(process.ppid) }, box.ctx.files);
    return box;
}
const nestedDeps = (box, overrides = {}) => makeDeps(box, { env: { DOTIME_JOB: "slot-0" }, readHealth: assert.fail, ...overrides });

test("run: a nested run takes no slot, joins no line, skips the gate, passes the markers on and journals nested", async () => {
    const box = nestedBox(), seen = join(box.work, "marker"), d = nestedDeps(box);
    const script = `require("node:fs").writeFileSync(${JSON.stringify(seen)}, process.env.DOTIME_JOB + " " + process.env.DOTIME_PARENT)`;
    const args = ["run", "--label", "docs-site: unit tests", "--max-wait", "0.01", "--", NODE, "-e", script];
    assert.equal(await runCommand(args, box.ctx, d.deps), 0);
    assert.equal(readFileSync(seen, "utf8"), `slot-0 nested-${process.pid}`,
        "the outer slot stays in DOTIME_JOB, and a run nested one level deeper finds this run as its parent");
    assert.deepEqual(d.said, [`nested: inside "docs-site: test suite", pid ${process.ppid}; starts at once: no slot, no place in line, no health gate`]);
    const [line] = journal(box);
    assert.deepEqual([line.outcome, line.exit, line.nested, line.waitBy, line.waitMin, typeof line.startedAt], ["ran", 0, true, {}, 0, "string"]);
    assert.deepEqual(slots(box).map((slot) => slot.pid), [process.ppid]);
    assert.deepEqual([readdirSync(join(box.home, "line")), nestedNotes(box), places(box), d.signals.eventNames()], [[], [], [], []]);
});

test("run: a nested run notes its start before its command starts, so the settle time of extra slots counts it at once", async () => {
    const box = nestedBox(), noted = [];
    const d = makeDeps(box, { env: { DOTIME_JOB: "slot-0" }, readHealth: assert.fail });
    const spawnJob = d.deps.spawn;
    d.deps.spawn = (...args) => {
        noted.push(...readdirSync(join(box.home, "nested")).map((name) => JSON.parse(readFileSync(join(box.home, "nested", name), "utf8"))));
        return spawnJob(...args);
    };
    const args = ["run", "--label", "docs-site: unit tests", "--max-wait", "0.01", "--", NODE, "-e", "process.exit(0)"];
    assert.equal(await runCommand(args, box.ctx, d.deps), 0);
    assert.deepEqual(noted.map((note) => [note.waiting, Number.isFinite(note.startedAt)]), [[undefined, true]]);
});

test("run: a nested run keeps the repeated-failure stop and its own run limit", async () => {
    const box = nestedBox(), failing = ["run", "--label", "shop-api: unit tests", "--", NODE, "-e", "process.exit(4)"];
    for (const attempt of [1, 2]) assert.equal(await runCommand(failing, box.ctx, nestedDeps(box).deps), 4, `attempt ${attempt}`);
    const refused = nestedDeps(box);
    assert.equal(await runCommand(failing, box.ctx, refused.deps), EXIT.refused);
    assert.equal(refused.said.at(-1).startsWith("refused: exit 3; same check failed twice on unchanged code: "), true);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit, line.nested]), [["ran", 4, true], ["ran", 4, true], ["refused", 3, true]]);
    const pidFile = join(box.work, "job.pid"), limited = nestedDeps(box);
    const run = settle(runCommand(["run", "--label", "shop-api: e2e", "--max-run", "2", "--", NODE, "-e", savePid(pidFile)], box.ctx, limited.deps));
    await until(() => existsSync(pidFile));
    assert.deepEqual(limited.clock.advanceTo(2), [2]);
    assert.equal(await run.result, EXIT.timedOut);
    await until(() => !alive(pidIn(pidFile)), 3000);
    assert.deepEqual([journal(box).at(-1).outcome, journal(box).at(-1).nested, nestedNotes(box)], ["timed-out", true, []]);
});

test("run: a signal reaches a nested job, which is journalled as stopped", async () => {
    const box = nestedBox(), pidFile = join(box.work, "job.pid"), d = nestedDeps(box);
    const run = settle(runCommand(["run", "--label", "docs-site: unit tests", "--", NODE, "-e", savePid(pidFile)], box.ctx, d.deps));
    await until(() => existsSync(pidFile));
    d.signals.emit("SIGTERM");
    assert.equal(await run.result, 1);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.signal, line.nested]), [["stopped", "SIGTERM", true]]);
    assert.deepEqual([nestedNotes(box), d.signals.eventNames()], [[], []]);
});

/** A nested sandbox with nestedPerJob 1 whose one place under the outer job is held by this file's parent. */
function fullPlacesBox(config = {}) {
    const box = sandbox({ slots: 1, nestedPerJob: 1, ...config });
    const born = Date.now() - parseElapsed(probeProcessAges([process.ppid])).get(process.ppid) * 1000;
    const slot = takeSlot(process.ppid, "docs-site: test suite", 1, { born, pgid: probeGroupOf(process.ppid) }, box.ctx.files);
    const outer = JSON.parse(readFileSync(slot, "utf8"));
    const blocker = takePlace(process.ppid, "docs-site: lint", placeKey({ file: slot, born: outer.born }), 1, box.ctx.files);
    return { box, blocker };
}
/** Ends the parent of fullPlacesBox() as far as the queue can tell: its slot is gone. Gives the slot's file name. */
const rmParentSlot = (box) => { rmSync(join(box.home, "slots", "slot-0.json")); return "slot-0.json"; };

test("run: a nested run whose parent's places are all taken waits for one, and gives up with exit 75 at its wait limit", async () => {
    const { box, blocker } = fullPlacesBox({ pollMs: 3000 }), clock = fakeClock();
    const d = nestedDeps(box, { now: clock.now, sleep: clock.sleep, spawn: assert.fail });
    const args = ["run", "--label", "docs-site: unit tests", "--max-wait", "0.5", "--", NODE, "-e", "process.exit(0)"];
    assert.equal(await runCommand(args, box.ctx, d.deps), EXIT.gaveUp);
    const why = `no free nested place: 1 of 1 taken under "docs-site: test suite", pid ${process.ppid}`;
    assert.deepEqual(d.said, [
        `in line for a nested place: position 1, 0 min waited, wait limit 0.5 min; ${why}`,
        `gave up: exit 75, nested position 1, 1 min waited; ${why}; hint: --max-wait 0 waits without limit, and nestedPerJob in config.json sets the places`,
    ]);
    const [line] = journal(box);
    assert.deepEqual([line.outcome, line.exit, line.nested, line.startedAt, line.waitBy], ["gave-up", 75, true, null, { nested: 0.5 }]);
    assert.equal(line.waitMin, 0.5, "the wait is journalled");
    assert.deepEqual([nestedNotes(box), places(box), readdirSync(join(box.home, "line")), d.signals.eventNames()], [[], [blocker.split("/").at(-1)], [], []]);
    assert.deepEqual(slots(box).map((slot) => slot.pid), [process.ppid], "no slot was taken or freed");
});

test("run: a nested run that waits for a place starts once its parent's place is freed, without the health gate", async () => {
    const { box, blocker } = fullPlacesBox(), d = nestedDeps(box);
    const run = settle(runCommand(["run", "--label", "docs-site: unit tests", "--max-wait", "0", "--", NODE, "-e", "process.exit(0)"], box.ctx, d.deps));
    await until(() => d.said.length === 1);
    assert.equal(nestedNotes(box).length, 1);
    assert.equal(JSON.parse(readFileSync(join(box.home, "nested", nestedNotes(box)[0]), "utf8")).waiting, true);
    assert.equal(run.done, false);
    rmSync(blocker);
    assert.equal(await run.result, 0);
    const started = "starts now that a nested place is free: no slot, no place in line, no health gate";
    assert.equal(d.said.at(-1), `nested: inside "docs-site: test suite", pid ${process.ppid}; ${started}`);
    assert.deepEqual([journal(box)[0].outcome, journal(box)[0].nested, nestedNotes(box), places(box)], ["ran", true, [], []]);
});

test("run: a nested run whose parent ends while it waits for a place stops waiting and joins the line as a normal run", async () => {
    const { box, blocker } = fullPlacesBox(), other = track(spawn(NODE, ["-e", FOREVER], { stdio: "ignore" }));
    const d = nestedDeps(box, { readHealth: () => CALM });
    const run = settle(runCommand(["run", "--label", "docs-site: unit tests", "--max-wait", "0", "--", NODE, "-e", "process.exit(0)"], box.ctx, d.deps));
    await until(() => d.said.length === 1);
    // The parent ends: its place is freed and another job takes its slot.
    rmSync(join(box.home, "slots", "slot-0.json"));
    takeSlot(other.pid, "shop-api: e2e", 1, {}, box.ctx.files);
    rmSync(blocker);
    await until(() => d.said.some((line) => line.startsWith("in line: position 1")));
    const gone = `parent gone: "docs-site: test suite", pid ${process.ppid}, ended while this run waited for a nested place`;
    assert.equal(d.said[1], `${gone}; joins the line as a normal run`);
    assert.equal(d.said[2].endsWith('no free slot: 1 of 1 taken, by "shop-api: e2e"'), true, d.said[2]);
    assert.equal(run.done, false, "it waits for the slot and does not run beside the job in it");
    assert.deepEqual([nestedNotes(box), places(box), readdirSync(join(box.home, "line")).length], [[], [], 1]);
    other.kill("SIGKILL");
    assert.equal(await run.result, 0);
    const [line] = journal(box);
    assert.deepEqual([line.outcome, line.exit, line.nested, Object.keys(line.waitBy).sort()], ["ran", 0, undefined, ["nested", "slots"]]);
    assert.deepEqual([slots(box), nestedNotes(box), places(box), readdirSync(join(box.home, "line")), d.signals.eventNames()], [[], [], [], [], []]);
});

test("run: a signal while a nested run waits for a place ends it with 130 and leaves no place, note or line entry", async () => {
    const { box, blocker } = fullPlacesBox(), d = nestedDeps(box, { spawn: assert.fail });
    const run = settle(runCommand(["run", "--label", "docs-site: unit tests", "--max-wait", "0", "--", NODE, "-e", "process.exit(0)"], box.ctx, d.deps));
    await until(() => d.said.length === 1);
    d.signals.emit("SIGTERM");
    assert.equal(await run.result, EXIT.left);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit, line.signal, line.nested]), [["left", 130, "SIGTERM", true]]);
    assert.deepEqual([nestedNotes(box), places(box), readdirSync(join(box.home, "line")), d.signals.eventNames()], [[], [blocker.split("/").at(-1)], [], []]);
});

// ---- a `run` that stands still between starting the job and noting the job's process group in its slot ----

/** A spawn that starts the job and then holds this process still for ms before it hands the child back, as a busy
 *  computer can hold a `run` between the two. */
const lateSpawn = (spawnJob, ms = 300) => (...args) => {
    const child = spawnJob(...args);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    return child;
};

test("run: a run of the queue inside a job is nested in it even when the job's process group reaches its slot late", async () => {
    const box = sandbox({ slots: 1 }), d = makeDeps(box);
    // The inner run is the real command, which reads its settings from the state folder: one slot, held by its parent.
    writeFileSync(join(box.home, "config.json"), JSON.stringify({ slots: 1, maxSlots: 1, pollMs: 60 }));
    d.deps.spawn = lateSpawn(d.deps.spawn);
    const cli = fileURLToPath(new URL("./cli.mjs", import.meta.url));
    const inner = [NODE, cli, "run", "--label", "docs-site: unit tests", "--max-wait", "0.01", "--", NODE, "-e", "process.exit(0)"];
    const ctx = { ...box.ctx, runIn: box.work, jobEnv: { DOTIME_HOME: box.home } };
    const exit = await runCommand(["run", "--label", "docs-site: test suite", "--", ...inner], ctx, d.deps);
    assert.deepEqual(journal(box).map((line) => [line.label, line.outcome, line.exit, line.nested ?? false]), [
        ["docs-site: unit tests", "ran", 0, true], ["docs-site: test suite", "ran", 0, false],
    ], "a run that did not find its parent's slot waits for the one slot and gives up with exit 75");
    assert.equal(exit, 0);
    assert.deepEqual([slots(box), nestedNotes(box), d.signals.eventNames()], [[], [], []]);
});

// ---- runCommand, with a made-up reading or a clock moved by hand ----

test("run: when the wait limit runs out, exit 75 names each health reading that kept the gate shut", async () => {
    const box = sandbox({ health: { loadPerCore: 2, minFreeDiskGB: 12 } }), clock = fakeClock();
    const reading = { load: 50, cores: 4, freePct: 70, diskGB: 0, battery: null };
    const d = makeDeps(box, { now: clock.now, sleep: clock.sleep, readHealth: () => reading, spawn: assert.fail });
    const code = await runCommand(["run", "--label", "docs-site: build", "--max-wait", "0.01", "--", NODE, "-e", "console.log('started')"], box.ctx, d.deps);
    assert.equal(code, 75);
    const why = "load too high: 50.0 now, 8.0 allowed; disk too low: 0.0 GB free, 12 GB needed";
    const hint = "; hint: the job starts once there is more free disk; to start with less, lower health.minFreeDiskGB in "
        + box.ctx.files.config;
    assert.equal(d.said.includes(`in line: position 1, 0 min waited, wait limit 0.01 min; ${why}${hint}`), true);
    assert.equal(d.said.at(-1), `gave up: exit 75, position 1, 0 min waited; ${why}; hint: --max-wait 0 waits without limit`);
    const [line] = journal(box);
    assert.deepEqual([line.outcome, line.exit, Object.keys(line.waitBy).sort(), line.startedAt], ["gave-up", 75, ["disk", "load"], null]);
    assert.deepEqual(readdirSync(join(box.home, "line")), []);
    const printed = [];
    assert.equal(cmdStatus(box.ctx, { readHealth: () => reading, print: (text) => printed.push(text) }), 0);
    assert.equal(`${printed.join("\n")}\n`, `slots: 0 of ${DEFAULTS.slots} taken, 0 waiting; ${DEFAULTS.slots}, set in settings\ngate: shut; ${why}\n`);
});

test("run and status: a high load with an idle CPU starts the job, with a busy CPU it waits, both judged alike", async () => {
    const box = sandbox({ health: { loadPerCore: 2 } });
    const calmed = { load: 14.8, cores: 4, busyCpuPct: 12, freePct: 70, diskGB: 100, battery: null };
    const status = (reading) => {
        const printed = [], asked = [];
        cmdStatus(box.ctx, { readHealth: (options) => { asked.push(options); return reading; }, print: (text) => printed.push(text) });
        assert.deepEqual(asked, [{ limits: box.ctx.settings.health, cpuSince: null }], "status takes the reading with the gate limits");
        return printed.at(-1);
    };
    const start = fakeClock(), d = makeDeps(box, { now: start.now, sleep: start.sleep, readHealth: () => calmed });
    assert.equal(await runCommand(["run", "--label", "docs-site: build", "--max-wait", "0.01", "--", NODE, "-e", "process.exit(0)"], box.ctx, d.deps), 0);
    assert.equal(status(calmed), "gate: open");
    const busy = { ...calmed, busyCpuPct: 97 }, clock = fakeClock();
    const held = makeDeps(box, { now: clock.now, sleep: clock.sleep, readHealth: () => busy, spawn: assert.fail });
    const code = await runCommand(["run", "--label", "docs-site: build", "--max-wait", "0.01", "--", NODE, "-e", "process.exit(0)"], box.ctx, held.deps);
    const why = "load too high: 14.8 now, 8.0 allowed; CPU 97% busy now";
    assert.deepEqual([code, held.said.at(-1)], [75, `gave up: exit 75, position 1, 0 min waited; ${why}; hint: --max-wait 0 waits without limit`]);
    assert.equal(status(busy), `gate: shut; ${why}`);
});

test("run: the shared reading the cli hands to run is taken with the gate limits, so an idle CPU lets a job start", async () => {
    const box = sandbox({ health: { loadPerCore: 2 } }), clock = fakeClock(), asked = [];
    // One core, a quarter busy, on a CPU clock that moves only while the reading waits.
    let cpuMs = 0;
    const probes = {
        load: () => ({ load: 14.8, cores: 4 }), memory: () => 70, disk: () => 100, battery: () => null,
        cpuTimes: () => ({ at: cpuMs, cpus: [{ times: { user: cpuMs / 4, nice: 0, sys: 0, idle: (cpuMs * 3) / 4, irq: 0 } }] }),
        wait: (ms) => { cpuMs += ms; },
    };
    const read = (options) => { asked.push(options); return readHealth({ ...options, probes }); };
    const { readHealth: shared } = runDeps(box.ctx, read);
    const d = makeDeps(box, { now: clock.now, sleep: clock.sleep, readHealth: shared });
    const code = await runCommand(["run", "--label", "docs-site: build", "--max-wait", "0.01", "--", NODE, "-e", "process.exit(0)"], box.ctx, d.deps);
    assert.deepEqual(asked.map((options) => options.limits), [box.ctx.settings.health], "run reads the health with the gate limits");
    assert.deepEqual([code, d.said.filter((text) => text.startsWith("gave up"))], [0, []]);
    assert.equal(JSON.parse(readFileSync(box.ctx.files.healthCache, "utf8")).reading.busyCpuPct, 25);
});

test("status: measures the CPU against the CPU times saved with the shared reading, and leaves the file as it was", () => {
    const box = sandbox();
    const cpuTimes = { at: 40_000, cpus: [{ times: { user: 100, nice: 0, sys: 50, idle: 850, irq: 0 } }] };
    const saved = JSON.stringify({ at: 40_000, reading: { load: 1, cores: 4, freePct: 70, diskGB: 100, battery: null }, cpuTimes });
    writeFileSync(box.ctx.files.healthCache, saved);
    const asked = [];
    const reading = { load: 1, cores: 4, busyCpuPct: null, freePct: 70, diskGB: 100, battery: null };
    cmdStatus(box.ctx, { readHealth: (options) => { asked.push(options); return reading; }, print: () => {} });
    assert.deepEqual(asked, [{ limits: box.ctx.settings.health, cpuSince: cpuTimes }]);
    assert.equal(readFileSync(box.ctx.files.healthCache, "utf8"), saved);
});

test("run: the journal line stores the fingerprint as fp, the name older copies of the queue read", async () => {
    const box = sandbox(), d = makeDeps(box);
    const args = ["run", "--label", "docs-site: build", "--", NODE, "-e", "process.exit(0)"];
    assert.equal(await runCommand(args, box.ctx, d.deps), 0);
    const [line] = journal(box);
    assert.deepEqual([typeof line.fp, /^[0-9a-f]+$/.test(line.fp), "fingerprint" in line], ["string", true, false]);
});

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

// ---- skipping a check that already passed on the same clean commit ----

const HEAD = "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567", OTHER_HEAD = "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432";
const skippedText = (label, minutes = 0, head = HEAD) =>
    `skipped: "${label}" already passed on commit ${head.slice(0, 8)} (${minutes} min ago); --no-skip runs it anyway`;
/** A job script that counts its runs in a folder of its own, outside the work folder, so the code fingerprint never
 *  changes, and ends with the code set by failWith(), 0 until then. args(label, { flags, tail }) gives the words of
 *  `run`; a tail is one more word for the script and makes another command line. */
function countingJob() {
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
async function runAt(box, args, { head = HEAD, clean = true, nested = false, now, env } = {}) {
    const overrides = { gitState: () => ({ head, clean }), ...(now ? { now } : {}), ...(env ? { env } : {}) };
    const d = (nested ? nestedDeps : makeDeps)(box, overrides);
    return { code: await runCommand(args, box.ctx, d.deps), said: d.said, signals: d.signals };
}
const outcomes = (box) => journal(box).map((line) => line.outcome);

test("run: an unknown --kind, or --kind release on a command that is not the release job, exits 2 with no journal line", async () => {
    const box = sandbox();
    const bogus = await runAt(box, ["run", "--label", "shop-api: e2e", "--kind=bogus", "--", NODE, "-e", "process.exit(0)"]);
    assert.deepEqual([bogus.code, bogus.said], [EXIT.usage, ["--kind must be one of test, lint, build, deploy, security, release, debug, other"]]);
    const release = await runAt(box, ["run", "--label", "shop-api: ship", "--kind", "release", "--", NODE, "-e", "process.exit(0)"]);
    assert.equal(release.code, EXIT.usage);
    assert.match(release.said[0], /^--kind release is kept for the queue's own release job/);
    assert.deepEqual(journal(box), []);
});

test("run: a check that failed twice is still refused under --kind security or Security, which is stored lower case", async () => {
    const box = sandbox();
    const failing = (kind) => ["run", "--label", "shop-api: audit", "--kind", kind, "--", NODE, "-e", "process.exit(1)"];
    assert.equal((await runAt(box, failing("Security"))).code, 1);
    assert.equal((await runAt(box, failing("security"))).code, 1);
    assert.equal((await runAt(box, failing("security"))).code, EXIT.refused);
    assert.equal((await runAt(box, failing("Security"))).code, EXIT.refused);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.kind]), [
        ["ran", "security"], ["ran", "security"], ["refused", "security"], ["refused", "security"],
    ]);
});

test("run: a test check that passed on this clean commit is skipped: exit 0 at once, no slot, no run, one skipped line", async () => {
    const box = sandbox({ slots: 1 }), job = countingJob(), label = "shop-api: unit tests";
    assert.equal((await runAt(box, job.args(label))).code, 0);
    // With the only slot taken, a job that waited for one would give up with exit 75.
    takeSlot(process.pid, "docs-site: build", 1, {}, box.ctx.files);
    const again = await runAt(box, job.args(label, { flags: ["--max-wait", "0.01"] }), { now: () => Date.now() + 7 * MINUTE });
    assert.equal(again.code, 0);
    assert.deepEqual(again.said, [skippedText(label, 7)]);
    assert.equal(job.runs(), 1, "the job ran once");
    const [passed, skipped] = journal(box);
    assert.deepEqual(
        [skipped.outcome, skipped.exit, skipped.label, skipped.cmd, skipped.head, skipped.clean, skipped.kind, skipped.startedAt, skipped.runMin],
        ["skipped", 0, label, passed.cmd, HEAD, true, "test", null, 0],
    );
    assert.deepEqual(skipped.stamp, { head: HEAD, endedAt: passed.endedAt, runMin: passed.runMin }, "the stamp it relied on");
    assert.deepEqual(skipped.waitBy, {});
    assert.deepEqual([slots(box).map((slot) => slot.pid), readdirSync(join(box.home, "line")), again.signals.eventNames()], [[process.pid], [], []]);
});

test("run: no skip with uncommitted changes, on another commit, without a git answer, or for another label or command", async () => {
    for (const [what, label, options, tail] of [
        ["uncommitted changes", "shop-api: unit tests", { clean: false }, null],
        ["another commit", "shop-api: unit tests", { head: OTHER_HEAD }, null],
        ["no git answer", "shop-api: unit tests", { head: null, clean: null }, null],
        ["another label", "shop-api: api tests", {}, null],
        ["another command", "shop-api: unit tests", {}, "--verbose"],
    ]) {
        const box = sandbox(), job = countingJob();
        assert.equal((await runAt(box, job.args("shop-api: unit tests"))).code, 0, what);
        const other = await runAt(box, job.args(label, { tail }), options);
        assert.deepEqual([other.code, other.said, job.runs()], [0, [], 2], what);
        // The first check itself, on its clean commit, is still skipped.
        assert.deepEqual((await runAt(box, job.args("shop-api: unit tests"))).said, [skippedText("shop-api: unit tests")], what);
        assert.deepEqual([outcomes(box), job.runs()], [["ran", "ran", "skipped"], 2], what);
    }
});

test("run: no skip once a file the command names has changed outside git, as the code fingerprint shows", async () => {
    const box = sandbox(), job = countingJob(), label = "shop-api: lint";
    assert.equal((await runAt(box, job.args(label))).code, 0);
    const script = job.args(label).at(-1);
    writeFileSync(script, `${readFileSync(script, "utf8")}// edited\n`);
    const edited = await runAt(box, job.args(label));
    assert.deepEqual([edited.code, edited.said, job.runs()], [0, [], 2]);
    assert.notEqual(journal(box)[1].fp, journal(box)[0].fp);
    // The edited script has passed now, and is skipped on that pass.
    assert.deepEqual((await runAt(box, job.args(label))).said, [skippedText(label)]);
    assert.deepEqual(outcomes(box), ["ran", "ran", "skipped"]);
});

test("run: a test job whose label or command also names a build or a deploy is skipped only with --kind test or lint", async () => {
    for (const [label, flags, tail, second] of [
        ["shop-api: build and test", [], null, "ran"],
        ["shop-api: unit tests", [], "--build", "ran"],
        ["shop-api: tests then deploy-preview", ["--kind", "test"], null, "skipped"],
        ["shop-api: build and test", ["--kind", "test"], null, "skipped"],
        ["shop-api: unit tests", ["--kind", "lint"], "--build", "skipped"],
    ]) {
        const box = sandbox(), job = countingJob(), what = `${label} ${flags.join(" ")} ${tail ?? ""}`;
        for (let i = 0; i < 2; i++) assert.equal((await runAt(box, job.args(label, { flags, tail }))).code, 0, what);
        assert.deepEqual(outcomes(box), ["ran", second], what);
        assert.equal(journal(box)[0].kind, flags[1] ?? "test", what);
    }
});

test("run: --no-skip on a job reaches the runs nested in it, at any depth, and only a nested run heeds the marker", async () => {
    const box = nestedBox(), job = countingJob(), label = "docs-site: unit tests", seen = join(box.work, "marker");
    const handedOn = ["run", "--label", label, "--", NODE, "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(seen)}, process.env.DOTIME_NO_SKIP ?? "none")`];
    assert.equal((await runAt(box, job.args(label), { nested: true })).code, 0);
    assert.deepEqual((await runAt(box, job.args(label), { nested: true })).said, [skippedText(label)]);
    const marked = await runAt(box, job.args(label), { env: { DOTIME_JOB: "slot-0", DOTIME_NO_SKIP: "1" } });
    assert.deepEqual([marked.code, job.runs(), outcomes(box).at(-1)], [0, 2, "ran"], "a nested run inside a --no-skip job runs");
    // Such a nested run hands the marker on to its own job, for the runs nested one level deeper.
    assert.equal((await runAt(box, handedOn, { env: { DOTIME_JOB: "slot-0", DOTIME_NO_SKIP: "1" } })).code, 0);
    assert.equal(readFileSync(seen, "utf8"), "1");
    // Outside a job the variable means nothing, and the check is skipped as usual.
    const outside = sandbox(), plain = countingJob();
    assert.equal((await runAt(outside, plain.args(label))).code, 0);
    assert.deepEqual((await runAt(outside, plain.args(label), { env: { DOTIME_NO_SKIP: "1" } })).said, [skippedText(label)]);
});

test("run: a job gets DOTIME_NO_SKIP only from its own --no-skip, never from the environment of the queue process", async () => {
    const box = sandbox(), seen = join(box.work, "marker");
    const job = (...flags) => ["run", "--label", "docs-site: test suite", ...flags, "--", NODE, "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(seen)}, process.env.DOTIME_NO_SKIP ?? "none")`];
    assert.equal((await runAt(box, job("--no-skip"))).code, 0);
    assert.equal(readFileSync(seen, "utf8"), "1");
    process.env.DOTIME_NO_SKIP = "1";
    try {
        assert.equal((await runAt(box, job(), { head: null, clean: null })).code, 0);
    } finally { delete process.env.DOTIME_NO_SKIP; }
    assert.equal(readFileSync(seen, "utf8"), "none");
});

test("run: only test and lint jobs are skipped, by the kind given with --kind when there is one", async () => {
    for (const [label, flags, second] of [
        ["shop-api: build", [], "ran"],
        ["shop-api: deploy to staging", [], "ran"],
        ["shop-api: refresh fixtures", [], "ran"],
        ["shop-api: unit tests", ["--kind", "build"], "ran"],
        ["shop-api: refresh fixtures", ["--kind", "lint"], "skipped"],
        ["shop-api: lint", [], "skipped"],
        ["shop-api: unit tests", [], "skipped"],
    ]) {
        const box = sandbox(), job = countingJob();
        for (let i = 0; i < 2; i++) assert.equal((await runAt(box, job.args(label, { flags }))).code, 0, label);
        assert.deepEqual(outcomes(box), ["ran", second], `${label} ${flags.join(" ")}`);
        assert.equal(job.runs(), second === "ran" ? 2 : 1, label);
    }
});

test("run: no skip after a failed run, while the newest failure on the commit comes after the pass", async () => {
    const box = sandbox(), job = countingJob(), label = "shop-api: unit tests";
    job.failWith(1);
    assert.equal((await runAt(box, job.args(label))).code, 1);
    job.failWith(0);
    assert.equal((await runAt(box, job.args(label))).code, 0, "a run that failed before is no stamp");
    assert.deepEqual((await runAt(box, job.args(label))).said, [skippedText(label)]);
    // A failure on the same commit after the pass, here with uncommitted changes, takes the stamp away.
    job.failWith(1);
    assert.equal((await runAt(box, job.args(label), { clean: false })).code, 1);
    job.failWith(0);
    const after = await runAt(box, job.args(label));
    assert.deepEqual([after.code, after.said], [0, []]);
    assert.deepEqual([outcomes(box), job.runs()], [["ran", "ran", "skipped", "ran", "ran"], 4]);
});

test("run: a run of the check that could not start takes the stamp away, so the next run runs", async () => {
    const box = sandbox(), dir = tempDir("run-tool"), tool = join(dir, "check-tool"), runs = join(dir, "runs");
    const body = `#!/bin/sh\necho x >> ${JSON.stringify(runs)}\n`;
    const install = () => { writeFileSync(tool, body); chmodSync(tool, 0o755); };
    const args = ["run", "--label", "shop-api: unit tests", "--", tool];
    install();
    assert.equal((await runAt(box, args)).code, 0);
    assert.deepEqual((await runAt(box, args)).said, [skippedText("shop-api: unit tests")]);
    rmSync(tool);
    assert.equal((await runAt(box, args)).code, EXIT.noStart);
    install();
    const after = await runAt(box, args);
    assert.deepEqual([after.code, after.said], [0, []]);
    assert.deepEqual(outcomes(box), ["ran", "skipped", "could-not-start", "ran"]);
    assert.equal(readFileSync(runs, "utf8"), "x\nx\n");
});

test("run: --no-skip runs a check that already passed, and a failure it finds takes the stamp away", async () => {
    const box = sandbox(), job = countingJob(), label = "shop-api: lint";
    assert.equal((await runAt(box, job.args(label))).code, 0);
    const forced = await runAt(box, job.args(label, { flags: ["--no-skip"] }));
    assert.deepEqual([forced.code, forced.said, job.runs()], [0, [], 2]);
    assert.deepEqual((await runAt(box, job.args(label))).said, [skippedText(label)]);
    assert.equal(journal(box)[2].stamp.endedAt, journal(box)[1].endedAt, "the newest pass is the stamp");
    job.failWith(2);
    assert.equal((await runAt(box, job.args(label, { flags: ["--no-skip"] }))).code, 2);
    job.failWith(0);
    assert.deepEqual((await runAt(box, job.args(label))).said, []);
    assert.deepEqual([outcomes(box), job.runs()], [["ran", "ran", "skipped", "ran", "ran"], 4]);
});

test("run: a skipped line is never a stamp, never a learned-limit sample and never a pass for the repeated-failure stop", async () => {
    const { kindStats, stemStats } = await import("./limits.mjs");
    const box = sandbox(), job = countingJob(), label = "shop-api: unit tests";
    for (let i = 0; i < 6; i++) assert.equal((await runAt(box, job.args(label))).code, 0);
    assert.deepEqual([outcomes(box), job.runs()], [["ran", "skipped", "skipped", "skipped", "skipped", "skipped"], 1]);
    const rows = journal(box), window = { project: rows[0].projectKey, now: Date.now(), windowDays: 30 };
    assert.deepEqual([kindStats(rows, { ...window, kind: "test" }).n, stemStats(rows, { ...window, stem: rows[0].stem }).n], [1, 1]);
    // Without the passing run, the skipped lines alone vouch for nothing.
    writeFileSync(box.ctx.files.journal, readFileSync(box.ctx.files.journal, "utf8").split("\n").slice(1).join("\n"));
    assert.deepEqual((await runAt(box, job.args(label))).said, []);
    assert.equal(job.runs(), 2);

    // Two failures on another commit, with a skip on the passed commit between them, are still two in a row.
    const stop = sandbox(), check = countingJob();
    assert.equal((await runAt(stop, check.args(label))).code, 0);
    check.failWith(4);
    assert.equal((await runAt(stop, check.args(label), { head: OTHER_HEAD })).code, 4);
    assert.deepEqual((await runAt(stop, check.args(label))).said, [skippedText(label)]);
    assert.equal((await runAt(stop, check.args(label), { head: OTHER_HEAD })).code, 4);
    assert.equal((await runAt(stop, check.args(label), { head: OTHER_HEAD })).code, EXIT.refused);
    assert.deepEqual(outcomes(stop), ["ran", "ran", "skipped", "ran", "refused"]);
});

test("run: a nested run is skipped by the same rules, without waiting for a place, and journalled as nested", async () => {
    const { box, blocker } = fullPlacesBox(), job = countingJob(), label = "docs-site: unit tests";
    rmSync(blocker);
    const first = await runAt(box, job.args(label), { nested: true });
    assert.equal(first.code, 0);
    assert.equal(first.said[0].startsWith('nested: inside "docs-site: test suite"'), true, first.said[0]);
    // With the one place under the parent taken again, a nested run that did not skip would give up with exit 75.
    const [slotName] = readdirSync(join(box.home, "slots")), slot = join(box.home, "slots", slotName);
    const key = placeKey({ file: slot, born: JSON.parse(readFileSync(slot, "utf8")).born });
    const held = takePlace(process.ppid, "docs-site: lint", key, 1, box.ctx.files);
    assert.equal(typeof held, "string");
    const again = await runAt(box, job.args(label, { flags: ["--max-wait", "0.01"] }), { nested: true });
    assert.deepEqual([again.code, again.said, job.runs()], [0, [skippedText(label)], 1]);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.nested]), [["ran", true], ["skipped", true]]);
    assert.deepEqual([nestedNotes(box), places(box), again.signals.eventNames()], [[], [held.split("/").at(-1)], []]);
    rmSync(held);
    const dirty = await runAt(box, job.args(label), { nested: true, clean: false });
    assert.deepEqual([dirty.code, job.runs(), outcomes(box).at(-1)], [0, 2, "ran"], "a nested run with changes runs");
});

// ---- the flaky note ----

const FLAKY_ONCE = "flaky: this check passed and failed on the same commit once in 14 days, last 0 min ago; "
    + "the failure may not come from your change";

test("run: a failed run of a check that passed on the same clean commit prints the flaky note, with its own exit code", async () => {
    const box = sandbox(), job = countingJob(), args = job.args("shop-api: unit tests", { flags: ["--no-skip"] });
    assert.deepEqual((await runAt(box, args)).said, []);
    job.failWith(5);
    const failed = await runAt(box, args);
    assert.deepEqual([failed.code, failed.said], [5, [FLAKY_ONCE]]);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit]), [["ran", 0], ["ran", 5]]);
    // A failed run's line carries a reason; the passing run's line has no such field.
    assert.deepEqual(journal(box).map((line) => line.reason?.class ?? ("reason" in line ? "present" : null)), [null, "unknown"]);
});

test("run: a failed run of a check that is not flaky prints nothing extra, and a pass never prints the note", async () => {
    const box = sandbox(), job = countingJob(), args = job.args("shop-api: unit tests", { flags: ["--no-skip"] });
    const ran = (options) => runAt(box, args, options).then((r) => [r.code, r.said]);
    job.failWith(5);
    assert.deepEqual(await ran(), [5, []]);
    // A pass on another commit, or one that began with uncommitted changes, does not make it flaky.
    job.failWith(0);
    assert.deepEqual(await ran({ head: OTHER_HEAD }), [0, []]);
    assert.deepEqual(await ran({ clean: false }), [0, []]);
    job.failWith(5);
    assert.deepEqual(await ran(), [5, []]);
    // A pass of a check that is flaky now still prints nothing; its next failure does.
    job.failWith(0);
    assert.deepEqual(await ran(), [0, []]);
    job.failWith(5);
    assert.deepEqual(await ran(), [5, [FLAKY_ONCE]]);
});

test("run: the repeated-failure refusal names the flaky note when the check is flaky, and stays exit 3", async () => {
    const box = sandbox(), job = countingJob(), args = job.args("shop-api: unit tests", { flags: ["--no-skip"] });
    job.failWith(5);
    for (const attempt of [1, 2]) assert.equal((await runAt(box, args)).code, 5, `attempt ${attempt}`);
    const plain = await runAt(box, args);
    assert.equal(plain.code, EXIT.refused);
    assert.match(plain.said.at(-1), /^refused: exit 3; same check failed twice on unchanged code: .*to run it anyway$/);
    const flakyBox = sandbox();
    job.failWith(0);
    await runAt(flakyBox, args);
    job.failWith(5);
    for (const attempt of [1, 2]) assert.equal((await runAt(flakyBox, args)).code, 5, `attempt ${attempt}`);
    const refused = await runAt(flakyBox, args);
    assert.equal(refused.code, EXIT.refused);
    assert.match(refused.said.at(-1), /^refused: exit 3; same check failed twice on unchanged code: .*to run it anyway; flaky: /);
    assert.equal(refused.said.at(-1).endsWith(`; ${FLAKY_ONCE}`), true);
    assert.equal(job.runs(), 5);
});

// ---- a group left behind ----

/** A job that saves its pid, kills its wrapper and goes on as `sleep 47`; with ignoreTerm it ignores TERM as well. */
const killsWrapper = (pidFile, { ignoreTerm = false } = {}) =>
    ["sh", "-c", `echo $$ > ${JSON.stringify(pidFile)}; kill -9 $PPID; ${ignoreTerm ? "trap '' TERM; " : ""}exec sleep 47`];

test("run: a job that kills its wrapper leaves no live process in its group once run returns, and a waiting run starts after", async () => {
    const box = sandbox({ slots: 1 }), pidFile = join(box.work, "job.pid"), seen = join(box.work, "seen");
    const d = makeDeps(box);
    const first = settle(runCommand(["run", "--label", "shop-api: e2e", "--max-run", "0.2", "--", ...killsWrapper(pidFile)], box.ctx, d.deps));
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "");
    const job = pidIn(pidFile);
    // The second run notes, as it starts, whether the first one's command still lives.
    const check = `const alive = (p) => { try { process.kill(p, 0); return true; } catch { return false; } }; `
        + `require("node:fs").writeFileSync(${JSON.stringify(seen)}, alive(${job}) ? "alive" : "gone")`;
    const second = settle(runCommand(["run", "--label", "docs-site: lint", "--", NODE, "-e", check], box.ctx, makeDeps(box).deps));
    assert.equal(await first.result, 1);
    await until(() => !alive(job), 1500);
    assert.equal(await second.result, 0);
    assert.equal(readFileSync(seen, "utf8"), "gone", "the second run started only once the first one's command was stopped");
    const [line] = journal(box);
    assert.deepEqual([line.outcome, line.signal, line.leftInGroup], ["stopped", "SIGKILL", { stoppedBy: "SIGTERM" }]);
    const leftLine = 'left behind: processes of "shop-api: e2e" were still in its group after it ended; stopped with TERM';
    assert.equal(d.said.includes(leftLine), true, d.said.join("\n"));
});

test("run: what a killed wrapper leaves that ignores TERM gets KILL after the grace, before the slot is freed", async () => {
    const box = sandbox({ slots: 1 }), pidFile = join(box.work, "job.pid");
    const d = makeDeps(box);
    const run = settle(runCommand(["run", "--label", "shop-api: e2e", "--", ...killsWrapper(pidFile, { ignoreTerm: true })], box.ctx, d.deps));
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "");
    const job = pidIn(pidFile);
    await until(() => run.done, 5000);
    await until(() => !alive(job), 1500);
    assert.deepEqual([journal(box)[0].leftInGroup, slots(box)], [{ stoppedBy: "SIGKILL" }, []]);
    const leftLine = 'left behind: processes of "shop-api: e2e" were still in its group after it ended; stopped with KILL, 0.25 s after TERM';
    assert.equal(d.said.includes(leftLine), true, d.said.join("\n"));
});

// ---- the journal window ----

/** Old lines for a journal, all ended `days` days before now: n of them, about 600 bytes each. */
function oldLines(n, days = 60) {
    const endedAt = new Date(Date.now() - days * 24 * 60 * MINUTE).toISOString();
    const row = (i) => ({ label: `docs-site: build ${i}`, projectKey: "docs-site", outcome: "ran", exit: 0, runMin: 2, kind: "build",
        cmd: `pnpm run build -- --part ${i} ${"x".repeat(440)}`, queuedAt: endedAt, startedAt: endedAt, endedAt });
    return Array.from({ length: n }, (_, i) => `${JSON.stringify(row(i))}\n`).join("");
}
/** The fs option of readWindow that counts the bytes of each read of the journal, and the counts. */
function countedReads() {
    const reads = [];
    let current = null;
    const fs = {
        openSync: (...args) => { const fd = openSync(...args); current = { bytes: 0 }; reads.push(current); return fd; },
        readSync: (...args) => { const n = readSync(...args); current.bytes += n; return n; },
    };
    return { reads, fs };
}

test("run: with a journal larger than the bytes read at most, the third failure is still refused and a pass still skips", async () => {
    const box = sandbox(), job = countingJob(), counted = countedReads(), cap = 64 * 1024;
    writeFileSync(box.ctx.files.journal, oldLines(1000));
    assert.ok(statSync(box.ctx.files.journal).size > 8 * cap, "the journal is far above the cap");
    box.ctx.journalRead = { maxBytes: cap, chunk: 4096, fs: counted.fs };
    const failing = job.args("shop-api: unit tests", { flags: ["--no-skip"] });
    job.failWith(5);
    for (const attempt of [1, 2]) assert.equal((await runAt(box, failing)).code, 5, `attempt ${attempt}`);
    const refused = await runAt(box, failing);
    assert.equal(refused.code, EXIT.refused);
    assert.match(refused.said.at(-1), /^refused: exit 3; same check failed twice on unchanged code: /);
    job.failWith(0);
    const lint = job.args("shop-api: lint", { tail: "lint" });
    assert.equal((await runAt(box, lint)).code, 0);
    const skipped = await runAt(box, lint);
    assert.deepEqual([skipped.code, skipped.said], [0, [skippedText("shop-api: lint")]]);
    assert.equal(job.runs(), 3);
    assert.equal(counted.reads.length >= 5, true, "each run read its window through the reader");
    for (const read of counted.reads) assert.ok(read.bytes > 0 && read.bytes <= 3 * 4096, `read ${read.bytes} bytes`);
});

test("run: a command with a key, over a journal larger than the read cap, is refused and skipped by its cmdKey, and its key is kept nowhere", async () => {
    const box = sandbox(), job = countingJob(), cap = 64 * 1024;
    // Made-up keys, new on every run, so no real-looking key is ever written down.
    const [key, otherKey, lintKey] = [0, 1, 2].map(() => `fake${randomBytes(9).toString("hex")}`);
    writeFileSync(box.ctx.files.journal, oldLines(1000));
    assert.ok(statSync(box.ctx.files.journal).size > 8 * cap, "the journal is far above the cap");
    box.ctx.journalRead = { maxBytes: cap, chunk: 4096 };
    const withKey = (label, value, flags) => [...job.args(label, { flags }), "--token", value];
    job.failWith(5);
    for (const attempt of [1, 2]) assert.equal((await runAt(box, withKey("shop-api: unit tests", key, ["--no-skip"]))).code, 5, `attempt ${attempt}`);
    const refused = await runAt(box, withKey("shop-api: unit tests", key, ["--no-skip"]));
    assert.equal(refused.code, EXIT.refused);
    assert.match(refused.said.at(-1), /^refused: exit 3; same check failed twice on unchanged code: /);
    // The same redacted line with another hidden value is another command: it runs.
    assert.equal((await runAt(box, withKey("shop-api: unit tests", otherKey, ["--no-skip"]))).code, 5);
    job.failWith(0);
    assert.equal((await runAt(box, withKey("shop-api: lint", lintKey))).code, 0);
    const skipped = await runAt(box, withKey("shop-api: lint", lintKey));
    assert.deepEqual([skipped.code, skipped.said], [0, [skippedText("shop-api: lint")]]);
    const notSkipped = await runAt(box, withKey("shop-api: lint", key));
    assert.equal(notSkipped.code, 0);
    assert.doesNotMatch(notSkipped.said.join("\n"), /skipped:/, "a pass with another hidden value is no stamp");
    assert.equal(job.runs(), 5);
    const mine = journal(box).filter((row) => row.label.startsWith("shop-api"));
    assert.deepEqual(mine.map((row) => row.cmd.endsWith("--token \"***\"")), mine.map(() => true), "the journal keeps the redacted command");
    assert.equal(new Set(mine.filter((row) => row.outcome === "ran").map((row) => row.cmdKey)).size, 3, "one cmdKey per raw command: key, otherKey, lintKey");
    for (const name of readdirSync(box.home, { recursive: true })) {
        const file = join(box.home, name);
        if (!statSync(file).isFile()) continue;
        const text = readFileSync(file, "latin1");
        for (const value of [key, otherKey, lintKey]) assert.equal(text.includes(value), false, `${name} holds a key`);
    }
});

test("run: a journal that cannot be read gives one warning line, says the fail-stop was not judged, and skips nothing", async () => {
    const box = sandbox(), job = countingJob(), label = "shop-api: unit tests";
    assert.equal((await runAt(box, job.args(label))).code, 0);
    const denied = () => { throw Object.assign(new Error("permission denied"), { code: "EACCES" }); };
    box.ctx.journalRead = { fs: { openSync: denied } };
    const again = await runAt(box, job.args(label));
    assert.equal(again.code, 0);
    assert.deepEqual(again.said, [`journal: ${box.ctx.files.journal} cannot be read (EACCES); no run is skipped on a pass stamp, and `
        + "the repeated-failure stop could not be judged; hint: check the file, or move it away to start a new one"]);
    assert.deepEqual([job.runs(), outcomes(box)], [2, ["ran", "ran"]], "the check ran again, with no pass stamp");
});

test("run: a window larger than the bytes read at most is said, runs with no pass stamp, and judges the fail-stop when covered", async () => {
    const box = sandbox(), job = countingJob(), label = "shop-api: unit tests";
    assert.equal((await runAt(box, job.args(label))).code, 0);
    // Lines of the last hour, after the pass: more than the cap, yet inside the fail-stop window.
    const lastHour = oldLines(40, 0).replaceAll("docs-site", "blog");
    appendFileSync(box.ctx.files.journal, lastHour);
    box.ctx.journalRead = { maxBytes: 8 * 1024 };
    const notJudged = await runAt(box, job.args(label));
    assert.equal(notJudged.code, 0);
    assert.equal(notJudged.said.length, 1);
    assert.match(notJudged.said[0], new RegExp("^journal: .* holds more in the window than the 8192 bytes read at most; "
        + "only its newest lines were read, back to .*; no run is skipped on a pass stamp, and the repeated-failure stop could "
        + "not be judged; hint: "));
    // Rows read back past the fail-stop window judge it: only the skip is left out.
    box.ctx.settings = { ...box.ctx.settings, limits: { ...box.ctx.settings.limits, failWindowHours: 0.001 } };
    const judged = await runAt(box, job.args(label, { tail: "again" }), { now: () => Date.now() + 10 * MINUTE });
    assert.match(judged.said[0], /; no run is skipped on a pass stamp; hint: /);
    assert.deepEqual([job.runs(), outcomes(box).slice(-2)], [3, ["ran", "ran"]], "both ran, with no pass stamp");
});

// ---- the done notice ----

const doneLines = (box) => {
    try {
        return readFileSync(box.ctx.files.notifyLog, "utf8").split("\n").filter(Boolean).map((line) => line.split("\t").slice(1));
    } catch { return []; }
};
/** Runs a job that waits for a file, and moves the clock on by minutes while it runs before releasing it. */
async function runFor(box, minutes, { label = "docs-site: build", exit = 0, overrides = {} } = {}) {
    const release = join(tempDir("run-done"), "release");
    let shift = 0;
    const d = makeDeps(box, { now: () => Date.now() + shift, ...overrides });
    const script = `setInterval(() => { if (require("node:fs").existsSync(${JSON.stringify(release)})) process.exit(${exit}); }, 20);`;
    const run = settle(runCommand(["run", "--label", label, "--max-run", "60", "--", NODE, "-e", script], box.ctx, d.deps));
    await until(() => slots(box)[0]?.pgid);
    shift = minutes * MINUTE;
    writeFileSync(release, "");
    return { code: await run.result, said: d.said };
}

test("run: a job that ran notifyDoneMin minutes or more sends one done notice, after its journal line", async () => {
    const box = sandbox();
    let linesThen = null;
    const logged = (title, message) => {
        linesThen = journal(box).length;
        return notify(title, message, { env: { DOTIME_NOTIFY: "log" }, logFile: box.ctx.files.notifyLog });
    };
    assert.equal(DEFAULTS.notifyDoneMin, 5);
    assert.equal((await runFor(box, 12, { overrides: { notify: logged } })).code, 0);
    assert.equal(linesThen, 1, "the journal line was written before the notice");
    assert.equal((await runFor(box, 5, { label: "docs-site: lint", exit: 1 })).code, 1);
    assert.deepEqual(doneLines(box), [
        ["dotime: done docs-site: build", "passed, exit 0, ran 12 min"], ["dotime: done docs-site: lint", "failed, exit 1, ran 5 min"],
    ]);
});

test("run: no done notice for a shorter run, a skipped check or a refused one", async () => {
    const box = sandbox();
    assert.equal((await runFor(box, 4)).code, 0);
    assert.deepEqual(doneLines(box), []);
    const every = sandbox({ notifyDoneMin: 0 }), job = countingJob(), label = "shop-api: unit tests";
    assert.equal((await runAt(every, job.args(label))).code, 0);
    assert.equal((await runAt(every, job.args(label))).code, 0);
    job.failWith(4);
    for (const tail of ["--a", "--a"]) assert.equal((await runAt(every, job.args(label, { tail }))).code, 4);
    assert.equal((await runAt(every, job.args(label, { tail: "--a" }))).code, EXIT.refused);
    assert.deepEqual(outcomes(every), ["ran", "skipped", "ran", "ran", "refused"]);
    assert.deepEqual(doneLines(every), [
        ["dotime: done shop-api: unit tests", "passed, exit 0, ran 0 min"],
        ["dotime: done shop-api: unit tests", "failed, exit 4, ran 0 min"],
        ["dotime: done shop-api: unit tests", "failed, exit 4, ran 0 min"],
    ]);
});

test("run: a done notice that fails, throws or hangs changes no exit code and holds the end only up to its timeout", async () => {
    const box = sandbox();
    const channels = (command) => ({
        env: { DOTIME_NOTIFY_CMD: command }, logFile: box.ctx.files.notifyLog, desktop: () => false,
        command: (cmd, title, message, env) => runNotifyCommand(cmd, title, message, env, 300),
    });
    for (const command of ["exit 9", "sleep 30"]) {
        const started = Date.now();
        const out = await runFor(box, 8, { exit: 3, overrides: { notify: (t, m) => notify(t, m, channels(command)) } });
        assert.equal(out.code, 3, command);
        assert.equal(Date.now() - started < 5000, true, `${command} held the end too long`);
    }
    const thrown = await runFor(box, 8, { overrides: { notify: () => { throw new Error("no desktop"); } } });
    assert.equal(thrown.code, 0);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit]), [["ran", 3], ["ran", 3], ["ran", 0]]);
    assert.deepEqual(doneLines(box).map(([, message]) => message), ["failed, exit 3, ran 8 min", "failed, exit 3, ran 8 min"]);
});

// ---- scheduled runs ----

test("run: a run started by the schedule tick names its job in scheduled; a manual run's line has no such field", async () => {
    const box = sandbox(), job = countingJob(), label = "docs-site: nightly job";
    assert.equal((await runAt(box, job.args(label))).code, 0);
    assert.equal((await runAt(box, job.args(label), { env: { DOTIME_SCHEDULED: "0a1b2c3d" } })).code, 0);
    assert.equal((await runAt(box, job.args(label), { env: { DOTIME_SCHEDULED: "not-an-id" } })).code, 0);
    const [manual, scheduled, odd] = journal(box);
    assert.equal("scheduled" in manual, false);
    assert.equal(scheduled.scheduled, "0a1b2c3d");
    assert.equal("scheduled" in odd, false, "anything but 8 hex digits is no id");
    const { scheduled: id, ...rest } = scheduled;
    assert.deepEqual(Object.keys(rest), Object.keys(manual), "the field is the only difference");
    assert.equal(id, "0a1b2c3d");
});

test("run: a refused scheduled run keeps scheduled, and the job of a scheduled run does not get DOTIME_SCHEDULED", async () => {
    const box = sandbox(), job = countingJob(), label = "docs-site: nightly job";
    job.failWith(1);
    for (let n = 0; n < 2; n++) assert.equal((await runAt(box, job.args(label), { env: { DOTIME_SCHEDULED: "0a1b2c3d" } })).code, 1);
    assert.equal((await runAt(box, job.args(label), { env: { DOTIME_SCHEDULED: "0a1b2c3d" } })).code, EXIT.refused);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.scheduled]), [["ran", "0a1b2c3d"], ["ran", "0a1b2c3d"], ["refused", "0a1b2c3d"]]);
    const seen = join(tempDir("run-scheduled"), "seen");
    const args = ["run", "--label", "docs-site: env", "--", NODE, "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(seen)}, process.env.DOTIME_SCHEDULED ?? "none")`];
    process.env.DOTIME_SCHEDULED = "0a1b2c3d";
    try {
        assert.equal((await runAt(box, args, { env: { DOTIME_SCHEDULED: "0a1b2c3d" } })).code, 0);
    } finally { delete process.env.DOTIME_SCHEDULED; }
    assert.equal(readFileSync(seen, "utf8"), "none", "a run nested in it would count as scheduled too");
});

test("reasonOf: a pass gets no reason; a failure the class the wrapper sent, or unknown with where the output went", () => {
    const ran = { outcome: "ran" };
    const sent = reasonLine({ seen: true, found: { class: "network", sign: "ECONNRESET" } });
    assert.deepEqual(reasonOf(ran, { code: 0, signal: null, report: "" }), {});
    assert.deepEqual(reasonOf(ran, { code: 1, signal: null, report: sent }), { reason: { class: "network", sign: "ECONNRESET" } });
    assert.deepEqual(reasonOf(ran, { code: 1, signal: null, report: reasonLine({ seen: true, found: null }) }), { reason: { class: "unknown" } });
    for (const source of ["tty", "pipe", "other", "unread"]) {
        const got = reasonOf(ran, { code: 1, signal: null, report: reasonLine({ seen: false, source }) });
        assert.deepEqual(got, { reason: { class: "unknown", source } }, source);
    }
    assert.deepEqual(reasonOf(ran, { code: 1, signal: null, report: reasonLine({ seen: false }) }), { reason: { class: "unknown", source: "lost" } });
    assert.deepEqual(reasonOf(ran, { code: 1, signal: null, report: "" }), { reason: { class: "unknown", source: "lost" } });
    const stopped = { outcome: "stopped", signal: "SIGTERM" };
    assert.deepEqual(reasonOf(stopped, { code: null, signal: "SIGTERM", report: "" }), { reason: { class: "signal", sign: "SIGTERM" } });
    const byExit = { outcome: "stopped", signal: "SIGKILL" };
    const killed = reasonLine({ seen: true, found: { class: "memory", sign: "Killed" } });
    assert.deepEqual(reasonOf(byExit, { code: 137, signal: null, report: killed }), { reason: { class: "memory", sign: "Killed" } });
});

test("viaNested: a job whose nested run failed while it ran gets via nested; other jobs and passes are left as they are", () => {
    const started = Date.parse("2031-06-09T12:00:00.000Z");
    const at = (minutes) => new Date(started + minutes * 60_000).toISOString();
    const inner = { nested: true, parentPid: 4100, outcome: "ran", exit: 1, endedAt: at(2) };
    const reason = { reason: { class: "test", sign: "# fail" } };
    assert.deepEqual(viaNested(reason, { pid: 4100, startedAt: started, rows: [inner] }),
        { reason: { class: "test", sign: "# fail", via: "nested" } });
    assert.deepEqual(viaNested(reason, { pid: 4200, startedAt: started, rows: [inner] }), reason, "nested in another job");
    assert.deepEqual(viaNested(reason, { pid: 4100, startedAt: started + 3 * 60_000, rows: [inner] }), reason, "before this job");
    assert.deepEqual(viaNested(reason, { pid: 4100, startedAt: started, rows: [{ ...inner, exit: 0 }] }), reason, "it passed");
    assert.deepEqual(viaNested({}, { pid: 4100, startedAt: started, rows: [inner] }), {});
    assert.deepEqual(viaNested(reason, { pid: 4100, startedAt: started, journalFile: "/nonexistent/journal.jsonl" }), reason);
});
