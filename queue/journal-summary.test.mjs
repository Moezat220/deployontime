// The summaries of the journal: the time window, waiting time per gate, and the totals per project with their
// percentiles, skipped and scheduled jobs counted on their own.
import { test } from "node:test";
import assert from "node:assert/strict";
import { iso, MINUTE, run, skippedLine, stamp, START } from "./journal.testkit.mjs";

const { clockMinutes, historyWindow, isTickNote, summarize } = await import("./journal.mjs");

test("historyWindow: whole calendar days in the zone, ending now", () => {
    const now = Date.UTC(2031, 2, 14, 22, 10);
    assert.deepEqual(historyWindow({ days: 1, now, tz: "UTC" }), { from: Date.UTC(2031, 2, 14), to: now, title: "2031-03-14 so far, zone UTC" });
    assert.deepEqual(historyWindow({ days: 3, now, tz: "UTC" }), {
        from: Date.UTC(2031, 2, 12), to: now, title: "2031-03-12 through 2031-03-14 (3 days), zone UTC"
    });
    assert.equal(historyWindow({ days: 0.2, now, tz: "UTC" }).from, Date.UTC(2031, 2, 14));
    // 22:10 UTC is already the next morning in Kolkata.
    assert.equal(historyWindow({ days: 1, now, tz: "Asia/Kolkata" }).title, "2031-03-15 so far, zone Asia/Kolkata");
});

test("historyWindow: a single day runs from its midnight to the next, capped at now", () => {
    const now = Date.UTC(2031, 2, 14, 22, 10);
    assert.deepEqual(historyWindow({ day: "2031-03-11", now, tz: "Asia/Kolkata" }), {
        from: Date.UTC(2031, 2, 10, 18, 30), to: Date.UTC(2031, 2, 11, 18, 30),
        title: "2031-03-11, zone Asia/Kolkata"
    });
    assert.equal(historyWindow({ day: "2031-03-14", now, tz: "UTC" }).to, now);
});

test("clockMinutes: overlapping waits count once, and time with a job running is not blocked time", () => {
    const waits = [[2 * MINUTE, 14 * MINUTE], [6 * MINUTE, 20 * MINUTE], [30 * MINUTE, 33 * MINUTE]], runs = [[0, 9 * MINUTE], [31 * MINUTE, 40 * MINUTE]];
    assert.deepEqual(clockMinutes(waits, runs), { waitWallMin: 21, blockedOnlyMin: 12 });
    assert.deepEqual(clockMinutes(waits), { waitWallMin: 21, blockedOnlyMin: 21 });
    assert.deepEqual(clockMinutes([null, [5, 5]], [null]), { waitWallMin: 0, blockedOnlyMin: 0 });
});

test("summarize: median and p90 waits are nearest-rank percentiles, the same as the run limits use", () => {
    const lines = Array.from({ length: 10 }, (_, i) => run({ queuedAt: iso(i), startedAt: iso(i), endedAt: iso(i + 1), waitMin: i + 1 }));
    const { all } = summarize(lines, START, START + 60 * MINUTE);
    assert.deepEqual([all.waitMedian, all.waitP90], [5, 9]);
    assert.deepEqual([summarize([], START, START + MINUTE).all.waitMedian, summarize([], START, START + MINUTE).all.waitP90], [0, 0]);
});

test("summarize: time grows in step with the journal, also when one project has every line", () => {
    const rows = Array.from({ length: 50_000 }, (_, i) => ({
        project: "mobile-app", label: "mobile-app: lint", outcome: "ran", exit: 0, queuedAt: iso(i / 1000), waitMin: 0
    }));
    const began = performance.now(), { byProject } = summarize(rows, START, START + 60 * MINUTE);
    assert.equal(byProject["mobile-app"].jobs, 50_000);
    assert.ok(performance.now() - began < 1500, "50000 lines took too long");
});

