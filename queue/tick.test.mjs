// The schedule tick. Most tests drive it in this process with a clock that moves only when the test moves it and a
// stand-in for starting a run; the last ones start real runs of the real cli.mjs through the real `run` path, with
// the tick's clock still moved by hand, and read the journal and `history` they leave.
import { cleanEnv, feedCpuReading, git as testGit, isolateProcess, makeRepo, tempDir, track, until } from "./testkit.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

isolateProcess("tick");
const { GRACE_MS, NO_PID_MS, noticeBook, planTick, runTick, SCHEDULED_MARKER, startRun, stillGoing, tickRow } = await import("./tick.mjs");
// A run may be writing its journal line while a test reads, so a line that does not parse yet is left out, as the
// journal reader does.
const parse = (line) => { try { return [JSON.parse(line)]; } catch { return []; } };
const { summarize } = await import("./journal.mjs");
const { zoneWall } = await import("./cron.mjs");
const { readSchedule, writeSchedule } = await import("./timetable.mjs");
const { readJson } = await import("./files.mjs");
const { paths } = await import("./settings.mjs");
const { cmdSchedule } = await import("./schedule.mjs");
const { historyLines, scheduleDeps } = await import("./cli.mjs");
const { BORN, processGone, takeSlot } = await import("./slots.mjs");

const MINUTE = 60_000, NODE = process.execPath;
const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url));
const UTC = zoneWall("UTC");
const T0 = Date.UTC(2031, 4, 6, 10, 0);
const iso = (ms) => new Date(ms).toISOString();
const WIDE_OPEN = { loadPerCore: 1000, minFreeMemPct: 0, minFreeDiskGB: 0, minBatteryPct: 0 };

const job = (more = {}) => ({
    id: "0a1b2c3d", label: "shop-api: lint", cwd: tempDir("tick-work"), command: ["npm", "run", "lint"], every: "1m",
    enabled: true, createdAt: iso(T0), ...more,
});

/** A state folder with the given jobs, a clock, a stand-in spawn and every message, notice and start kept. */
function bench(jobs, { live = new Set() } = {}) {
    const files = paths({ DOTIME_HOME: tempDir("tick-home") });
    writeSchedule(files.schedule, jobs);
    const seen = { starts: [], printed: [], said: [], notices: [] };
    let nextPid = 5001;
    const clock = { now: T0 };
    const deps = {
        now: () => clock.now, wall: UTC, zone: "UTC", uid: process.getuid(), owner: { pid: process.pid, born: BORN },
        isGone: (owner) => owner.pid !== process.pid && !live.has(owner.pid),
        spawn: (program, words, options) => {
            const pid = nextPid++;
            seen.starts.push({ program, words, options, pid });
            return { pid, on() {}, unref() {} };
        },
        env: { PATH: "/usr/bin:/bin", DOTIME_HOME: files.home, DOTIME_JOB: "slot-0", DOTIME_PARENT: "slot-0", DOTIME_NO_SKIP: "1" },
        node: "/opt/node/bin/node", cli: "/opt/deployontime/queue/cli.mjs", startTicks: () => null,
        notify: (title, message) => seen.notices.push([title, message]),
        print: (line) => seen.printed.push(line), say: (line) => seen.said.push(line),
    };
    const journal = () => (existsSync(files.journal) ? readFileSync(files.journal, "utf8").trim().split("\n").flatMap(parse) : []);
    const tick = (at) => { clock.now = at; return runTick(files, deps); };
    return { files, seen, deps, clock, journal, tick, stored: () => readSchedule(files.schedule).jobs, live };
}

test("planTick: nothing before the first due time, the newest due time once one is due, and every due time before it missed", () => {
    const j = job();
    assert.equal(planTick(j, T0 + 59_000, UTC), null);
    assert.deepEqual(planTick(j, T0 + MINUTE, UTC), { due: T0 + MINUTE, missed: null });
    assert.deepEqual(planTick(j, T0 + MINUTE + GRACE_MS, UTC), { due: T0 + 3 * MINUTE, missed: { count: 2, oldest: T0 + MINUTE, newest: T0 + 2 * MINUTE } },
        "two due times passed inside 2 min: the newest starts and the other two are reported, never dropped");
    assert.deepEqual(planTick(job({ every: "1h" }), T0 + 65 * MINUTE, UTC), { due: T0 + 60 * MINUTE, missed: null }, "one late due time just starts");
    const late = planTick(j, T0 + 10 * MINUTE, UTC);
    assert.deepEqual([late.due, late.missed], [T0 + 10 * MINUTE, { count: 9, oldest: T0 + MINUTE, newest: T0 + 9 * MINUTE }]);
    assert.equal(planTick({ ...j, lastDue: iso(T0 + 10 * MINUTE) }, T0 + 10 * MINUTE + 30_000, UTC), null, "due times count from lastDue");
    assert.equal(planTick({ ...j, enabled: false }, T0 + 10 * MINUTE, UTC), null);
    const quarter = job({ every: undefined, cron: "*/15 * * * *", lastDue: iso(Date.UTC(2031, 4, 7, 1, 0)) });
    assert.deepEqual(planTick(quarter, Date.UTC(2031, 4, 7, 2, 1), UTC),
        { due: Date.UTC(2031, 4, 7, 2, 0), missed: { count: 3, oldest: Date.UTC(2031, 4, 7, 1, 15), newest: Date.UTC(2031, 4, 7, 1, 45) } },
        "a cron job: every due time before the newest is missed");
    const nightly = job({ every: undefined, cron: "0 2 * * *" });
    assert.equal(planTick(nightly, Date.UTC(2031, 4, 7, 1, 59), UTC), null);
    assert.deepEqual(planTick(nightly, Date.UTC(2031, 4, 7, 2, 0, 40), UTC), { due: Date.UTC(2031, 4, 7, 2, 0), missed: null });
});

