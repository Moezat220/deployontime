// The tick's files: a schedule.json that cannot be saved, is broken or is not safe, the lock, the run logs, and a
// job whose folder is gone.
import { tempDir } from "./testkit.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { bench, iso, job, MINUTE, T0 } from "./tick.testkit.mjs";

const { GRACE_MS, NO_PID_MS, runTick, startRun, stillGoing } = await import("./tick.mjs");
const { writeSchedule } = await import("./timetable.mjs");
const { readJson } = await import("./files.mjs");
const { paths } = await import("./settings.mjs");
const { BORN } = await import("./slots.mjs");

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
