// The live CPU reading: when readHealth takes it, how long it waits, and the CPU times kept with the reading.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./testkit.mjs";
import { cachedHealth, healthVerdict, MAX_SHARED_READING_MS, MIN_CPU_SPAN_MS, OWN_CPU_SPAN_MS, readHealth, savedCpuTimes } from "./health.mjs";
import { gates, LIMITS } from "./health.testkit.mjs";

test("readHealth: combines the probes it is given", () => {
    const probes = { load: () => ({ load: 0.8, cores: 6 }), memory: () => 71, disk: () => 0, battery: () => null };
    const reading = readHealth({ probes: { ...probes, wait: assert.fail } });
    assert.deepEqual(reading, { load: 0.8, cores: 6, busyCpuPct: null, freePct: 71, diskGB: 0, battery: null });
});

// CPU times at a given time on a one-core computer that is 20% busy.
const timesAt = (at) => ({ at, cpus: [{ times: { user: at / 5, nice: 0, sys: 0, idle: (at * 4) / 5, irq: 0 } }] });

/** The CPU probes of that computer on a clock that moves only while a reading waits. waits: each wait in ms;
 *  snapshots: how often the CPU times were read. */
function machine(start) {
    const m = { now: start, waits: [], snapshots: 0 };
    m.probes = { cpuTimes: () => { m.snapshots++; return timesAt(m.now); }, wait: (ms) => { m.waits.push(ms); m.now += ms; } };
    return m;
}

test("readHealth: takes the live CPU reading only when the load is above its limit", () => {
    const m = machine(10_000);
    const probes = { memory: () => 71, disk: () => 50, battery: () => null, ...m.probes };
    const calm = readHealth({ probes: { ...probes, load: () => ({ load: 8, cores: 4 }) }, limits: LIMITS });
    assert.deepEqual([calm.busyCpuPct, m.waits], [null, []]);
    const loaded = readHealth({ probes: { ...probes, load: () => ({ load: 8.1, cores: 4 }) }, limits: LIMITS });
    assert.deepEqual([loaded.busyCpuPct, m.waits], [20, [OWN_CPU_SPAN_MS]]);
    assert.equal(healthVerdict(loaded, LIMITS).ok, true);
    const noLimits = readHealth({ probes: { ...probes, load: () => ({ load: 50, cores: 4 }) } });
    assert.deepEqual([noLimits.busyCpuPct, m.waits], [null, [OWN_CPU_SPAN_MS]]);
});

test("readHealth: with liveCpu takes the live CPU reading at any load, but not when another limit already holds", () => {
    const m = machine(10_000);
    const probes = { memory: () => 71, disk: () => 50, battery: () => null, load: () => ({ load: 1, cores: 4 }), ...m.probes };
    const calm = readHealth({ probes, limits: LIMITS, liveCpu: true });
    assert.deepEqual([calm.busyCpuPct, m.waits], [20, [OWN_CPU_SPAN_MS]]);
    assert.deepEqual(healthVerdict(calm, LIMITS), { ok: true, blocks: [] });
    const lowDisk = readHealth({ probes: { ...probes, disk: () => 3 }, limits: LIMITS, liveCpu: true });
    assert.deepEqual([lowDisk.busyCpuPct, m.waits], [null, [OWN_CPU_SPAN_MS]]);
    const noLimits = readHealth({ probes, liveCpu: true });
    assert.equal(noLimits.busyCpuPct, null);
});

test("readHealth: takes the live CPU reading last, and not at all when another limit already holds", () => {
    const order = [], m = machine(10_000);
    const probe = (name, value) => () => { order.push(name); return value; };
    const probes = {
        load: probe("load", { load: 30, cores: 4 }), memory: probe("memory", 71), disk: probe("disk", 50),
        battery: probe("battery", null),
        cpuTimes: () => { order.push("cpuTimes"); return m.probes.cpuTimes(); },
        wait: (ms) => { order.push("wait"); m.probes.wait(ms); },
    };
    assert.equal(readHealth({ probes, limits: LIMITS }).busyCpuPct, 20);
    assert.deepEqual(order, ["load", "memory", "disk", "battery", "cpuTimes", "wait", "cpuTimes"]);
    for (const shut of [{ memory: () => 3 }, { disk: () => 1 }, { battery: () => ({ onBattery: true, pct: 5, plugged: false }) }]) {
        const reading = readHealth({ probes: { ...probes, ...shut, wait: assert.fail }, limits: LIMITS });
        assert.equal(reading.busyCpuPct, null);
        assert.deepEqual(gates(reading).includes("load"), true, "the load still holds as the load alone would");
    }
});

