// Slot counts: slots, maxSlots and the extra-slot rules, and capacityOf with the CPU budget of the computer or
// of its control group.
import { test } from "node:test";
import assert from "node:assert/strict";
import { tempDir } from "./testkit.mjs";
import { planFields } from "./capacity.mjs";
import { CGROUP_CPU_FILES } from "./linux.mjs";
import { capacityOf, DEFAULTS, hostCpus, loadSettings } from "./settings.mjs";
import { collect, load, ROOMY } from "./settings.testkit.mjs";

test("DEFAULTS: maxSlots is not set, and the extra-slot rules", () => {
    assert.equal(DEFAULTS.maxSlots, null);
    assert.deepEqual([DEFAULTS.extraSlotCpuPct, DEFAULTS.extraSlotSettleSec], [60, 5]);
});

test("loadSettings: userSet names slots and maxSlots only when the file sets them to a value that fits", () => {
    const userSet = (config) => ({ ...load(config).settings.userSet });
    const fits = { maxSlotsIgnored: false };
    assert.deepEqual(userSet({}), { slots: false, maxSlots: false, ...fits });
    assert.deepEqual(userSet({ slots: 2 }), { slots: true, maxSlots: false, ...fits }, "the default value, but set in the file");
    assert.deepEqual(userSet({ slots: 3, maxSlots: 6 }), { slots: true, maxSlots: true, ...fits });
    assert.deepEqual(userSet({ maxSlots: 6 }), { slots: false, maxSlots: true, ...fits });
    assert.deepEqual(userSet({ slots: 0 }), { slots: false, maxSlots: false, ...fits }, "a slot count that does not fit is not set");
    assert.deepEqual(userSet({ slots: 0, maxSlots: 2.5 }), { slots: false, maxSlots: true, maxSlotsIgnored: true },
        "a maxSlots that does not fit is set to slots, and named as ignored");
    assert.deepEqual(load({ slots: 3 }).settings, { ...DEFAULTS, slots: 3 }, "userSet is not enumerable");
    assert.deepEqual(Object.keys(loadSettings({ DOTIME_HOME: tempDir("settings") }, { warn: () => {} })).includes("userSet"), false);
});

test("loadSettings: maxSlots needs a whole number of at least slots, else the most is the base slots, with no extra slots", () => {
    assert.deepEqual(load({ slots: 3, maxSlots: 3 }), { settings: { ...DEFAULTS, slots: 3, maxSlots: 3 }, warnings: [] });
    assert.equal(load({ slots: 2, maxSlots: 7 }).settings.maxSlots, 7);
    assert.deepEqual(load({ slots: 12 }), { settings: { ...DEFAULTS, slots: 12 }, warnings: [] });
    const below = load({ slots: 4, maxSlots: 3 });
    assert.deepEqual([below.settings.maxSlots, below.settings.userSet.maxSlots], [4, true]);
    assert.deepEqual(below.warnings, [
        "setting ignored: maxSlots is 3, needs a whole number of at least slots (4), so the most is the base slots: no extra slots until it is fixed",
    ]);
    // Without slots in the file, a maxSlots below the default slots is below slots too.
    assert.deepEqual(load({ maxSlots: 1 }).warnings, [
        "setting ignored: maxSlots is 1, needs a whole number of at least slots (2), so the most is the base slots: no extra slots until it is fixed",
    ]);
    for (const bad of [1, 0, 2.5, -1, "3", "4", null]) {
        const { settings, warnings } = load({ maxSlots: bad });
        assert.deepEqual([settings.maxSlots, settings.userSet.maxSlots], [2, true], String(bad));
        assert.equal(warnings.length, 1, String(bad));
        assert.match(warnings[0], new RegExp(`^setting ignored: maxSlots is ${JSON.stringify(bad)}, needs a whole number `
            + "(of 1 or more|of at least slots \\(2\\)), so the most is the base slots: no extra slots until it is fixed$"), String(bad));
    }
});

test("capacityOf: a maxSlots in the file that does not fit gives no extra slots, never the automatic number", () => {
    for (const bad of [1, 0, "3", 2.5, null]) {
        const plan = capacityOf(load({ maxSlots: bad }).settings, 10);
        assert.deepEqual([planFields(plan), plan.reason], [{ base: 2, max: 2, source: "maxSlots" }, "2, set in settings"], String(bad));
    }
    assert.deepEqual(planFields(capacityOf(load({ slots: 3, maxSlots: 2 }).settings, 16)), { base: 3, max: 3, source: "maxSlots" }, "below slots");
});