test("stillGoing: only the pid of the last start counts, and only while it is the same process", () => {
    assert.equal(stillGoing(job(), () => false), false, "never started");
    assert.equal(stillGoing(job({ lastPid: 5001, lastBorn: T0 }), () => false), true);
    assert.equal(stillGoing(job({ lastPid: 5001, lastBorn: T0 }), () => true), false);
    const asked = [];
    stillGoing(job({ lastPid: 5001, lastBorn: T0 }), (owner) => asked.push(owner));
    assert.deepEqual(asked, [{ pid: 5001, born: T0 }]);
    assert.equal(processGone({ pid: process.pid, born: BORN }), false, "this process, checked the way the slots are");
    assert.equal(processGone({ pid: process.pid, born: BORN - 3_600_000 }), true, "the same pid with another start time");
});

test("stillGoing: the start in clock ticks of the last run and its boot are kept and decide, whatever the clock says", () => {
    const b = bench([job()]);
    const boot = "3c2b1a09-8f7e-4d6c-b5a4-0e9d8c7b6a51";
    b.deps.startTicks = (pid) => (pid === 5001 ? 88_000 : null);
    b.deps.bootId = () => boot;
    assert.equal(b.tick(T0 + MINUTE), 0);
    const [stored] = b.stored();
    assert.deepEqual([stored.lastPid, stored.lastTicks, stored.lastBoot], [5001, 88_000, boot]);
    const asked = [];
    stillGoing(stored, (owner) => asked.push(owner));
    assert.deepEqual(asked, [{ pid: 5001, born: T0 + MINUTE, ticks: 88_000, boot }]);
    const stepped = (ticks, readBoot = () => boot) => (entry) => processGone(entry, {
        isAlive: () => true, ages: () => new Map([[5001, 1]]), now: T0 + MINUTE + 3_600_000, readTicks: () => ticks, readBoot,
    });
    assert.equal(stillGoing(stored, stepped(88_000)), true, "an hour's clock step, equal ticks: still going");
    assert.equal(stillGoing(stored, stepped(88_001)), false, "other ticks: the pid was reused");
    assert.equal(stillGoing(stored, stepped(88_000, () => "a1b2c3d4-0000-4000-8000-000000000000")), false, "another boot: the age decides");
    assert.equal(stillGoing(job({ lastPid: 0, lastBorn: T0 }), processGone), false, "pid 0 is never a run");
    assert.equal(stillGoing(job({ lastPid: 1, lastBorn: T0 }), processGone), false, "nor pid 1");
});

test("tick: nothing due prints nothing, starts nothing, writes nothing and exits 0", () => {
    const b = bench([job()]);
    const before = readFileSync(b.files.schedule, "utf8");
    assert.equal(b.tick(T0 + 30_000), 0);
    assert.deepEqual(b.seen, { starts: [], printed: [], said: [], notices: [] });
    assert.equal(readFileSync(b.files.schedule, "utf8"), before);
    assert.deepEqual(b.journal(), []);
    assert.equal(existsSync(b.files.scheduleLock), false, "the lock is freed");
});

test("tick: a due job starts exactly once, as dotime-queue run in its folder, with DOTIME_SCHEDULED and no job markers", () => {
    const j = job({ isolate: true, label: "--odd: label" });
    const b = bench([j]);
    assert.equal(b.tick(T0 + MINUTE + 5000), 0);
    assert.equal(b.seen.starts.length, 1);
    const [start] = b.seen.starts;
    assert.equal(start.program, "/opt/node/bin/node");
    assert.deepEqual(start.words, ["/opt/deployontime/queue/cli.mjs", "run", "--label=--odd: label", "--isolate", "--", "npm", "run", "lint"]);
    assert.equal(start.options.cwd, j.cwd);
    assert.equal(start.options.detached, true);
    assert.equal(start.options.env[SCHEDULED_MARKER], "0a1b2c3d");
    assert.deepEqual(["DOTIME_JOB", "DOTIME_PARENT", "DOTIME_NO_SKIP"].filter((k) => k in start.options.env), []);
    assert.equal(start.options.env.PATH, "/usr/bin:/bin");
    assert.deepEqual(b.seen.printed, ['schedule tick: started 0a1b2c3d "--odd: label", pid 5001, due 2031-05-06 10:01 UTC']);
    const [stored] = b.stored();
    assert.deepEqual([stored.lastDue, stored.lastStart, stored.lastPid, stored.lastBorn],
        [iso(T0 + MINUTE), iso(T0 + MINUTE + 5000), 5001, T0 + MINUTE + 5000]);
    assert.equal(existsSync(join(b.files.scheduleRuns, "0a1b2c3d.log")), true, "the run's output goes to its own log");
    assert.equal(b.tick(T0 + MINUTE + 40_000), 0);
    assert.equal(b.seen.starts.length, 1, "the same due time never starts twice");
    assert.deepEqual(b.journal(), [], "the run writes its own journal line; the tick none");
});

test("tick: a disabled job is never started, also long after its due times", () => {
    const b = bench([job({ enabled: false })]);
    assert.equal(b.tick(T0 + 90 * MINUTE), 0);
    assert.deepEqual(b.seen, { starts: [], printed: [], said: [], notices: [] });
    assert.deepEqual(b.journal(), []);
});

test("tick: after a gap, one missed line, one notice and one catch-up run, never a burst", () => {
    const b = bench([job()]);
    assert.equal(b.tick(T0 + 90 * MINUTE + 10_000), 0);
    assert.equal(b.seen.starts.length, 1);
    const rows = b.journal();
    assert.equal(rows.length, 1);
    const [missed] = rows;
    assert.deepEqual([missed.outcome, missed.scheduled, missed.missed, missed.missedFrom, missed.missedTo, missed.exit],
        ["missed", "0a1b2c3d", 89, iso(T0 + MINUTE), iso(T0 + 89 * MINUTE), null]);
    assert.deepEqual([missed.label, missed.cmd, missed.startedAt, missed.runMin], ["shop-api: lint", "npm run lint", null, 0]);
    assert.deepEqual(b.seen.notices, [["dotime: missed shop-api: lint", "89 runs missed while the tick did not run; running once now"]]);
    assert.deepEqual(b.seen.printed, [
        'schedule tick: missed 0a1b2c3d "shop-api: lint", 89 runs, from 2031-05-06 10:01 UTC to 2031-05-06 11:29 UTC',
        'schedule tick: started 0a1b2c3d "shop-api: lint", pid 5001, due 2031-05-06 11:30 UTC',
    ]);
    assert.equal(b.stored()[0].lastDue, iso(T0 + 90 * MINUTE));
    b.tick(T0 + 91 * MINUTE + 5000);
    // The stand-in run wrote no journal line, as a run cut off by a restart would not: it is recorded as lost.
    assert.deepEqual([b.seen.starts.length, b.journal().length, b.seen.notices.length], [2, 2, 1], "then the normal cadence");
    assert.deepEqual(b.journal().map((r) => r.outcome), ["missed", "lost"]);
});

