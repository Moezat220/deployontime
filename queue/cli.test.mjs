// The functions of cli.mjs, called in this process: main, the status lines and the history rows. The end-to-end
// tests start the real cli.mjs and have files of their own; tests that need a made-up health reading or a clock that
// jumps ahead run the same command in this process instead, in run.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MINUTE, slots } from "./cli.testkit.mjs";

const { historyRow, main, statusLines } = await import("./cli.mjs");

// ---- functions ----

test("main: returns the exit code of each command instead of ending the process", async () => {
    assert.equal(await main(["run", "--label", "docs-site: build"]), 2);
    assert.equal(await main(["history", "--days", "abc"]), 2);
    assert.equal(await main(["passed", "--mach", "lint"]), 2);
    assert.equal(await main(["history", "--day", "2040-01-01"]), 0);
    assert.equal(await main(["flaky", "--days", "0"]), 2);
    assert.equal(await main(["reasons", "--days", "0"]), 2);
    assert.equal(await main(["review", "--json", "--json", "--", "make", "review"]), 2);
});

test("statusLines: one line per running job, per waiting job and for the gate", () => {
    const now = Date.UTC(2031, 5, 9, 10, 0);
    const holders = [
        { label: "docs-site: build", pid: 3101, startedAt: now - 23 * MINUTE, kind: "build", limitMin: 30, killMin: 30, longRunMin: 20 },
        {
            label: "mobile-app: store upload", pid: 3102, startedAt: now - 9 * MINUTE, kind: "deploy",
            limitMin: 12, killMin: 24, longRunMin: 20, priority: true,
        },
        { label: "shop-api: lint", pid: 3103, at: now - 2 * MINUTE },
    ];
    const queue = [
        { label: "shop-api: integration suite", pid: 3104, at: now - 6 * MINUTE, priority: true },
        { label: "docs-site: link check", pid: 3105, at: now - 30_000 },
    ];
    assert.deepEqual(statusLines({ holders, queue, gate: "no free slot: 3 of 3 taken", max: 3, now }), [
        "slots: 3 of 3 taken, 2 waiting",
        'running "docs-site: build": pid 3101, kind build, 23 min so far, limit 30 min, 7 min left, past the 20 min long-run mark',
        'running "mobile-app: store upload": pid 3102, kind deploy, 9 min so far, limit 12 min, priority (warning at 12 min, stop at 24 min), 15 min left',
        'running "shop-api: lint": pid 3103, 2 min so far, limit unknown',
        'waiting 1 "shop-api: integration suite": pid 3104, 6 min so far, priority',
        'waiting 2 "docs-site: link check": pid 3105, 1 min so far',
        "gate: shut; no free slot: 3 of 3 taken",
    ]);
});

test("statusLines: a slot held while what its gone holder left in its group is stopped says so, with the times in the zone", () => {
    const now = Date.UTC(2031, 5, 9, 10, 0);
    const gone = { label: "shop-api: e2e", pid: 3101, pgid: 3101, startedAt: now - 5 * MINUTE, limitMin: 30, killMin: 30, stopping: true };
    const show = (stop) => statusLines({ holders: [{ ...gone, stop }], queue: [], gate: "", max: 2, now, tz: "Europe/Berlin" })[1];
    assert.equal(show({ termAt: now - 4000, killDue: now + 6000 }),
        'stopping what "shop-api: e2e" left in group 3101: TERM at 11:59 GMT+2, KILL due 12:00 GMT+2');
    assert.equal(show({ termAt: now - 60_000, killAt: now - 50_000 }),
        'stopping what "shop-api: e2e" left in group 3101: TERM at 11:59 GMT+2, KILL at 11:59 GMT+2');
    assert.equal(show(undefined), 'stopping what "shop-api: e2e" left in group 3101: TERM at a moment ago, KILL due after the grace');
});

test("statusLines: a job in an extra slot says so, and the count names a free base slot while jobs hold extra slots", () => {
    const now = Date.UTC(2031, 5, 9, 10, 0);
    const inSlot = (n, fields) => ({ file: `/state/slots/slot-${n}.json`, startedAt: now - 2 * MINUTE, ...fields });
    const first = inSlot(0, { label: "docs-site: build", pid: 3101 });
    const second = inSlot(1, { label: "mobile-app: bundle", pid: 3102 });
    const extra = inSlot(2, { label: "shop-api: lint", pid: 3103, extra: true });
    const show = (holders) => statusLines({ holders, queue: [], gate: "", max: 2, now });
    const line = (holders) => show(holders).find((l) => l.includes("shop-api: lint"));
    assert.match(line([first, second, extra]), /: pid 3103, extra slot, /);
    assert.equal(show([first, second, extra])[0], "slots: 3 taken (2 of 2 base, 1 extra), 0 waiting");
    assert.doesNotMatch(show([first, second])[1], /extra slot/);
    // The job in slot-0 ended: a base slot is free, and the line says so next to an open gate.
    assert.deepEqual([show([second, extra])[0], line([second, extra]), show([second, extra]).at(-1)], [
        "slots: 2 taken (1 of 2 base, 1 extra), 0 waiting", 'running "shop-api: lint": pid 3103, extra slot, 2 min so far, limit unknown',
        "gate: open",
    ]);
});

