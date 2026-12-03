// reap() and its other notices, on made-up process tables: test runs outside the queue, overload, low disk and a
// slot whose job uses almost no CPU, and which state keys each check owns.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { readNotices } from "./testkit.mjs";
import { HOME, HOUR, MB, MINUTE, NOW, pass, SETTINGS } from "./reaper.testkit.mjs";

const { checkIdleServers, checkIdleSlots, checkLowDisk, checkOverload, checkStrayRuns } = await import("./reaper.mjs");

const testRun = (rootPid, ppid) => [
    { pid: rootPid, ppid, pgid: rootPid, age: 3 * MINUTE, cpu: 30, pcpu: 80, rss: 200 * MB, cmd: "node /srv/docs-site/node_modules/.bin/jest --ci" },
    ...[1, 2, 3, 4].map((n) => ({
        pid: rootPid + n, ppid: rootPid, pgid: rootPid, age: 3 * MINUTE, cpu: 20, pcpu: 95, rss: 700 * MB,
        cmd: "node /srv/docs-site/node_modules/jest-worker/build/workers/processChild.js",
    })),
];

test("reap: five jest processes using 3 GB with no queue job above them: noticed once, never stopped", async () => {
    const first = await pass(testRun(5200, 1));
    assert.deepEqual(first.stops, []);
    assert.deepEqual(first.notices, [[
        "dotime: unqueued test run",
        "unqueued test run: node jest, pid 5200, 5 test processes, 2.9 GB of memory, left running; "
            + 'hint: start large runs with dotime-queue run --label "<project>: <task>" -- <command>',
    ]]);
    const again = await pass(testRun(5200, 1), first.state, { now: NOW + 3 * HOUR });
    assert.deepEqual([again.notices, again.lines.filter((l) => l.startsWith("unqueued test run")).length], [[], 1]);
});

test("reap: a second unqueued run is held back until an hour has passed", async () => {
    const first = await pass(testRun(5200, 1));
    const soon = await pass([...testRun(5200, 1), ...testRun(5300, 1)], first.state, { now: NOW + 20 * MINUTE });
    assert.deepEqual(soon.notices, []);
    const later = await pass([...testRun(5200, 1), ...testRun(5300, 1)], soon.state, { now: NOW + 61 * MINUTE });
    assert.deepEqual(later.notices.map(([, text]) => text.includes("pid 5300")), [true]);
});

test("reap: a test run started by a slot holder is not reported", async () => {
    const queueProcess = {
        pid: 5100, ppid: 1, pgid: 5100, age: 4 * MINUTE, cpu: 1, pcpu: 0, rss: 50 * MB,
        cmd: "node queue/cli.mjs run --kind test -- yarn jest --ci",
    };
    const queued = await pass([queueProcess, ...testRun(5200, 5100)], {}, {
        holders: [{ pid: 5100, pgid: 5200, label: "docs-site: unit suite", startedAt: NOW - 3 * MINUTE }],
    });
    assert.deepEqual([queued.notices, queued.lines.some((l) => l.startsWith("unqueued"))], [[], false]);
    assert.equal((await pass([queueProcess, ...testRun(5200, 5100)])).notices.length, 1);
});

test("reap: overload is reported on the second run in a row, then at most once an hour", async () => {
    const busy = { load: 14, cores: 4, swapPct: 15.4, health: { freePct: 35, diskGB: 80 } };
    const rows = [
        { pid: 9100, ppid: 1, pgid: 9100, age: HOUR, cpu: 900, pcpu: 310, rss: MB, cmd: "/opt/tools/bin/node build.mjs" },
        { pid: 9101, ppid: 1, pgid: 9101, age: HOUR, cpu: 200, pcpu: 45, rss: MB, cmd: "postgres -D /srv/db" },
    ];
    const first = await pass(rows, {}, busy);
    assert.deepEqual([first.notices, first.state.streak, first.lines], [[], 1, ["overload seen: run 1 in a row, no notice this time"]]);
    const second = await pass(rows, first.state, { ...busy, now: NOW + 5 * MINUTE });
    assert.deepEqual(second.notices, [[
        "dotime: machine overloaded",
        "overloaded: busiest programs node 310%, postgres 45%; 4 cores at load 14.0, 80.0 GB of disk free, "
            + "35% of memory free, 15% of swap in use",
    ]]);
    const third = await pass(rows, second.state, { ...busy, now: NOW + 10 * MINUTE });
    assert.deepEqual([third.notices, third.state.streak], [[], 3]);
    const afterAnHour = await pass(rows, third.state, { ...busy, now: NOW + 70 * MINUTE });
    assert.equal(afterAnHour.notices.length, 1);
});