test("tick: the real launchd case — due :30 to :33 while the tick was off: :30, :31 and :32 missed in one line and one notice, :33 starts", () => {
    const b = bench([job({ lastDue: iso(T0 + 29 * MINUTE) })]);
    assert.equal(b.tick(T0 + 33 * MINUTE + 5000), 0);
    const rows = b.journal();
    assert.deepEqual(rows.map((r) => [r.outcome, r.missed, r.missedFrom, r.missedTo]), [["missed", 3, iso(T0 + 30 * MINUTE), iso(T0 + 32 * MINUTE)]]);
    assert.deepEqual(b.seen.notices, [["dotime: missed shop-api: lint", "3 runs missed while the tick did not run; running once now"]]);
    assert.equal(b.seen.starts.length, 1);
    assert.equal(b.stored()[0].lastDue, iso(T0 + 33 * MINUTE));
});

test("tick: one due time missed by a tick a few seconds late gets its journal line but no notice", () => {
    const b = bench([job({ lastDue: iso(T0 + 29 * MINUTE) })]);
    assert.equal(b.tick(T0 + 31 * MINUTE + 3000), 0);
    assert.deepEqual(b.journal().map((r) => [r.outcome, r.missed, r.missedFrom]), [["missed", 1, iso(T0 + 30 * MINUTE)]]);
    assert.deepEqual(b.seen.notices, [], "a tick that drifted a few seconds is no gap worth a notice");
    assert.equal(b.seen.starts.length, 1);
    const far = bench([job({ every: "1h", lastDue: iso(T0) })]);
    far.tick(T0 + 2 * 60 * MINUTE + 5 * MINUTE);
    assert.equal(far.seen.notices.length, 1, "one missed time that is minutes old is a real gap, and is told");
    const two = bench([job({ every: "2m", lastDue: iso(T0) })]);
    two.tick(T0 + 4 * MINUTE);
    assert.equal(two.seen.notices.length, 1, "a 2-minute job off for one step is told, even on the exact minute");
});

test("tick: a gap with one due time only starts it, late, and reports nothing missed: that time was not skipped", () => {
    const b = bench([job({ every: "1h" })]);
    b.tick(T0 + 65 * MINUTE);
    assert.deepEqual(b.seen.notices, []);
    assert.deepEqual(b.journal(), []);
    assert.equal(b.seen.starts.length, 1);
});

test("tick: while the last run still waits or runs, no second start; one busy line per due time, then a start once it ended", () => {
    const b = bench([job()], { live: new Set([5001]) });
    b.tick(T0 + MINUTE);
    b.tick(T0 + 2 * MINUTE);
    b.tick(T0 + 2 * MINUTE + 30_000);
    b.tick(T0 + 3 * MINUTE);
    assert.equal(b.seen.starts.length, 1);
    const busy = b.journal();
    assert.deepEqual(busy.map((r) => [r.outcome, r.scheduled, r.busyPid, r.queuedAt]), [
        ["busy", "0a1b2c3d", 5001, iso(T0 + 2 * MINUTE)], ["busy", "0a1b2c3d", 5001, iso(T0 + 3 * MINUTE)],
    ]);
    assert.equal(b.seen.printed[1], 'schedule tick: busy 0a1b2c3d "shop-api: lint", not started; the last run, pid 5001, still waits or runs');
    b.live.clear();
    b.tick(T0 + 4 * MINUTE);
    assert.equal(b.seen.starts.length, 2);
    // The stand-in run ended with no journal line, so the tick records it as lost before the next start.
    assert.deepEqual(b.journal().map((r) => r.outcome), ["busy", "busy", "lost"]);
});

test("tick: a last run cut off with no journal line gets one lost line, then the missed rule decides: one catch-up, no burst", () => {
    const b = bench([job({ lastPid: 5000, lastBorn: T0, lastStart: iso(T0), lastDue: iso(T0) })]);
    b.tick(T0 + 30 * MINUTE + 10_000);
    const rows = b.journal();
    assert.deepEqual(rows.map((r) => [r.outcome, r.scheduled, r.lostPid, r.lastStart, r.reason?.class, r.reason?.source]), [
        ["lost", "0a1b2c3d", 5000, iso(T0), "lost", "tick"], ["missed", "0a1b2c3d", undefined, undefined, undefined, undefined],
    ]);
    assert.equal(b.seen.printed[0],
        'schedule tick: lost 0a1b2c3d "shop-api: lint", the last run, pid 5000, was cut off with no journal line; it counts as free');
    assert.equal(b.seen.starts.length, 1, "one catch-up run");
    b.tick(T0 + 31 * MINUTE + 10_000);
    assert.equal(b.journal().filter((r) => r.outcome === "lost").length, 2, "the stand-in run of the catch-up left no line either");
});

test("tick: no lost line when the last run wrote its own, when a claim of its slot is being settled, or when its slot already gave one", () => {
    const own = bench([job({ lastPid: 5000, lastBorn: T0, lastStart: iso(T0), lastDue: iso(T0) })]);
    appendFileSync(own.files.journal, `${JSON.stringify({ scheduled: "0a1b2c3d", pid: 5000, outcome: "ran", exit: 0, queuedAt: iso(T0 + 1000) })}\n`);
    own.tick(T0 + MINUTE);
    assert.deepEqual(own.journal().map((r) => r.outcome), ["ran"]);
    const claimed = bench([job({ lastPid: 5000, lastBorn: T0, lastStart: iso(T0), lastDue: iso(T0) })]);
    mkdirSync(claimed.files.lost, { recursive: true });
    writeFileSync(join(claimed.files.lost, "5000-slot-0-77-abcd.claim"), "{}");
    claimed.tick(T0 + MINUTE);
    assert.deepEqual(claimed.journal(), [], "the claimer writes the line");
    const gone = Number(spawnSync(NODE, ["-e", "console.log(process.pid)"], { encoding: "utf8" }).stdout);
    const slot = bench([job({ lastPid: gone, lastBorn: T0, lastStart: iso(T0), lastDue: iso(T0) })]);
    const run = {
        label: "shop-api: lint", cwd: slot.files.home, queuedAt: T0 + 500, startedAt: T0 + 1000, cmd: "npm run lint",
        extra: { pid: gone, scheduled: "0a1b2c3d" },
    };
    mkdirSync(slot.files.slots, { recursive: true });
    writeFileSync(join(slot.files.slots, "slot-0.json"), JSON.stringify({ pid: gone, at: T0, startedAt: T0 + 1000, pgid: gone, run }));
    slot.tick(T0 + MINUTE);
    assert.deepEqual(slot.journal().map((r) => [r.outcome, r.reason.source, r.scheduled]), [["lost", "slot", "0a1b2c3d"]]);
});

