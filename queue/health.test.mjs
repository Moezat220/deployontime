// The health verdict and the battery: which reading shuts the gate and why, and how the power source is read on
// macOS and Linux. The CPU readings are in health-cpu.test.mjs, the shared reading in health-cache.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { healthVerdict, parsePower, powerState, readBattery } from "./health.mjs";
import { gates, LIMITS } from "./health.testkit.mjs";

const roomy = { load: 1.5, cores: 4, freePct: 45, diskGB: 120, battery: null };
const texts = (sample, limits = LIMITS) => healthVerdict(sample, limits).blocks.map((b) => b.text);

test("healthVerdict: open when every reading is inside its limit", () => {
    assert.deepEqual(healthVerdict(roomy, LIMITS), { ok: true, blocks: [] });
});

test("healthVerdict: names load, memory and disk with the reading and the limit", () => {
    assert.deepEqual(healthVerdict({ ...roomy, load: 9 }, LIMITS), { ok: false, blocks: [{ gate: "load", text: "load too high: 9.0 now, 8.0 allowed" }] });
    assert.deepEqual(texts({ ...roomy, freePct: 9 }), ["memory too low: 9% free, 25% needed"]);
    assert.deepEqual(texts({ ...roomy, diskGB: 4.5 }), ["disk too low: 4.5 GB free, 12 GB needed"]);
    assert.deepEqual(gates({ load: 30, cores: 4, freePct: 3, diskGB: 1 }), ["load", "memory", "disk"]);
});

test("healthVerdict: a reading of 0 shuts the gate, an unknown reading does not", () => {
    assert.deepEqual(texts({ ...roomy, diskGB: 0 }), ["disk too low: 0.0 GB free, 12 GB needed"]);
    assert.deepEqual(gates({ ...roomy, freePct: 0 }), ["memory"]);
    assert.equal(healthVerdict({ ...roomy, diskGB: null, freePct: null }, LIMITS).ok, true);
});

test("healthVerdict: a low battery counts only while the computer runs on it", () => {
    assert.deepEqual(
        texts({ ...roomy, battery: { onBattery: true, pct: 30, plugged: false } }),
        ["battery too low: 30% left, more than 30% needed, not plugged in"],
    );
    assert.deepEqual(
        texts({ ...roomy, battery: { onBattery: true, pct: 6, plugged: true } }),
        ["battery too low: 6% left, more than 30% needed, plugged in but still draining"],
    );
    assert.equal(healthVerdict({ ...roomy, battery: { onBattery: true, pct: 31, plugged: false } }, LIMITS).ok, true);
    assert.equal(healthVerdict({ ...roomy, battery: { onBattery: false, pct: 2, plugged: true } }, LIMITS).ok, true);
});

test("healthVerdict: judges by the limits it is handed", () => {
    assert.deepEqual(gates({ ...roomy, freePct: 45 }, { ...LIMITS, minFreeMemPct: 50 }), ["memory"]);
    assert.deepEqual(gates({ ...roomy, load: 9 }, { ...LIMITS, loadPerCore: 3 }), []);
});

test("healthVerdict: a high load holds a job only while the CPU is busy now", () => {
    assert.deepEqual(healthVerdict({ ...roomy, load: 14.8, busyCpuPct: 12 }, LIMITS), { ok: true, blocks: [] }, "load high, CPU idle");
    assert.deepEqual(healthVerdict({ ...roomy, load: 14.8, busyCpuPct: 89.9 }, LIMITS).ok, true, "just below the CPU limit");
    assert.deepEqual(texts({ ...roomy, load: 14.8, busyCpuPct: 96.6 }), ["load too high: 14.8 now, 8.0 allowed; CPU 97% busy now"]);
    assert.deepEqual(texts({ ...roomy, load: 14.8, busyCpuPct: 90 }), ["load too high: 14.8 now, 8.0 allowed; CPU 90% busy now"]);
    assert.deepEqual(healthVerdict({ ...roomy, load: 1.5, busyCpuPct: 100 }, LIMITS), { ok: true, blocks: [] }, "load low, CPU busy");
    assert.deepEqual(gates({ ...roomy, load: 14.8, busyCpuPct: 50 }, { ...LIMITS, busyCpuPct: 40 }), ["load"]);
});