test("reap: a calm run in between resets the overload count", async () => {
    const busy = { load: 14, cores: 4 };
    const first = await pass([], {}, busy), calm = await pass([], first.state, { load: 2, cores: 4 }), third = await pass([], calm.state, busy);
    assert.deepEqual([calm.state.streak, third.state.streak, third.notices], [0, 1, []]);
});

test("reap: swap, memory and disk each count as overload, with unknown readings spelled out", async () => {
    for (const reading of [{ swapPct: 95 }, { health: { freePct: 5, diskGB: null } }, { health: { freePct: null, diskGB: 0 } }]) {
        const first = await pass([], {}, reading), second = await pass([], first.state, reading);
        assert.equal(second.notices.some(([title]) => title === "dotime: machine overloaded"), true, JSON.stringify(reading));
    }
    const unknown = await pass([], { streak: 1 }, { swapPct: 95 });
    assert.equal(unknown.notices[0][1], "overloaded: busiest programs not known; 1 cores at load 0.0, no disk reading, no memory reading, 95% of swap in use");
});

test("reap: low disk space is reported early, at most every six hours", async () => {
    const health = { freePct: 50, diskGB: 18.5 };
    const first = await pass([], {}, { health });
    assert.deepEqual(first.notices, [["dotime: disk space low", `disk low: 18.5 GB free, notice level ${SETTINGS.reaper.lowDiskGB} GB`]]);
    assert.deepEqual((await pass([], first.state, { health, now: NOW + 5 * HOUR })).notices, []);
    assert.equal((await pass([], first.state, { health, now: NOW + 6 * HOUR + MINUTE })).notices.length, 1);
    assert.deepEqual((await pass([], {}, { health: { freePct: 50, diskGB: SETTINGS.reaper.lowDiskGB } })).notices, []);
});

test("reap: sends the notice for a slot whose job uses almost no CPU", async () => {
    const holder = { pid: 6100, pgid: 6101, label: "mobile-app: bundle", project: "mobile-app", startedAt: NOW - 50 * MINUTE, killMin: 120 };
    const state = { slotIdle: { [`6100:${holder.startedAt}`]: { samples: [{ t: NOW - 15 * MINUTE, cpu: 33 }] } } };
    const run = await pass([], state, {
        holders: [holder],
        queue: [{ pid: 6200, label: "docs-site: build", at: NOW - 4 * MINUTE }],
        cpuPs: () => "6101 6100 6101 0:33.20\n",
    });
    assert.deepEqual(run.notices.map(([title]) => title), ["dotime: slot held by a quiet job"]);
    assert.equal(run.notices[0][1].includes(', holding up "docs-site: build" (4 min), '), true);
    assert.equal(run.state.slotIdle[`6100:${holder.startedAt}`].told, true);
    assert.deepEqual(Object.keys(readNotices(join(HOME, "notices"))), [`idle-slot:6100:${holder.startedAt}`]);
});

test("reap checks: each one returns only the state keys it owns", async () => {
    const ctx = {
        rows: [], groups: new Map(), holders: [], queue: [], now: NOW, dry: false, settings: SETTINGS, tz: "UTC",
        health: { freePct: 50, diskGB: 3 }, load: 0, cores: 4, swapPct: 0, myPgid: null, notify: () => {}, record: () => {},
        cpuPs: () => "", keep: null, isDevServer: () => false, stopIdle: assert.fail,
    };
    const state = { samples: {}, streak: 0, lastOverload: 0 };
    assert.deepEqual(Object.keys((await checkIdleServers(ctx, state)).state), ["samples", "stopFailedTold"]);
    assert.deepEqual(Object.keys(checkStrayRuns(ctx, state).state), ["strayTold"]);
    assert.deepEqual(Object.keys(checkIdleSlots(ctx, state).state), ["slotIdle"]);
    assert.deepEqual(Object.keys(checkOverload(ctx, state).state), ["streak", "lastOverload"]);
    assert.deepEqual(checkLowDisk(ctx, state), { state: { lastLowDisk: NOW }, lines: [`disk low: 3.0 GB free, notice level ${SETTINGS.reaper.lowDiskGB} GB`] });
});
