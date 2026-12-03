// The schedule tick, driven in this process: what is due, what was missed, and when a run starts. Busy and lost
// runs, broken files and real runs have files of their own.
import { tempDir } from "./testkit.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bench, iso, job, MINUTE, T0, UTC } from "./tick.testkit.mjs";

const { GRACE_MS, noticeBook, planTick, SCHEDULED_MARKER, stillGoing, tickRow } = await import("./tick.mjs");
const { summarize } = await import("./journal.mjs");
const { BORN, processGone } = await import("./slots.mjs");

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