test("tick: a start held up 6 s by a slow notice keeps the run's own start, so a tick during the run says busy, not lost", async () => {
    // The clock is the real one, shifted: the tick begins 6 s before the notice returns, as when DOTIME_NOTIFY_CMD is
    // slow. Process ages come from ps, with no start ticks, as on macOS.
    let shift = -6000;
    const b = bench([job({ createdAt: iso(Date.now() - 10 * MINUTE) })]);
    const pids = [];
    Object.assign(b.deps, {
        now: () => Date.now() + shift,
        notify: (title, message) => { b.seen.notices.push([title, message]); shift = 0; },
        spawn: () => {
            const child = track(spawn(NODE, ["-e", "setTimeout(() => {}, 30_000)"], { detached: true, stdio: "ignore" }), { group: true });
            pids.push(child.pid);
            return child;
        },
        isGone: (owner) => processGone(owner, { readTicks: () => null }),
    });
    assert.equal(runTick(b.files, b.deps), 0);
    assert.deepEqual([pids.length, b.seen.notices.length], [1, 1], "one start, after one notice for the missed times");
    await new Promise((done) => setTimeout(done, 1200));
    shift = Date.parse(b.stored()[0].lastDue) + MINUTE + 1000 - Date.now();
    assert.equal(runTick(b.files, b.deps), 0, "the next due time, while the run still goes");
    assert.equal(pids.length, 1, "no second start beside the run that still goes");
    assert.deepEqual(b.journal().map((r) => r.outcome), ["missed", "busy"]);
    assert.equal(b.seen.printed.at(-1), `schedule tick: busy 0a1b2c3d "shop-api: lint", not started; the last run, pid ${pids[0]}, still waits or runs`);
    process.kill(-pids[0], "SIGKILL");
});

test("tick: a gap while the last run still goes is reported, and nothing starts", () => {
    const b = bench([job({ lastPid: 5000, lastBorn: T0 })], { live: new Set([5000]) });
    b.tick(T0 + 10 * MINUTE);
    assert.deepEqual(b.journal().map((r) => r.outcome), ["missed", "busy"]);
    assert.deepEqual(b.seen.notices, [
        ["dotime: missed shop-api: lint", "9 runs missed while the tick did not run; not started now: the last run is still going"],
    ]);
    assert.equal(b.seen.starts.length, 0);
});

const failing = (code) => () => { throw Object.assign(new Error(`${code}: cannot write`), { code }); };

test("tick: when schedule.json cannot be saved, nothing starts, one notice is sent, and each tick exits 1", () => {
    const b = bench([job()]);
    b.deps.writeSchedule = failing("ENOSPC");
    for (let m = 1; m <= 5; m++) assert.equal(b.tick(T0 + m * MINUTE + 5000), 1, `tick ${m}`);
    assert.equal(b.seen.starts.length, 0, "the due time could not be saved, so it is not started");
    assert.deepEqual(b.journal(), [], "and no missed line every minute");
    assert.deepEqual(b.seen.notices, [
        ["dotime: schedule tick stopped", `${b.files.schedule} could not be saved (ENOSPC); no scheduled job starts until it can`],
    ]);
    assert.equal(b.seen.said.length, 5);
    assert.equal(b.seen.said[0], `schedule tick: ${b.files.schedule} could not be saved (ENOSPC); nothing was started`);
    assert.equal(b.stored()[0].lastDue, undefined);
    delete b.deps.writeSchedule;
    assert.equal(b.tick(T0 + 6 * MINUTE + 5000), 0);
    assert.equal(b.seen.starts.length, 1, "once it can save again: one missed line and one catch-up run");
    assert.deepEqual(b.journal().map((r) => [r.outcome, r.missed]), [["missed", 5]]);
    assert.equal(readJson(b.files.tickNotes).save, undefined, "the problem is forgotten once it is gone");
    b.deps.writeSchedule = failing("ENOSPC");
    b.tick(T0 + 7 * MINUTE + 5000);
    assert.equal(b.seen.notices.at(-1)[0], "dotime: schedule tick stopped", "so a new failure is told again");
});

test("tick: a run whose pid could not be saved counts as going until its journal line comes", () => {
    const b = bench([job()]);
    let writes = 0;
    b.deps.writeSchedule = (file, jobs) => { if (++writes === 2) failing("EACCES")(); writeSchedule(file, jobs); };
    assert.equal(b.tick(T0 + MINUTE), 0);
    assert.equal(b.seen.starts.length, 1);
    assert.match(b.seen.said[0], /^schedule tick: .*schedule\.json could not be saved after the start of 0a1b2c3d "shop-api: lint" \(EACCES\); /);
    const [stored] = b.stored();
    assert.deepEqual([stored.lastDue, stored.lastStart, stored.lastPid], [iso(T0 + MINUTE), iso(T0 + MINUTE), undefined]);
    assert.equal(b.tick(T0 + 2 * MINUTE), 0);
    assert.equal(b.seen.starts.length, 1, "no second start");
    assert.deepEqual(b.journal().map((r) => [r.outcome, r.busyPid]), [["busy", undefined]]);
    assert.equal(b.seen.printed.at(-1),
        'schedule tick: busy 0a1b2c3d "shop-api: lint", not started; the last run, whose pid was not saved, still waits or runs');
    const ended = { v: 1, label: "shop-api: lint", scheduled: "0a1b2c3d", queuedAt: iso(T0 + MINUTE + 1000), outcome: "ran", exit: 0 };
    appendFileSync(b.files.journal, `${JSON.stringify(ended)}\n`);
    assert.equal(b.tick(T0 + 3 * MINUTE), 0);
    assert.equal(b.seen.starts.length, 2, "its journal line came, so it ended");
    const lost = { ...job(), lastStart: iso(T0) };
    assert.equal(stillGoing(lost, () => true, T0 + NO_PID_MS - 1), true);
    assert.equal(stillGoing(lost, () => true, T0 + NO_PID_MS), false, "at most a day");
});