test("cachedHealth: the shared reading carries the live CPU reading, so waiters do not each take one", () => {
    const file = join(tempDir("health"), "health.json"), m = machine(10_000);
    const probes = { load: () => ({ load: 30, cores: 4 }), memory: () => 71, disk: () => 50, battery: () => null, ...m.probes };
    const read = () => readHealth({ probes, limits: LIMITS });
    assert.equal(cachedHealth(file, 3000, read, () => 10_000).busyCpuPct, 20);
    assert.equal(cachedHealth(file, 3000, read, () => 11_000).busyCpuPct, 20);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).reading.busyCpuPct, 20);
    assert.deepEqual(m.waits, [OWN_CPU_SPAN_MS]);
});

test("cachedHealth: asked for the live CPU reading, it reads again when the shared reading has none, and shares its own", () => {
    const file = join(tempDir("health"), "health.json"), handed = [];
    let busyCpuPct = null;
    const read = (options) => {
        handed.push(options.liveCpu ?? false);
        return { load: 1, cores: 4, busyCpuPct, freePct: 50, diskGB: 80, battery: null, cpuTimes: timesAt(10_000) };
    };
    cachedHealth(file, 3000, read, () => 10_000);
    cachedHealth(file, 3000, read, () => 10_100);
    assert.deepEqual(handed, [false], "a plain reading is shared with a plain ask");
    cachedHealth(file, 3000, read, () => 10_200, { liveCpu: true });
    assert.deepEqual(handed, [false, true], "one without a CPU value is read again, with the live CPU reading");
    assert.equal(JSON.parse(readFileSync(file, "utf8")).liveCpu, true);
    cachedHealth(file, 3000, read, () => 10_300, { liveCpu: true });
    cachedHealth(file, 3000, read, () => 10_400);
    assert.deepEqual(handed, [false, true], "one taken with liveCpu is shared, even when another limit left it without a value");
    busyCpuPct = 33;
    cachedHealth(file, 3000, read, () => 20_000);
    assert.equal(cachedHealth(file, 3000, read, () => 20_100, { liveCpu: true }).busyCpuPct, 33);
    assert.deepEqual(handed, [false, true, false], "one with a CPU value serves the live CPU ask");
});

/** A reading under a high load on a fresh machine whose clock is at now, measured against cpuSince. */
function readAt(cpuSince, now = 20_000) {
    const m = machine(now);
    const probes = { load: () => ({ load: 30, cores: 4 }), memory: () => 71, disk: () => 50, battery: () => null, ...m.probes };
    const reading = readHealth({ probes, limits: LIMITS, cpuSince });
    return { reading, waits: m.waits, snapshots: m.snapshots };
}

test("readHealth: measures the CPU against saved CPU times without waiting, when they are old enough and young enough", () => {
    const since = (cpuSince) => {
        const { reading, waits } = readAt(cpuSince);
        return [reading.busyCpuPct, waits];
    };
    assert.deepEqual(since(timesAt(20_000 - MIN_CPU_SPAN_MS)), [20, []], "half a second old");
    assert.deepEqual(since(timesAt(20_000 - MAX_SHARED_READING_MS)), [20, []], "5 seconds old");
    assert.deepEqual(readAt(timesAt(17_000)).reading.cpuTimes, timesAt(20_000), "the reading carries the CPU times it ended on");
    const own = [20, [OWN_CPU_SPAN_MS]];
    assert.deepEqual(since(timesAt(20_000 - MAX_SHARED_READING_MS - 1)), own, "too old: a reading of its own");
    assert.deepEqual(since(timesAt(21_000)), own, "from the future");
    assert.deepEqual(since(null), own, "none saved");
    assert.deepEqual(since({ at: 18_000, cpus: "nonsense" }), own, "saved times that make no sense");
    const nonNumber = [{ times: { ...timesAt(18_000).cpus[0].times, user: "3600" } }];
    for (const cpus of [[null], [{}], nonNumber]) {
        assert.deepEqual(since({ at: 18_000, cpus }), own, `saved times that make no sense: ${JSON.stringify(cpus)}`);
    }
    assert.deepEqual(since({ at: 18_000, cpus: timesAt(90_000).cpus }), own, "counters that went backwards");
});