test("statusLines: a nested run is shown under the job it runs in and is not counted as taking a slot", () => {
    const now = Date.UTC(2031, 5, 9, 10, 0);
    const holders = [
        { file: "/state/slots/slot-0.json", label: "docs-site: test suite", pid: 3201, born: now - 6 * MINUTE, at: now - 5 * MINUTE },
        { file: "/state/slots/slot-1.json", label: "shop-api: lint", pid: 3202, born: now - 2 * MINUTE, at: now - MINUTE },
    ];
    const nested = [{
        label: "docs-site: unit tests", pid: 3205, outer: "slot-0", outerPid: 3201, outerBorn: now - 6 * MINUTE, at: now - 3 * MINUTE,
    }];
    assert.deepEqual(statusLines({ holders, queue: [], nested, gate: "no free slot: 2 of 2 taken", max: 2, now }), [
        "slots: 2 of 2 taken, 0 waiting",
        'running "docs-site: test suite": pid 3201, 5 min so far, limit unknown',
        '  nested "docs-site: unit tests": pid 3205, 3 min so far, no slot of its own',
        'running "shop-api: lint": pid 3202, 1 min so far, limit unknown',
        "gate: shut; no free slot: 2 of 2 taken",
    ]);
});

test("statusLines: a nested run inside a nested run is shown one step further in, and a waiting one says so", () => {
    const now = Date.UTC(2031, 5, 9, 10, 0);
    const holders = [{ file: "/state/slots/slot-0.json", label: "docs-site: test suite", pid: 3201, born: now - 6 * MINUTE, at: now - 5 * MINUTE }];
    const run = (pid, label, ago, outer, more = {}) => ({
        file: `/state/nested/nested-${pid}.json`, label, pid, born: now - ago * MINUTE, at: now - ago * MINUTE, ...outer, ...more,
    });
    const inSlot = { outer: "slot-0", outerPid: 3201, outerBorn: now - 6 * MINUTE };
    const inUnit = { outer: "nested-3205", outerPid: 3205, outerBorn: now - 4 * MINUTE };
    const nested = [
        run(3205, "docs-site: unit tests", 4, inSlot), run(3207, "docs-site: parser tests", 2, inUnit),
        run(3209, "docs-site: lexer tests", 1, inUnit, { waiting: true }), run(3210, "docs-site: link check", 1, inSlot, { waiting: true }),
    ];
    assert.deepEqual(statusLines({ holders, queue: [], nested, gate: "no free slot: 1 of 1 taken", max: 1, now }), [
        "slots: 1 of 1 taken, 0 waiting",
        'running "docs-site: test suite": pid 3201, 5 min so far, limit unknown',
        '  nested "docs-site: unit tests": pid 3205, 4 min so far, no slot of its own',
        '    nested "docs-site: parser tests": pid 3207, 2 min so far, no slot of its own',
        '    nested "docs-site: lexer tests": pid 3209, 1 min so far, waiting for a nested place under "docs-site: unit tests"',
        '  nested "docs-site: link check": pid 3210, 1 min so far, waiting for a nested place under "docs-site: test suite"',
        "gate: shut; no free slot: 1 of 1 taken",
    ]);
});

test("statusLines: a nested run counts its minutes from when it started to run, not from when it began to wait", () => {
    const now = Date.UTC(2031, 5, 9, 10, 0);
    const holders = [{ file: "/state/slots/slot-0.json", label: "docs-site: test suite", pid: 3201, born: now - 20 * MINUTE, at: now - 20 * MINUTE }];
    const inSlot = { outer: "slot-0", outerPid: 3201, outerBorn: now - 20 * MINUTE };
    const nested = [
        { label: "docs-site: unit tests", pid: 3205, ...inSlot, at: now - 12 * MINUTE, startedAt: now - 2 * MINUTE },
        { label: "docs-site: link check", pid: 3206, ...inSlot, at: now - 7 * MINUTE, waiting: true },
    ];
    assert.deepEqual(statusLines({ holders, queue: [], nested, gate: "", max: 1, now }).slice(2, 4), [
        '  nested "docs-site: unit tests": pid 3205, 2 min so far, no slot of its own',
        '  nested "docs-site: link check": pid 3206, 7 min so far, waiting for a nested place under "docs-site: test suite"',
    ]);
});

