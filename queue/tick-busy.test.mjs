// While the last run still waits or runs: busy lines instead of a second start, a lost line for a run cut off
// without its own, and gaps reported without a start.
import { track } from "./testkit.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { bench, iso, job, MINUTE, NODE, T0 } from "./tick.testkit.mjs";

const { runTick } = await import("./tick.mjs");
const { processGone } = await import("./slots.mjs");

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