test("readHealth: saved CPU times younger than half a second wait only for the rest of the half second", () => {
    const young = readAt(timesAt(20_000 - 200));
    assert.deepEqual([young.reading.busyCpuPct, young.waits], [20, [MIN_CPU_SPAN_MS - 200]]);
    assert.deepEqual(young.reading.cpuTimes, timesAt(20_300), "it ends on the CPU times after the wait");
    assert.deepEqual(readAt(timesAt(20_000)).waits, [MIN_CPU_SPAN_MS], "taken at the same moment");
    assert.deepEqual(readAt(timesAt(20_000 - MIN_CPU_SPAN_MS + 1)).waits, [1], "one millisecond short");
});

test("readHealth: a reading of its own takes two CPU snapshots one span apart, and none without CPU times", () => {
    const own = readAt(null);
    assert.deepEqual([own.reading.busyCpuPct, own.waits, own.snapshots], [20, [OWN_CPU_SPAN_MS], 2]);
    assert.deepEqual(own.reading.cpuTimes, timesAt(20_000 + OWN_CPU_SPAN_MS), "it ends on the second snapshot");
    const probes = {
        load: () => ({ load: 30, cores: 4 }), memory: () => 71, disk: () => 50, battery: () => null,
        cpuTimes: () => { throw new Error("no cpu list"); }, wait: assert.fail,
    };
    assert.equal(readHealth({ probes, limits: LIMITS, cpuSince: timesAt(19_000) }).busyCpuPct, null);
});

test("readHealth: keeps the CPU times also when it does not measure the CPU, and none without limits", () => {
    const probes = {
        load: () => ({ load: 1, cores: 4 }), memory: () => 71, disk: () => 50, battery: () => null,
        cpuTimes: () => timesAt(30_000), wait: assert.fail,
    };
    assert.deepEqual(readHealth({ probes, limits: LIMITS }).cpuTimes, timesAt(30_000));
    assert.equal("cpuTimes" in readHealth({ probes }), false);
    const failing = readHealth({ probes: { ...probes, cpuTimes: () => { throw new Error("no cpu list"); } }, limits: LIMITS });
    assert.equal(failing.cpuTimes, null);
});

test("cachedHealth: keeps the CPU times beside the reading, hands them to the next reading, stamps the end time", () => {
    const file = join(tempDir("health"), "health.json");
    let now = 10_000;
    const handed = [];
    const read = ({ cpuSince }) => {
        handed.push(cpuSince);
        now += 1000;
        return { load: 1, cores: 4, busyCpuPct: null, freePct: 50, diskGB: 80, battery: null, cpuTimes: timesAt(now) };
    };
    const first = cachedHealth(file, 3000, read, () => now);
    assert.equal("cpuTimes" in first, false, "the CPU times stay out of the reading");
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
        at: 11_000, reading: { load: 1, cores: 4, busyCpuPct: null, freePct: 50, diskGB: 80, battery: null }, cpuTimes: timesAt(11_000),
    });
    now = 13_999;
    cachedHealth(file, 3000, read, () => now);
    assert.equal(handed.length, 1, "a reading that took a second is still shared for a whole poll time after it ended");
    now = 14_000;
    cachedHealth(file, 3000, read, () => now);
    assert.deepEqual(handed, [null, timesAt(11_000)]);
});

test("savedCpuTimes: the CPU times kept with the shared reading, or null without a usable file", () => {
    const dir = tempDir("health-saved"), file = join(dir, "health.json");
    assert.equal(savedCpuTimes(file), null, "no file yet");
    writeFileSync(file, "{");
    assert.equal(savedCpuTimes(file), null, "a broken file");
    cachedHealth(file, 3000, () => ({ load: 1, cores: 4, freePct: 50, diskGB: 80, battery: null, cpuTimes: timesAt(7000) }), () => 7000);
    assert.deepEqual(savedCpuTimes(file), timesAt(7000));
});