test("tick: a schedule.json another user owns, or the group or others may write, runs nothing; one notice names the fix", () => {
    const b = bench([job()]);
    chmodSync(b.files.schedule, 0o664);
    const fix = `${b.files.schedule} may be written by its group; chmod 600 ${b.files.schedule} fixes it`;
    assert.equal(b.tick(T0 + MINUTE), 1);
    assert.equal(b.tick(T0 + 2 * MINUTE), 1);
    assert.equal(b.seen.starts.length, 0);
    assert.deepEqual(b.seen.said, [`schedule tick: nothing runs; ${fix}`, `schedule tick: nothing runs; ${fix}`]);
    assert.deepEqual(b.seen.notices, [["dotime: schedule not run", fix]]);
    chmodSync(b.files.schedule, 0o600);
    assert.equal(b.tick(T0 + 3 * MINUTE), 0);
    assert.equal(b.seen.starts.length, 1);
    assert.equal(runTick(b.files, { ...b.deps, uid: process.getuid() + 1, now: () => T0 + 4 * MINUTE }), 1);
    assert.match(b.seen.said.at(-1), /^schedule tick: nothing runs; .*schedule\.json belongs to user \d+, not to you/);
    assert.equal(b.seen.starts.length, 1);
    assert.equal(statSync(b.files.tickNotes).mode & 0o777, 0o600);
});

test("tick: a broken schedule.json is told in one notice, again only once the file changes, and its jobs are kept", () => {
    const b = bench([]);
    writeFileSync(b.files.schedule, "{ not json", { mode: 0o600 });
    assert.equal(b.tick(T0 + MINUTE), 1);
    assert.equal(b.tick(T0 + 2 * MINUTE), 1);
    assert.deepEqual(b.seen.notices.map((n) => n[0]), ["dotime: schedule cannot be used"]);
    assert.match(b.seen.notices[0][1], /schedule\.json cannot be used: it is not valid JSON; fix or remove it; no scheduled job runs until then$/);
    const later = new Date(Date.now() + 60_000);
    utimesSync(b.files.schedule, later, later);
    b.tick(T0 + 3 * MINUTE);
    assert.equal(b.seen.notices.length, 2, "a new change of the file is told again");
    assert.equal(readFileSync(b.files.schedule, "utf8"), "{ not json", "nothing is wiped");
});

test("tick: a lastDue that is not a time or lies ahead counts from now, said once", () => {
    for (const lastDue of [iso(T0 + 24 * 60 * MINUTE), "soon"]) {
        const b = bench([job({ lastDue })]);
        assert.equal(b.tick(T0 + 5 * MINUTE), 0);
        const why = lastDue === "soon" ? "is not a time" : "lies ahead of now";
        assert.deepEqual(b.seen.said, [`schedule tick: job 0a1b2c3d lastDue ${JSON.stringify(lastDue)} ${why}; its due times count from now`]);
        assert.equal(b.stored()[0].lastDue, iso(T0 + 5 * MINUTE));
        assert.equal(b.seen.starts.length, 0);
        assert.equal(b.tick(T0 + 6 * MINUTE), 0);
        assert.deepEqual([b.seen.starts.length, b.seen.said.length, b.journal().length], [1, 1, 0], "then the normal cadence");
    }
    const b = bench([job({ lastDue: iso(T0 + MINUTE + GRACE_MS) })]);
    b.tick(T0 + MINUTE);
    assert.deepEqual(b.seen.said, [], "a lastDue up to 2 min ahead is a clock that moved back a little, and is kept");
});

test("tick: a run with noSkip is started with run --no-skip, and its log is for its owner alone", () => {
    const b = bench([job({ noSkip: true })]);
    b.tick(T0 + MINUTE);
    assert.deepEqual(b.seen.starts[0].words, ["/opt/deployontime/queue/cli.mjs", "run", "--label=shop-api: lint", "--no-skip", "--", "npm", "run", "lint"]);
    assert.equal(statSync(join(b.files.scheduleRuns, "0a1b2c3d.log")).mode & 0o777, 0o600);
});

test("tick: the schedule-runs folder is made 0700, and an old 0644 log is made 0600 when the next run opens it", () => {
    const b = bench([job()]);
    b.tick(T0 + MINUTE);
    assert.equal(statSync(b.files.scheduleRuns).mode & 0o777, 0o700, "a new folder is private");
    const log = join(b.files.scheduleRuns, "0a1b2c3d.log");
    chmodSync(log, 0o644);
    b.tick(T0 + 2 * MINUTE);
    assert.equal(b.seen.starts.length, 2);
    assert.equal(statSync(log).mode & 0o777, 0o600, "the old log is made private");
});

test("history: the tick's own could-not-start lines count as jobs but not in the wait median and p90", () => {
    const j = job({ cwd: "/srv/shop-api" });
    const run = (wait) => JSON.stringify({
        v: 1, label: j.label, project: "shop-api", cwd: j.cwd, queuedAt: iso(T0), startedAt: iso(T0 + wait * MINUTE),
        endedAt: iso(T0 + (wait + 1) * MINUTE), waitMin: wait, runMin: 1, outcome: "ran", exit: 0, scheduled: j.id,
    });
    const noStart = JSON.stringify(tickRow(j, "could-not-start", T0, {}, 127));
    const { all } = summarize([run(10), run(20), run(30), noStart, noStart, noStart, noStart]);
    const alone = summarize([run(10), run(20), run(30)]).all;
    assert.equal(all.jobs, 7);
    assert.deepEqual([all.waitMedian, all.waitP90], [alone.waitMedian, alone.waitP90]);
    assert.ok(all.waitMedian >= 10);
});

