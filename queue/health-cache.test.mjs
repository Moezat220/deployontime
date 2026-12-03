// The shared reading: waiters share one reading per poll time through the cache file, also when their readings
// overlap in time, and a broken cache only means a fresh reading.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { tempDir } from "./testkit.mjs";
import { cachedHealth, MAX_SHARED_READING_MS } from "./health.mjs";
import { LIMITS } from "./health.testkit.mjs";

// Worker threads that each poll the shared reading as a waiting job does, on one virtual clock. A worker runs until
// it waits (its poll sleep or the second the CPU reading takes); then the next waiter in time order runs. So two
// readings overlap in time as they do between real processes, without real waits.
const WAITER = `
const { workerData, parentPort } = require("node:worker_threads");
(async () => {
    const { cachedHealth, readHealth } = await import(workerData.health);
    const ctl = new Int32Array(workerData.shared), slot = 1 + 2 * workerData.id;
    const clock = () => Atomics.load(ctl, 0);
    const block = (ms) => {
        Atomics.store(ctl, slot + 1, clock() + ms);
        Atomics.store(ctl, slot, 1);
        Atomics.notify(ctl, slot);
        while (Atomics.load(ctl, slot) === 1) Atomics.wait(ctl, slot, 1);
    };
    let polls = 0, readings = 0, waits = 0;
    const times = () => { const at = clock(); return { at, cpus: [{ times: { user: at / 5, nice: 0, sys: 0, idle: (at * 4) / 5, irq: 0 } }] }; };
    const probes = {
        load: () => ({ load: 30, cores: 4 }), memory: () => 70, disk: () => 100, battery: () => null,
        cpuTimes: times, wait: (ms) => { waits++; block(ms); },
    };
    const read = (options) => { readings++; return readHealth({ ...options, probes, limits: workerData.limits }); };
    block(workerData.offset);
    while (clock() < workerData.until) {
        polls++;
        cachedHealth(workerData.file, workerData.pollMs, read, clock);
        block(workerData.pollMs);
    }
    parentPort.postMessage({ polls, readings, waits });
    Atomics.store(ctl, slot, 2);
    Atomics.notify(ctl, slot);
})();
`;

async function waitTogether({ offsets, pollMs, until }) {
    const file = join(tempDir("health-shared"), "health.json");
    const shared = new SharedArrayBuffer(4 * (1 + 2 * offsets.length)), ctl = new Int32Array(shared);
    const health = new URL("./health.mjs", import.meta.url).href;
    const workers = offsets.map((offset, id) => new Worker(WAITER, {
        eval: true, workerData: { health, shared, id, offset, pollMs, until, file, limits: LIMITS },
    }));
    const results = workers.map((worker) => once(worker, "message"));
    const slot = (id) => 1 + 2 * id, deadline = Date.now() + 30_000;
    const settle = (id) => {
        while (Atomics.load(ctl, slot(id)) === 0) {
            if (Date.now() > deadline) throw new Error(`waiter ${id} did not get to its next wait`);
            Atomics.wait(ctl, slot(id), 0, 100);
        }
    };
    try {
        offsets.forEach((_, id) => settle(id));
        for (;;) {
            const waiting = offsets.map((_, id) => id).filter((id) => Atomics.load(ctl, slot(id)) === 1);
            if (!waiting.length) break;
            const next = waiting.reduce((a, b) => (Atomics.load(ctl, slot(b) + 1) < Atomics.load(ctl, slot(a) + 1) ? b : a));
            Atomics.store(ctl, 0, Math.max(Atomics.load(ctl, 0), Atomics.load(ctl, slot(next) + 1)));
            Atomics.store(ctl, slot(next), 0);
            Atomics.notify(ctl, slot(next));
            settle(next);
        }
        return (await Promise.all(results)).map(([counts]) => counts);
    } finally {
        await Promise.all(workers.map((worker) => worker.terminate()));
    }
}

test("cachedHealth: waiters whose readings overlap in time still share them, and only the first ones wait for the CPU", async () => {
    const counts = await waitTogether({ offsets: [0, 700, 1400], pollMs: 3000, until: 40_000 });
    const sum = (key) => counts.reduce((total, c) => total + c[key], 0);
    assert.equal(sum("polls") >= 36, true, `polls: ${JSON.stringify(counts)}`);
    assert.equal(sum("readings") * 2 <= sum("polls"), true, `readings not shared: ${JSON.stringify(counts)}`);
    assert.equal(sum("waits") <= 2, true, `CPU waits after the first round: ${JSON.stringify(counts)}`);
});

test("cachedHealth: one reading per poll time, shared through the cache file", () => {
    const file = join(tempDir("health"), "health.json");
    let readings = 0;
    const read = () => ({ load: ++readings, cores: 4, freePct: 50, diskGB: 80, battery: null });
    assert.equal(cachedHealth(file, 3000, read, () => 10_000).load, 1);
    assert.equal(cachedHealth(file, 3000, read, () => 12_999).load, 1, "a second waiter within the poll time");
    assert.equal(cachedHealth(file, 3000, read, () => 13_000).load, 2, "a new reading once the poll time has passed");
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { at: 13_000, reading: { load: 2, cores: 4, freePct: 50, diskGB: 80, battery: null } });
    assert.equal(cachedHealth(file, 3000, read, () => 9_000).load, 3, "a reading from the future is not trusted");
});

test("cachedHealth: a broken or unwritable cache only means a fresh reading", () => {
    const dir = tempDir("health"), broken = join(dir, "health.json"), blocked = join(dir, "folder");
    writeFileSync(broken, "{");
    mkdirSync(join(blocked, "health.json"), { recursive: true });
    const read = () => ({ load: 0.5, cores: 4, freePct: 50, diskGB: 80, battery: null });
    assert.equal(cachedHealth(broken, 3000, read, () => 1000).load, 0.5);
    assert.equal(cachedHealth(join(blocked, "health.json"), 3000, read, () => 1000).load, 0.5);
});

test("cachedHealth: a shared reading older than 5 seconds is read fresh, also with a long poll time", () => {
    const file = join(tempDir("health-cache-age"), "health.json");
    let calls = 0;
    const read = () => ({ load: ++calls, cores: 4, freePct: 60, diskGB: 80, battery: null });
    const pollMs = 300_000;
    assert.equal(MAX_SHARED_READING_MS, 5000);
    assert.equal(cachedHealth(file, pollMs, read, () => 50_000).load, 1);
    assert.equal(cachedHealth(file, pollMs, read, () => 54_999).load, 1, "still young enough to share");
    assert.equal(cachedHealth(file, pollMs, read, () => 55_000).load, 2, "5 seconds old: read fresh");
});

test("cachedHealth: a saved reading removes the temporary files of the cache that a dead process left behind", () => {
    const dir = tempDir("health-temp"), file = join(dir, "health.json");
    const abandoned = join(dir, "health.json.tmp-40001"), inProgress = join(dir, "health.json.tmp-40002");
    const other = join(dir, "notes.json.tmp-40003");
    for (const temp of [abandoned, inProgress, other]) writeFileSync(temp, "{");
    const twoMinutesAgo = new Date(Date.now() - 2 * 60_000);
    for (const temp of [abandoned, other]) utimesSync(temp, twoMinutesAgo, twoMinutesAgo);
    cachedHealth(file, 3000, () => ({ load: 1, cores: 4, freePct: 50, diskGB: 80, battery: null }));
    assert.deepEqual(readdirSync(dir).sort(), ["health.json", "health.json.tmp-40002", "notes.json.tmp-40003"]);
    assert.equal(existsSync(abandoned), false);
});