test("capacityOf: the plan of the loaded settings for a core count", () => {
    assert.deepEqual(planFields(capacityOf(load({}).settings, 10)), { base: 2, max: 5, source: "cores" });
    assert.deepEqual(planFields(capacityOf(load({ slots: 2 }).settings, 10)), { base: 2, max: 2, source: "slots" });
    assert.deepEqual(planFields(capacityOf(load({ maxSlots: 7 }).settings, 10)), { base: 2, max: 7, source: "maxSlots" });
    assert.deepEqual(planFields(capacityOf({ ...DEFAULTS, slots: 3 }, 4)), { base: 3, max: 3, source: "cores" },
        "settings built by hand set neither");
});

test("capacityOf: a CPU budget under 2 makes the default 1 slot; a slots or maxSlots in the file still wins", () => {
    const plan = (config, cores, cpuLimit) => planFields(capacityOf(load(config).settings, cores, cpuLimit));
    assert.deepEqual(plan({}, 8, 1.5), { base: 1, max: 1, source: "cores" });
    assert.deepEqual(plan({}, 64, 1.5), { base: 1, max: 1, source: "cores" }, "many cores, a small limit");
    assert.deepEqual(plan({}, 1, null), { base: 1, max: 1, source: "cores" }, "one CPU reported by Node");
    assert.deepEqual(plan({}, 8, 2), { base: 2, max: 4, source: "cores" }, "exactly 2");
    assert.deepEqual(plan({}, 8, null), { base: 2, max: 4, source: "cores" }, "no limit");
    assert.deepEqual(plan({ slots: 2 }, 8, 1.5), { base: 2, max: 2, source: "slots" }, "an explicit slots: 2 stays 2");
    assert.deepEqual(plan({ slots: 1 }, 8, 1.5), { base: 1, max: 1, source: "slots" });
    assert.deepEqual(plan({ maxSlots: 3 }, 8, 1.5), { base: 1, max: 3, source: "maxSlots" });
    // Settings loaded on a computer with room: a maxSlots below its base of 2, or one that does not fit, was ignored
    // there, and stays so in a plan for a small computer: the most is then the 1 slot, no extra one.
    for (const bad of [1, 0, "3"]) assert.deepEqual(plan({ maxSlots: bad }, 8, 1.5), { base: 1, max: 1, source: "maxSlots" }, String(bad));
    const settings = load({ maxSlots: 1 }).settings;
    assert.deepEqual(settings.userSet, { slots: false, maxSlots: true, maxSlotsIgnored: true });
    assert.deepEqual(load({ maxSlots: 4 }).settings.userSet, { slots: false, maxSlots: true, maxSlotsIgnored: false });
});

test("loadSettings: with a CPU budget under 2 the base is 1, so maxSlots 1 fits and maxSlots 3 gives extra slots", () => {
    for (const [cores, cpuLimit, budget] of [[8, 1.5, "1.5 CPUs"], [1, null, "1 CPU"], [64, 0.5, "0.5 CPUs"]]) {
        const small = () => ({ cores, cpuLimit });
        const planOf = (settings) => { const plan = capacityOf(settings, cores, cpuLimit); return [planFields(plan), plan.reason]; };
        const one = load({ maxSlots: 1 }, {}, small);
        assert.deepEqual(one.warnings, [], `maxSlots 1 is the base on ${budget}`);
        assert.deepEqual([one.settings.maxSlots, { ...one.settings.userSet }], [1, { slots: false, maxSlots: true, maxSlotsIgnored: false }]);
        assert.deepEqual(planOf(one.settings), [{ base: 1, max: 1, source: "maxSlots" }, "1, set in settings"]);
        // A maxSlots the user set is the one thing that gives such a computer more than its 1 slot, as extra slots.
        const three = load({ maxSlots: 3 }, {}, small);
        assert.deepEqual([three.warnings, three.settings.userSet.maxSlotsIgnored], [[], false]);
        assert.deepEqual(planOf(three.settings),
            [{ base: 1, max: 3, source: "maxSlots" }, "up to 3 while the CPU has room (maxSlots set in settings)"]);
        // One that does not fit still gives no extra slots: the 1 slot, and the line says why it is 1.
        for (const bad of [0, "3", 2.5]) {
            const ignored = load({ maxSlots: bad }, {}, small);
            assert.equal(ignored.warnings.length, 1, String(bad));
            // The most is then the base, 1 here: the warning names the base slots, not slots, which is 2.
            assert.match(ignored.warnings[0], new RegExp(`^setting ignored: maxSlots is ${JSON.stringify(bad)}, needs a whole number of 1 `
                + "or more, so the most is the base slots: no extra slots until it is fixed$"), String(bad));
            assert.deepEqual(planOf(ignored.settings), [{ base: 1, max: 1, source: "maxSlots" },
                `1, the CPU budget is ${budget}, under 2; set slots in config.json for more`], String(bad));
        }
    }
});

