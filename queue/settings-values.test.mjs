// Which values a setting takes: a wrong one is named in a warning and falls back to its default.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULTS } from "./settings.mjs";
import { load } from "./settings.testkit.mjs";

test("loadSettings: a zero or negative limit falls back to its default with a warning", () => {
    const bad = {
        slots: 0,
        pollMs: -50,
        idle: { serverIdleMin: 0, slotIdleMin: -3 },
        limits: { defaultMin: 0, debugMin: -1, floorMin: 0, priorityGrace: 0.5, minSamples: 0 },
    };
    const { settings, warnings } = load(bad);
    assert.deepEqual(settings, DEFAULTS);
    assert.equal(warnings.length, 9);
    assert.equal(warnings.includes(`setting ignored: idle.serverIdleMin is 0, needs a number above 0, default ${DEFAULTS.idle.serverIdleMin} kept`), true);
    assert.equal(warnings.includes(`setting ignored: slots is 0, needs a number of 1 or more, default ${DEFAULTS.slots} kept`), true);
});

test("loadSettings: a time in milliseconds longer than one timer can hold falls back to its default", () => {
    const { settings, warnings } = load({ pollMs: 2 ** 31, limits: { killGraceMs: 1e12, orphanCheckMs: 2 ** 31 - 1 } });
    assert.deepEqual(
        [settings.pollMs, settings.limits.killGraceMs, settings.limits.orphanCheckMs],
        [DEFAULTS.pollMs, DEFAULTS.limits.killGraceMs, 2 ** 31 - 1],
    );
    assert.equal(warnings.length, 2);
    assert.equal(warnings.includes(`setting ignored: pollMs is ${2 ** 31}, `
        + `needs a number above 0 and at most ${2 ** 31 - 1}, default ${DEFAULTS.pollMs} kept`), true);
});

test("loadSettings: health.busyCpuPct is a percentage above 0 and at most 100", () => {
    assert.equal(DEFAULTS.health.busyCpuPct, 90);
    for (const value of [1, 75.5, 100]) {
        const { settings, warnings } = load({ health: { busyCpuPct: value } });
        assert.deepEqual([settings.health.busyCpuPct, warnings], [value, []]);
    }
    for (const value of [0, -5, 100.5, 250, "90", null]) {
        const { settings, warnings } = load({ health: { busyCpuPct: value } });
        assert.equal(settings.health.busyCpuPct, 90);
        assert.deepEqual(warnings, [`setting ignored: health.busyCpuPct is ${JSON.stringify(value)}, `
            + "needs a number above 0 and at most 100, default 90 kept"]);
    }
});

test("loadSettings: zero stays allowed where it switches a check off", () => {
    const { settings, warnings } = load({ maxWaitMin: 0, health: { minFreeDiskGB: 0, minBatteryPct: 0 }, limits: { killGraceMs: 0 } });
    assert.deepEqual(warnings, []);
    assert.equal(settings.health.minFreeDiskGB, 0);
    assert.equal(settings.limits.killGraceMs, 0);
});

test("loadSettings: wrong types, unknown names and bad patterns are named and ignored", () => {
    const { settings, warnings } = load({
        slots: "three",
        health: 5,
        limit: { defaultMin: 5 },
        reaper: { serverPattern: "(unclosed", keepPattern: "" },
        outputDirs: ["a/b"],
    });
    assert.deepEqual(settings, DEFAULTS);
    assert.deepEqual(
        warnings.map((w) => w.split(":")[1].trim().split(" ")[0]).sort(),
        ["health", "limit", "outputDirs", "reaper.keepPattern", "reaper.serverPattern", "slots"],
    );
});

test("loadSettings: nestedPerJob is a whole number of 1 or more, 2 by default", () => {
    assert.equal(DEFAULTS.nestedPerJob, 2);
    for (const value of [1, 3, 40]) {
        const { settings, warnings } = load({ nestedPerJob: value });
        assert.deepEqual([settings.nestedPerJob, warnings], [value, []]);
    }
    for (const value of [0, -1, 1.5, 0.5, "2", null, true]) {
        const { settings, warnings } = load({ nestedPerJob: value });
        assert.equal(settings.nestedPerJob, 2, JSON.stringify(value));
        assert.deepEqual(warnings, [`setting ignored: nestedPerJob is ${JSON.stringify(value)}, `
            + "needs a whole number of 1 or more, default 2 kept"]);
    }
});

test("loadSettings: flakyWindowDays is a whole number of 1 or more, 14 by default", () => {
    assert.equal(DEFAULTS.flakyWindowDays, 14);
    for (const value of [1, 7, 90]) {
        const { settings, warnings } = load({ flakyWindowDays: value });
        assert.deepEqual([settings.flakyWindowDays, warnings], [value, []]);
    }
    for (const value of [0, -1, 1.5, "14", null]) {
        const { settings, warnings } = load({ flakyWindowDays: value });
        assert.equal(settings.flakyWindowDays, 14, JSON.stringify(value));
        assert.deepEqual(warnings, [`setting ignored: flakyWindowDays is ${JSON.stringify(value)}, `
            + "needs a whole number of 1 or more, default 14 kept"]);
    }
});

test("loadSettings: notifyDoneMin is a number of 0 or more, 5 by default", () => {
    assert.equal(DEFAULTS.notifyDoneMin, 5);
    for (const value of [0, 2.5, 30]) {
        const { settings, warnings } = load({ notifyDoneMin: value });
        assert.deepEqual([settings.notifyDoneMin, warnings], [value, []]);
    }
    for (const value of [-1, "5", null, true]) {
        const { settings, warnings } = load({ notifyDoneMin: value });
        assert.equal(settings.notifyDoneMin, 5, JSON.stringify(value));
        assert.deepEqual(warnings, [`setting ignored: notifyDoneMin is ${JSON.stringify(value)}, needs a number of 0 or more, default 5 kept`]);
    }
});

test("loadSettings: a fractional slot count is rounded down", () => {
    assert.equal(load({ slots: 3.8 }).settings.slots, 3);
});

test("loadSettings: isolateLinks is a list of relative paths inside the repository, empty by default", () => {
    assert.deepEqual(DEFAULTS.isolateLinks, []);
    const fine = load({ isolateLinks: ["node_modules", "packages/ui/node_modules", ".env"] });
    assert.deepEqual([fine.settings.isolateLinks, fine.warnings], [["node_modules", "packages/ui/node_modules", ".env"], []]);
    for (const bad of [["/etc"], ["../secrets"], ["a//b"], ["./x"], [".git/hooks"], [""], [7], "node_modules"]) {
        const { settings, warnings } = load({ isolateLinks: bad });
        assert.deepEqual(settings.isolateLinks, [], JSON.stringify(bad));
        assert.deepEqual(warnings, [
            `setting ignored: isolateLinks is ${JSON.stringify(bad)}, needs a list of relative paths inside the repository, default [] kept`,
        ]);
    }
});