test("healthVerdict: limits without busyCpuPct judge the CPU by the default", () => {
    const { busyCpuPct, ...noCpuLimit } = LIMITS;
    assert.deepEqual(gates({ ...roomy, load: 14.8, busyCpuPct: 95 }, noCpuLimit), ["load"]);
    assert.deepEqual(gates({ ...roomy, load: 14.8, busyCpuPct: 89 }, noCpuLimit), []);
});

test("healthVerdict: without a live CPU reading a high load holds as before", () => {
    assert.deepEqual(texts({ ...roomy, load: 9, busyCpuPct: null }), ["load too high: 9.0 now, 8.0 allowed"]);
    assert.deepEqual(texts({ ...roomy, load: 9, busyCpuPct: Number.NaN }), ["load too high: 9.0 now, 8.0 allowed"]);
});

const unplugged = "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=2)\t37%; discharging; 1:25 remaining present: true\n";
const charging = "Now drawing from 'AC Power'\n -InternalBattery-0 (id=2)\t91%; charging; 0:15 remaining present: true\n";
const drainingOnMains = "Now drawing from 'AC Power'\n -InternalBattery-0 (id=2)\t58%; discharging; (no estimate) present: true\n";
const full = "Now drawing from 'AC Power'\n -InternalBattery-0 (id=2)\t100%; charged; 0:00 remaining present: true\n";

test("parsePower: power source, charge level and charge state", () => {
    assert.deepEqual(parsePower(unplugged), { ac: false, pct: 37, charge: "discharging" });
    assert.deepEqual(parsePower(charging), { ac: true, pct: 91, charge: "charging" });
    assert.deepEqual(parsePower(full), { ac: true, pct: 100, charge: "charged" });
    assert.deepEqual(parsePower("Now drawing from 'AC Power'\n"), { ac: true, pct: null, charge: null });
    assert.deepEqual(parsePower(""), { ac: null, pct: null, charge: null });
});

test("powerState: on battery when unplugged, or when plugged in and still losing charge", () => {
    assert.deepEqual(powerState(parsePower(unplugged)), { onBattery: true, plugged: false });
    assert.deepEqual(powerState(parsePower(charging)), { onBattery: false, plugged: true });
    assert.deepEqual(powerState(parsePower(full)), { onBattery: false, plugged: true });
    assert.deepEqual(powerState(parsePower(drainingOnMains)), { onBattery: true, plugged: true });
    assert.deepEqual(powerState(parsePower("")), { onBattery: null, plugged: false });
    assert.deepEqual(powerState(undefined), { onBattery: null, plugged: false });
});

const MAC = { platform: "darwin", supplies: () => { throw new Error("no power supply folder on macOS"); } };

test("readBattery: null whenever the reading is incomplete or the probe fails", () => {
    assert.deepEqual(readBattery(() => drainingOnMains, MAC), { onBattery: true, pct: 58, plugged: true });
    assert.deepEqual(readBattery(() => charging, MAC), { onBattery: false, pct: 91, plugged: true });
    assert.equal(readBattery(() => "Now drawing from 'AC Power'\n", MAC), null);
    assert.equal(readBattery(() => "desktop without a battery", MAC), null);
    assert.equal(readBattery(() => { throw new Error("tool missing"); }, MAC), null);
});

test("readBattery: on Linux the power supplies in /sys, and no pmset", () => {
    const noPmset = () => { throw new Error("pmset must not run on Linux"); };
    const laptop = [
        { name: "AC", type: "Mains", scope: "", online: "0", capacity: "", status: "" },
        { name: "BAT0", type: "Battery", scope: "", online: "", capacity: "12", status: "Discharging" },
    ];
    const linux = (supplies) => ({ platform: "linux", supplies: () => supplies });
    assert.deepEqual(readBattery(noPmset, linux(laptop)), { onBattery: true, pct: 12, plugged: false });
    assert.equal(readBattery(noPmset, linux([])), null, "a server without a battery has no battery gate");
    assert.equal(readBattery(noPmset, { platform: "linux", supplies: () => { throw new Error("unreadable"); } }), null);
    const verdict = healthVerdict({ ...roomy, battery: readBattery(noPmset, linux(laptop)) }, LIMITS);
    const text = "battery too low: 12% left, more than 30% needed, not plugged in";
    assert.deepEqual(verdict.blocks.map((b) => b.text), [text]);
});
