// End to end: the tick starts real runs of the real cli.mjs through the real `run` path, with its clock still
// moved by hand, and the tests read the journal and `history` they leave.
import { cleanEnv, feedCpuReading, git as testGit, makeRepo, tempDir, track, until } from "./testkit.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { REFUSED_EXIT } from "./exit-codes.mjs";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { iso, MINUTE, NODE, parse, UTC } from "./tick.testkit.mjs";

const { stillGoing } = await import("./tick.mjs");
const { readSchedule, writeSchedule } = await import("./timetable.mjs");
const { paths } = await import("./settings.mjs");
const { cmdSchedule } = await import("./schedule.mjs");
const { historyLines, scheduleDeps } = await import("./cli.mjs");
const { processGone, takeSlot } = await import("./slots.mjs");

const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url));
const WIDE_OPEN = { loadPerCore: 1000, minFreeMemPct: 0, minFreeDiskGB: 0, minBatteryPct: 0 };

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

test(`acceptance: two failed scheduled runs, and the third scheduled start is refused with exit ${REFUSED_EXIT}, journalled with scheduled`, async () => {
    const r = realBench(), repo = makeRepo(join(tempDir("tick-real-repo"), "shop-api"));
    const j = addJob(r, ["--label", "shop-api: nightly check", "--every", "1m", "--", NODE, "-e", "process.exit(1)"], repo);
    const created = Date.parse(j.createdAt);
    for (let n = 1; n <= 3; n++) {
        r.clock.now = created + n * MINUTE + 1000;
        cmdSchedule(["tick"], r.files, r.deps);
        await runFinished(r, j.id, n);
    }
    assert.deepEqual(rowsOf(r, j.id).map((row) => [row.outcome, row.exit]), [["ran", 1], ["ran", 1], ["refused", REFUSED_EXIT]]);
    assert.match(readFileSync(join(r.files.scheduleRuns, `${j.id}.log`), "utf8"),
        new RegExp(String.raw`refused: exit ${REFUSED_EXIT}; same check failed twice on unchanged code`));
    const manual = r.cli(["run", "--label", "shop-api: nightly check", "--", NODE, "-e", "process.exit(1)"], repo);
    assert.equal(manual.status, REFUSED_EXIT, "a manual run of the same check is refused the same way");
    assert.equal("scheduled" in r.journal().at(-1), false);
    assert.match(r.cli(["schedule", "list"]).stdout, new RegExp(String.raw`last: refused, exit ${REFUSED_EXIT}\n$`));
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