test("statusLines: a nested run is not shown under a later job that took the same slot after its outer job ended", () => {
    const now = Date.UTC(2031, 5, 9, 10, 0);
    const holders = [{ file: "/state/slots/slot-0.json", label: "shop-api: e2e", pid: 3301, born: now - 2 * MINUTE, at: now - MINUTE }];
    const older = { label: "docs-site: unit tests", pid: 3205, outer: "slot-0", at: now - 9 * MINUTE };
    const nested = [
        { ...older, outerPid: 3201, outerBorn: now - 12 * MINUTE },
        { ...older, pid: 3206, outerPid: 3301, outerBorn: now - 30 * MINUTE },
    ];
    assert.deepEqual(statusLines({ holders, queue: [], nested, gate: "", max: 1, now }), [
        "slots: 1 of 1 taken, 0 waiting",
        'running "shop-api: e2e": pid 3301, 1 min so far, limit unknown',
        "gate: open",
    ], "another pid, or the same pid with another start time, is another job");
});

test("statusLines: an empty queue with an open gate", () => {
    assert.deepEqual(statusLines({ holders: [], queue: [], gate: "", max: 2 }), ["slots: 0 of 2 taken, 0 waiting", "gate: open"]);
});

test("historyRow: how jobs ended, then how long they waited, then what held them back", () => {
    const totals = {
        jobs: 9, waited: 4, waitMinTotal: 31.5, waitWallMin: 18, blockedOnlyMin: 2.5, waitMedian: 0.5, waitP90: 11,
        gaveUp: 1, failed: 2, stopped: 0, timedOut: 1, refused: 3, waitBy: { slots: 27, disk: 4.5 },
    };
    assert.equal(
        historyRow("shop-api", totals),
        "shop-api: jobs 9, failed 2, stopped 0, timed out 1, refused 3, gave up 1, lost 0, flaky 0, scheduled 0; "
            + "waited: jobs 4, sum 31.5 min, clock 18 min, clock with no job running 2.5 min, median 0.5 min, p90 11 min; "
            + "held by: slots 27 min, disk 4.5 min",
    );
    assert.equal(historyRow("docs-site", { ...totals, waitBy: {} }).endsWith("; held by: nothing"), true);
    const flakyTwo = "shop-api: jobs 9, failed 2, stopped 0, timed out 1, refused 3, gave up 1, lost 0, flaky 2, scheduled 0; ";
    assert.equal(historyRow("shop-api", totals, 2).startsWith(flakyTwo), true);
});

test("historyRow: skipped jobs and the run time they saved follow the outcomes, once there are any", () => {
    const totals = {
        jobs: 5, waited: 0, waitMinTotal: 0, waitWallMin: 0, blockedOnlyMin: 0, waitMedian: 0, waitP90: 0,
        gaveUp: 0, failed: 1, stopped: 0, timedOut: 0, refused: 0, skipped: 3, savedMin: 13.5, waitBy: {},
    };
    assert.equal(
        historyRow("shop-api", totals),
        "shop-api: jobs 5, failed 1, stopped 0, timed out 0, refused 0, gave up 0, lost 0, skipped 3 (saved 13.5 min), flaky 0, scheduled 0; "
            + "waited: jobs 0, sum 0 min, clock 0 min, clock with no job running 0 min, median 0 min, p90 0 min; held by: nothing",
    );
    assert.equal(historyRow("shop-api", { ...totals, skipped: 0, savedMin: 0 }).includes("skipped"), false);
});

test("historyRow: the jobs the schedule tick started, then its missed and busy lines once there are any", () => {
    const totals = {
        jobs: 4, waited: 0, waitMinTotal: 0, waitWallMin: 0, blockedOnlyMin: 0, waitMedian: 0, waitP90: 0,
        gaveUp: 0, failed: 1, stopped: 0, timedOut: 0, refused: 1, scheduled: 3, missed: 2, busy: 1, waitBy: {},
    };
    assert.equal(historyRow("shop-api", totals, 1).split(";")[0],
        "shop-api: jobs 4, failed 1, stopped 0, timed out 0, refused 1, gave up 0, lost 0, flaky 1, scheduled 3, missed 2, busy 1");
    assert.equal(historyRow("shop-api", { ...totals, missed: 0, busy: 0 }).split(";")[0],
        "shop-api: jobs 4, failed 1, stopped 0, timed out 0, refused 1, gave up 0, lost 0, flaky 0, scheduled 3");
});