test("tick: a second tick while one holds the lock returns 0 at once and does nothing", () => {
    const b = bench([job()]);
    writeFileSync(b.files.scheduleLock, JSON.stringify({ pid: process.pid, born: BORN }));
    const other = { ...b.deps, owner: { pid: 5999, born: T0 } };
    assert.equal(runTick(b.files, { ...other, now: () => T0 + MINUTE }), 0);
    assert.deepEqual(b.seen, { starts: [], printed: [], said: [], notices: [] });
    assert.equal(b.stored()[0].lastDue, undefined);
});

test("tick: a lock held for over ten minutes by a live tick gives exactly one notice and is not taken over", () => {
    const b = bench([job()]);
    writeFileSync(b.files.scheduleLock, JSON.stringify({ pid: process.pid, born: BORN }));
    const other = { ...b.deps, owner: { pid: 5999, born: T0 } };
    // The lock's age is read against the wall clock, as file times are.
    const aged = (ms) => utimesSync(b.files.scheduleLock, (Date.now() - ms) / 1000, (Date.now() - ms) / 1000);
    aged(5 * MINUTE);
    assert.equal(runTick(b.files, { ...other, now: () => T0 }), 0);
    assert.deepEqual(b.seen.notices, [], "not yet at five minutes");
    aged(15 * MINUTE);
    for (const at of [T0, T0 + MINUTE, T0 + 2 * MINUTE]) assert.equal(runTick(b.files, { ...other, now: () => at }), 0);
    assert.equal(b.seen.notices.length, 1);
    assert.match(b.seen.notices[0][1], new RegExp(`process ${process.pid} holds`));
    assert.deepEqual(JSON.parse(readFileSync(b.files.scheduleLock, "utf8")), { pid: process.pid, born: BORN }, "still the holder's");
    assert.deepEqual(b.seen.starts, []);
});

test("tick: a job whose folder is gone is journalled as could-not-start, and its due time is used up", () => {
    const b = bench([job({ cwd: "/nonexistent/shop-api" })]);
    b.tick(T0 + MINUTE);
    assert.equal(b.seen.starts.length, 0);
    assert.deepEqual(b.journal().map((r) => [r.outcome, r.exit, r.scheduled]), [["could-not-start", 127, "0a1b2c3d"]]);
    assert.deepEqual(b.seen.printed, ['schedule tick: not started 0a1b2c3d "shop-api: lint"; the folder /nonexistent/shop-api is missing']);
    assert.equal(b.stored()[0].lastDue, iso(T0 + MINUTE));
});

test("tick: a broken schedule.json exits 1 with a message; a broken job is skipped and the others still run", () => {
    const b = bench([]);
    writeFileSync(b.files.schedule, "{");
    assert.equal(b.tick(T0 + MINUTE), 1);
    assert.match(b.seen.said[0], /^schedule tick: .*schedule\.json cannot be used: it is not valid JSON; fix or remove it$/);
    const c = bench([job({ id: "ffffffff", every: "5s" }), job()]);
    assert.equal(c.tick(T0 + MINUTE), 0);
    assert.match(c.seen.said[0], /^schedule tick: job ffffffff skipped; "5s" is not a step/);
    assert.equal(c.seen.starts.length, 1);
});

test("startRun: a missing folder gives an error and starts nothing", () => {
    const files = paths({ DOTIME_HOME: tempDir("tick-home") });
    assert.deepEqual(startRun(job({ cwd: "/nonexistent" }), files, { spawn: () => assert.fail("no start") }), { error: "the folder /nonexistent is missing" });
});

// ---- real runs through the real `run` path ----

/** A state folder whose config lets any reading of this computer through, and the deps of the real command with the
 *  tick's clock in the test's hand. config: more settings for its config.json. */
function realBench(config = {}) {
    const home = tempDir("tick-real-home");
    writeFileSync(join(home, "config.json"), JSON.stringify({ pollMs: 60, ...config, health: WIDE_OPEN, limits: { killGraceMs: 250, orphanCheckMs: 80 } }));
    const env = cleanEnv(home);
    const files = paths({ DOTIME_HOME: home });
    const clock = { now: Date.now() };
    const printed = [];
    const deps = {
        ...scheduleDeps({ files }, "UTC", env), now: () => clock.now, wall: UTC, print: (l) => printed.push(l), say: (l) => printed.push(l),
        installed: () => true, newId: (() => { let n = 0; return () => `00000a0${n++}`; })(),
        spawn: (...a) => track(spawn(...a)),
    };
    const journal = () => (existsSync(files.journal) ? readFileSync(files.journal, "utf8").trim().split("\n").flatMap(parse) : []);
    const cli = (args, cwd) => spawnSync(NODE, [CLI, ...args], { env, cwd: cwd ?? home, encoding: "utf8" });
    return { home, files, env, clock, deps, printed, journal, cli };
}
const addJob = (r, words, cwd) => {
    assert.equal(cmdSchedule(["add", ...words], r.files, { ...r.deps, cwd: () => cwd }), 0, r.printed.join("\n"));
    return readSchedule(r.files.schedule).jobs.at(-1);
};
const rowsOf = (r, id) => r.journal().filter((row) => row.scheduled === id);
/** Waits until the job has n lines that are not busy lines and its last run has ended. */
const runFinished = (r, id, n) => until(() => rowsOf(r, id).filter((row) => row.outcome !== "busy").length >= n
    && !stillGoing(readSchedule(r.files.schedule).jobs.find((j) => j.id === id), processGone));