test("loadSettings: the base maxSlots is judged against is slots when the file sets slots, on any computer", () => {
    const asked = [];
    const small = () => { asked.push("cpus"); return { cores: 8, cpuLimit: 1.5 }; };
    // A slots the user set is never lowered, so maxSlots 1 is below it also with a CPU budget under 2.
    assert.deepEqual(load({ slots: 2, maxSlots: 1 }, {}, small).warnings, [
        "setting ignored: maxSlots is 1, needs a whole number of at least slots (2), so the most is the base slots: no extra slots until it is fixed",
    ]);
    assert.deepEqual(load({ slots: 1, maxSlots: 1 }, {}, small).warnings, []);
    assert.deepEqual(load({ maxSlots: 2 }, {}, small).warnings, []);
    assert.deepEqual(load({}, {}, small).warnings, []);
    assert.deepEqual(asked, [], "the computer is read only for a maxSlots below the default slots");
    // On a computer with 2 CPUs or more the base is the default 2, and the message names it.
    for (const cpus of [ROOMY, () => ({ cores: 2, cpuLimit: null }), () => ({ cores: 8, cpuLimit: 2 }), () => ({ cores: NaN, cpuLimit: null })]) {
        const { settings, warnings } = load({ maxSlots: 1 }, {}, cpus);
        assert.deepEqual(warnings, [
            "setting ignored: maxSlots is 1, needs a whole number of at least slots (2), so the most is the base slots: no extra slots until it is fixed",
        ]);
        assert.deepEqual([settings.maxSlots, settings.userSet.maxSlotsIgnored], [2, true]);
    }
});

test("loadSettings and capacityOf: left alone, they read the CPU limit of the control group with the file reader they are given", () => {
    const V2 = CGROUP_CPU_FILES.v2;
    const source = (text) => {
        const asked = [];
        return { asked, cgroup: { platform: "linux", read: (file) => { asked.push(file); return file === V2 ? text : ""; } } };
    };
    // Half a CPU is under 2 and under any core count, so the answer is the same on every computer that runs this.
    const half = source("50000 100000\n");
    const plan = capacityOf(load({}).settings, undefined, undefined, undefined, half.cgroup);
    assert.deepEqual([planFields(plan), plan.reason, half.asked], [{ base: 1, max: 1, source: "cores" },
        "1, the CPU budget is 0.5 CPUs, under 2; set slots in config.json for more", [V2]]);
    const forLoad = source("50000 100000\n"), c = collect();
    const settings = loadSettings({}, { configText: JSON.stringify({ maxSlots: 1 }), warn: c.warn, cgroup: forLoad.cgroup });
    assert.deepEqual([c.seen, settings.maxSlots, settings.userSet.maxSlotsIgnored, forLoad.asked], [[], 1, false, [V2]]);
    const cores = hostCpus(source("150000 100000\n").cgroup);
    assert.deepEqual([cores.cpuLimit, Number.isInteger(cores.cores) && cores.cores >= 1], [1.5, true]);
    assert.equal(hostCpus({ platform: "darwin", read: assert.fail }).cpuLimit, null, "no control group outside Linux");
});

test("capacityOf: a core count handed in reads no CPU limit; without one the CPU limit is read with the cores", () => {
    const asked = [];
    const readLimit = () => { asked.push("limit"); return 1.5; };
    assert.deepEqual(planFields(capacityOf(load({}).settings, 8, undefined, readLimit)), { base: 2, max: 4, source: "cores" });
    assert.deepEqual(asked, [], "a core count handed in is the whole computer");
    assert.equal(capacityOf(load({}).settings, undefined, undefined, readLimit).base, 1);
    assert.deepEqual(asked, ["limit"]);
});

test("loadSettings: extraSlotCpuPct needs a number from 1 to 100, extraSlotSettleSec one of 0 or more", () => {
    assert.deepEqual(load({ extraSlotCpuPct: 1, extraSlotSettleSec: 0 }).warnings, []);
    assert.deepEqual([load({ extraSlotCpuPct: 100 }).settings.extraSlotCpuPct, load({ extraSlotSettleSec: 2.5 }).settings.extraSlotSettleSec], [100, 2.5]);
    for (const bad of [0, 0.5, 100.5, -3, "50"]) {
        const { settings, warnings } = load({ extraSlotCpuPct: bad });
        assert.equal(settings.extraSlotCpuPct, 60, String(bad));
        assert.deepEqual(warnings, [`setting ignored: extraSlotCpuPct is ${JSON.stringify(bad)}, needs a number from 1 to 100, default 60 kept`]);
    }
    for (const bad of [-1, "10", Infinity]) {
        const { settings, warnings } = load({ extraSlotSettleSec: bad });
        assert.equal(settings.extraSlotSettleSec, 5, String(bad));
        assert.equal(warnings.length, 1, String(bad));
    }
});