test("summarize: totals per project, most waiting first, inside the time range", () => {
    const lines = [
        run({ queuedAt: iso(0), startedAt: iso(6), endedAt: iso(10), waitMin: 6, waitBy: { slots: 6 }, runMin: 4 }),
        run({ queuedAt: iso(2), startedAt: iso(10), endedAt: iso(11), waitMin: 8, waitBy: { slots: 5, memory: 3 }, runMin: 1, exit: 2 }),
        run({ queuedAt: iso(3), endedAt: iso(3.5), waitMin: 0.5, waitBy: {}, runMin: 0, outcome: "refused", exit: 3 }),
        run({
            project: "docs-site", label: "docs-site: build", queuedAt: iso(1), startedAt: iso(1), endedAt: iso(4),
            waitMin: 0, runMin: 3, outcome: "timed-out", exit: 124
        }),
        run({
            project: "docs-site", label: "docs-site: link check", queuedAt: iso(5), endedAt: iso(7),
            waitMin: 2, waitBy: { slots: 2 }, runMin: 0, outcome: "gave-up", exit: 75
        }),
        run({
            project: "docs-site", label: "docs-site: build", queuedAt: iso(12), startedAt: iso(12), endedAt: iso(13),
            waitMin: 0, runMin: 1, outcome: "stopped", exit: 143
        }),
        run({ queuedAt: iso(-900), startedAt: iso(-900), endedAt: iso(-890), waitMin: 0, runMin: 10 }),
        run({ queuedAt: iso(500), startedAt: iso(500), endedAt: iso(501), waitMin: 0, runMin: 1 }),
    ];
    const { all, byProject } = summarize(lines, START, START + 60 * MINUTE);
    assert.deepEqual(Object.keys(byProject), ["mobile-app", "docs-site"]);
    assert.deepEqual(
        [all.jobs, all.waited, all.waitMinTotal, all.runMinTotal, all.failed, all.stopped, all.timedOut, all.refused, all.gaveUp, all.waitBy],
        [6, 3, 16.5, 9, 1, 1, 1, 1, 1, { slots: 13, memory: 3 }],
    );
    const app = byProject["mobile-app"], docs = byProject["docs-site"];
    assert.deepEqual([app.jobs, app.waitMinTotal, app.waitWallMin, app.blockedOnlyMin, app.waitMedian, app.waitP90], [3, 14.5, 10, 6, 6, 8]);
    assert.deepEqual([docs.jobs, docs.waitWallMin, docs.blockedOnlyMin, docs.gaveUp, docs.timedOut, docs.stopped, docs.failed], [3, 2, 2, 1, 1, 1, 0]);
});

test("summarize: skipped jobs are counted per project with the run time of the stamps they relied on, and nothing else", () => {
    const lines = [
        run({ queuedAt: iso(0), startedAt: iso(0), endedAt: iso(6.5), runMin: 6.5 }),
        skippedLine({ queuedAt: iso(10), endedAt: iso(10) }),
        skippedLine({ queuedAt: iso(20), endedAt: iso(20) }),
        skippedLine({ project: "docs-site", label: "docs-site: lint", queuedAt: iso(30), endedAt: iso(30), stamp: { runMin: 1.2 } }),
    ];
    const { all, byProject } = summarize(lines, START, START + 60 * MINUTE);
    assert.deepEqual([all.jobs, all.skipped, all.savedMin, all.failed, all.runMinTotal, all.waited], [4, 3, 14.2, 0, 6.5, 0]);
    assert.deepEqual([byProject["mobile-app"].skipped, byProject["mobile-app"].savedMin], [2, 13]);
    assert.deepEqual([byProject["docs-site"].skipped, byProject["docs-site"].savedMin], [1, 1.2]);
});

test("summarize: skipped jobs never waited, so they are left out of the wait median and p90", () => {
    const lines = [4, 6, 8].map((waitMin, i) => run({ queuedAt: iso(i), startedAt: iso(i), endedAt: iso(i + 1), waitMin }));
    for (let i = 0; i < 3; i++) lines.push(skippedLine({ queuedAt: iso(10 + i), endedAt: iso(10 + i) }));
    const { all } = summarize(lines, START, START + 60 * MINUTE);
    assert.deepEqual([all.jobs, all.skipped, all.waitMedian, all.waitP90, all.waitMinTotal], [6, 3, 6, 8, 18]);
});

test("summarize: scheduled runs are counted as jobs and as scheduled; the tick's missed and busy lines only as such", () => {
    const at = "2031-03-14T10:00:00.000Z";
    const base = { v: 1, label: "shop-api: lint", project: "shop-api", queuedAt: at, startedAt: at, endedAt: at, waitMin: 0, runMin: 1 };
    const row = (more) => JSON.stringify({ ...base, ...more });
    const lines = [
        row({ outcome: "ran", exit: 0 }), row({ outcome: "ran", exit: 1, scheduled: "0a1b2c3d" }),
        row({ outcome: "refused", exit: 3, scheduled: "0a1b2c3d", startedAt: null }),
        row({ outcome: "missed", exit: null, scheduled: "0a1b2c3d", missed: 4, startedAt: null, runMin: 0, waitMin: 30 }),
        row({ outcome: "busy", exit: null, scheduled: "0a1b2c3d", startedAt: null, runMin: 0 }),
        JSON.stringify({ v: 1, label: "docs-site: build", queuedAt: at, outcome: "missed", scheduled: "4e5f6a7b", missed: 1 }),
    ];
    const { all, byProject } = summarize(lines);
    assert.deepEqual([all.jobs, all.failed, all.refused, all.scheduled, all.missed, all.busy, all.waitMinTotal], [3, 1, 1, 2, 2, 1, 0]);
    assert.deepEqual([byProject["shop-api"].jobs, byProject["shop-api"].missed, byProject["docs-site"].jobs, byProject["docs-site"].missed], [3, 1, 0, 1]);
    assert.equal(isTickNote({ outcome: "missed" }) && isTickNote({ outcome: "busy" }) && !isTickNote({ outcome: "ran" }), true);
});