test("acceptance: a job every minute runs through the real run path, history counts it scheduled, and disable stops it", async () => {
    const r = realBench(), work = tempDir("tick-real-work");
    const j = addJob(r, ["--label", "docs-site: link check", "--every", "1m", "--", NODE, "-e", "console.log('links ok')"], work);
    const created = Date.parse(j.createdAt);
    r.clock.now = created + MINUTE + 1000;
    assert.equal(cmdSchedule(["tick"], r.files, r.deps), 0);
    await runFinished(r, j.id, 1);
    const [first] = rowsOf(r, j.id);
    assert.deepEqual([first.outcome, first.exit, first.label, first.scheduled, first.cwd], ["ran", 0, "docs-site: link check", j.id, j.cwd]);
    assert.equal(readFileSync(join(r.files.scheduleRuns, `${j.id}.log`), "utf8"), "links ok\n");
    r.clock.now = created + 2 * MINUTE + 1000;
    cmdSchedule(["tick"], r.files, r.deps);
    await runFinished(r, j.id, 2);
    const history = r.cli(["history", "--days", "1"]);
    assert.deepEqual(history.stdout.trim().split("\n").slice(1).map((row) => row.split(";")[0]), [
        "all projects: jobs 2, failed 0, stopped 0, timed out 0, refused 0, gave up 0, lost 0, flaky 0, scheduled 2",
        "docs-site: jobs 2, failed 0, stopped 0, timed out 0, refused 0, gave up 0, lost 0, flaky 0, scheduled 2",
    ]);
    const list = r.cli(["schedule", "list"]);
    assert.match(list.stdout, new RegExp(`^schedule ${j.id}: "docs-site: link check", every 1m, enabled; command .*, in .*; next: .*; last: ran, exit 0\\n$`));
    assert.equal(cmdSchedule(["disable", j.id], r.files, r.deps), 0);
    r.clock.now = created + 5 * MINUTE;
    r.printed.length = 0;
    assert.equal(cmdSchedule(["tick"], r.files, r.deps), 0);
    assert.deepEqual(r.printed, []);
    assert.equal(rowsOf(r, j.id).length, 2, "nothing more started");
    const manual = r.cli(["run", "--label", "docs-site: link check", "--", NODE, "-e", "0"], work);
    assert.equal(manual.status, 0, manual.stderr);
    assert.equal("scheduled" in r.journal().at(-1), false, "a manual run's line has no scheduled field");
});

test("acceptance: a run the tick started takes an extra slot like any job, and is journalled with extraSlot and scheduled", async (t) => {
    const r = realBench({ slots: 1, maxSlots: 2, extraSlotSettleSec: 0 }), work = tempDir("tick-real-work");
    t.after(feedCpuReading(r.home, 12));
    takeSlot(process.pid, "docs-site: build", 1, { startedAt: Date.now() - MINUTE }, r.files);
    const j = addJob(r, ["--label", "docs-site: link check", "--every", "1m", "--", NODE, "-e", "console.log('links ok')"], work);
    r.clock.now = Date.parse(j.createdAt) + MINUTE + 1000;
    assert.equal(cmdSchedule(["tick"], r.files, r.deps), 0);
    await runFinished(r, j.id, 1);
    const [line] = rowsOf(r, j.id);
    assert.deepEqual([line.outcome, line.exit, line.scheduled, line.extraSlot], ["ran", 0, j.id, true]);
});

test("acceptance: two failed scheduled runs, and the third scheduled start is refused with exit 3, journalled with scheduled", async () => {
    const r = realBench(), repo = makeRepo(join(tempDir("tick-real-repo"), "shop-api"));
    const j = addJob(r, ["--label", "shop-api: nightly check", "--every", "1m", "--", NODE, "-e", "process.exit(1)"], repo);
    const created = Date.parse(j.createdAt);
    for (let n = 1; n <= 3; n++) {
        r.clock.now = created + n * MINUTE + 1000;
        cmdSchedule(["tick"], r.files, r.deps);
        await runFinished(r, j.id, n);
    }
    assert.deepEqual(rowsOf(r, j.id).map((row) => [row.outcome, row.exit]), [["ran", 1], ["ran", 1], ["refused", 3]]);
    assert.match(readFileSync(join(r.files.scheduleRuns, `${j.id}.log`), "utf8"), /refused: exit 3; same check failed twice on unchanged code/);
    const manual = r.cli(["run", "--label", "shop-api: nightly check", "--", NODE, "-e", "process.exit(1)"], repo);
    assert.equal(manual.status, 3, "a manual run of the same check is refused the same way");
    assert.equal("scheduled" in r.journal().at(-1), false);
    assert.match(r.cli(["schedule", "list"]).stdout, /last: refused, exit 3\n$/);
});

test("acceptance: a scheduled check that passed and then failed on one commit gets the flaky note, as a manual one does", async () => {
    const r = realBench(), repo = makeRepo(join(tempDir("tick-real-repo"), "shop-api"));
    const marker = join(tempDir("tick-real-marker"), "seen");
    const script = `const fs = require("node:fs"); const seen = fs.existsSync(${JSON.stringify(marker)}); `
        + `fs.writeFileSync(${JSON.stringify(marker)}, "x"); process.exit(seen ? 1 : 0)`;
    // A job kind that is never skipped: a passed test on the same commit would be, as for a manual run.
    const j = addJob(r, ["--label", "shop-api: nightly job", "--every", "1m", "--", NODE, "-e", script], repo);
    const created = Date.parse(j.createdAt);
    for (let n = 1; n <= 2; n++) {
        r.clock.now = created + n * MINUTE + 1000;
        cmdSchedule(["tick"], r.files, r.deps);
        await runFinished(r, j.id, n);
    }
    const head = testGit(repo, "rev-parse", "HEAD").trim();
    assert.deepEqual(rowsOf(r, j.id).map((row) => [row.outcome, row.exit, row.head]), [["ran", 0, head], ["ran", 1, head]]);
    assert.match(readFileSync(join(r.files.scheduleRuns, `${j.id}.log`), "utf8"), /flaky: this check passed and failed on the same commit once/);
    assert.match(r.cli(["flaky"], repo).stdout, /^shop-api: nightly job; mixed on 1 commit, 1 pass and 1 failure/);
});

test("acceptance: a run that still goes at the next due time is not started again, and the busy line shows in history", async () => {
    const r = realBench(), work = tempDir("tick-real-work"), done = join(tempDir("tick-real-done"), "done");
    const wait = `const fs = require("node:fs"); const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(done)})) clearInterval(t); }, 20);`;
    const added = addJob(r, ["--label", "docs-site: long check", "--every", "1m", "--", NODE, "-e", wait], work);
    // Due a moment ago on the real clock, since the busy check compares the run's start with its real age.
    const created = Date.now() - MINUTE - 1000;
    const j = { ...added, createdAt: iso(created) };
    writeSchedule(r.files.schedule, [j]);
    r.clock.now = Date.now();
    cmdSchedule(["tick"], r.files, r.deps);
    await until(() => existsSync(join(r.home, "slots", "slot-0.json")) || existsSync(join(r.home, "slots", "slot-1.json")));
    r.clock.now = created + 2 * MINUTE;
    cmdSchedule(["tick"], r.files, r.deps);
    assert.deepEqual(rowsOf(r, j.id).map((row) => row.outcome), ["busy"]);
    writeFileSync(done, "");
    await runFinished(r, j.id, 1);
    assert.deepEqual(rowsOf(r, j.id).map((row) => row.outcome), ["busy", "ran"]);
    // The tick's clock is a minute ahead of the real one here, so the range ends later than now.
    const history = historyLines(readFileSync(r.files.journal, "utf8").trim().split("\n"), { from: 0, to: Date.now() + 5 * MINUTE, title: "all" }).lines;
    assert.equal(history[0], "history: all, jobs 1", "a busy line is no job");
    assert.equal(history[1].split(";")[0],
        "all projects: jobs 1, failed 0, stopped 0, timed out 0, refused 0, gave up 0, lost 0, flaky 0, scheduled 1, busy 1");
});

test("acceptance: two real ticks started at once start the due job once", async () => {
    const r = realBench(), work = tempDir("tick-real-work");
    const j = addJob(r, ["--label", "docs-site: link check", "--every", "1m", "--", NODE, "-e", "0"], work);
    writeSchedule(r.files.schedule, [{ ...j, createdAt: iso(Date.now() - MINUTE - 5000) }]);
    const tick = () => new Promise((done) => track(spawn(NODE, [CLI, "schedule", "tick"], { env: r.env, stdio: "ignore" })).on("close", done));
    assert.deepEqual(await Promise.all([tick(), tick()]), [0, 0]);
    await runFinished(r, j.id, 1);
    assert.equal(rowsOf(r, j.id).length, 1);
    assert.equal(existsSync(r.files.scheduleLock), false);
});

test("noticeBook: when its own file cannot be saved either, as on a full disk, a notice still goes out, at most once an hour", () => {
    const blocker = join(tempDir("tick-notes-full"), "a-file");
    writeFileSync(blocker, "");
    const notes = join(blocker, "schedule-notes.json");
    const sent = [];
    const tickAt = (iso) => noticeBook(notes, (title, message) => sent.push([iso, title, message]), Date.parse(iso));
    for (const iso of ["2040-01-01T10:57:05Z", "2040-01-01T10:58:05Z", "2040-01-01T10:59:05Z", "2040-01-01T11:00:05Z",
        "2040-01-01T11:01:05Z", "2040-01-01T11:59:05Z", "2040-01-01T12:00:05Z"]) {
        tickAt(iso).once("save", "ENOSPC", "dotime: schedule tick stopped", "schedule.json could not be saved (ENOSPC)");
    }
    assert.deepEqual(sent.map(([iso]) => iso), ["2040-01-01T11:00:05Z", "2040-01-01T12:00:05Z"]);
    assert.equal(existsSync(notes), false);
    const book = join(tempDir("tick-notes-ok"), "schedule-notes.json");
    const told = [];
    for (const minute of ["05", "06"]) {
        noticeBook(book, (title) => told.push(title), Date.parse(`2040-01-01T10:${minute}:05Z`)).once("save", "ENOSPC", "stopped", "x");
    }
    assert.deepEqual(told, ["stopped"], "with a file that saves, still once, at any minute");
});

test("tick: a journal read cut off by its cap never makes the last run lost, and the tick says why it did not judge it", () => {
    const b = bench([job({ lastPid: 5000, lastBorn: T0, lastStart: iso(T0), lastDue: iso(T0) })]);
    let text = `${JSON.stringify({ scheduled: "0a1b2c3d", pid: 5000, outcome: "ran", exit: 0, queuedAt: iso(T0 + 1000), endedAt: iso(T0 + 2000) })}\n`;
    for (let i = 0; i < 50; i++) text += `${JSON.stringify({ label: "docs-site: build", outcome: "ran", exit: 0, endedAt: iso(T0 + 3000 + i) })}\n`;
    appendFileSync(b.files.journal, text);
    b.deps.journalRead = { maxBytes: 1024, chunk: 512 };
    b.tick(T0 + MINUTE);
    assert.deepEqual(b.journal().filter((r) => r.outcome === "lost"), [], "no lost line while the run's own line was not read");
    assert.equal(b.seen.printed[0], 'schedule tick: not judged lost 0a1b2c3d "shop-api: lint", the last run, pid 5000, is gone, but the '
        + "journal could not be read back to its start (over the read cap); it counts as free");
});

test("startRun: a link or a FIFO in place of the run's log is refused; what the link points to is never written", () => {
    const files = paths({ DOTIME_HOME: tempDir("tick-log-home") });
    mkdirSync(files.scheduleRuns, { recursive: true });
    const target = join(tempDir("tick-log-target"), "keep.txt");
    writeFileSync(target, "mine\n");
    const one = job({ cwd: tempDir("tick-log-cwd") });
    symlinkSync(target, join(files.scheduleRuns, `${one.id}.log`));
    const linked = startRun(one, files, { spawn: () => assert.fail("no start") });
    assert.match(linked.error, /cannot be opened|not a regular file/);
    assert.equal(readFileSync(target, "utf8"), "mine\n");
    const pipe = join(files.scheduleRuns, "fifo-run.log");
    assert.equal(spawnSync("mkfifo", [pipe]).status, 0);
    const code = `import { startRun } from ${JSON.stringify(new URL("./tick.mjs", import.meta.url).href)}; `
        + `const r = startRun({ id: "fifo-run", cwd: ${JSON.stringify(one.cwd)}, label: "x", command: ["true"] }, `
        + `{ scheduleRuns: ${JSON.stringify(files.scheduleRuns)} }, { spawn: () => { throw new Error("no start"); } }); console.log(r.error);`;
    const ran = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 20_000 });
    assert.equal(ran.signal, null, "the open did not wait on the FIFO");
    assert.match(ran.stdout, /cannot be opened|not a regular file/, ran.stderr);
});
