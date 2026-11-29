import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { settingEnv, tempDir } from "./testkit.mjs";
import { planFields } from "./capacity.mjs";
import { CGROUP_CPU_FILES } from "./linux.mjs";
import { capacityOf, DEFAULTS, defaultHome, homeDir, hostCpus, isMainModule, loadSettings, paths, timeZone } from "./settings.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const collect = () => { const seen = []; return { seen, warn: (text) => seen.push(text) }; };
// The computer the settings are loaded on is handed in, so no test depends on the cores or the control group of the
// one that runs it: 8 cores and no CPU limit unless a test names another.
const ROOMY = () => ({ cores: 8, cpuLimit: null });
const load = (config, env = {}, cpus = ROOMY) => {
    const c = collect();
    return { settings: loadSettings(env, { configText: JSON.stringify(config), warn: c.warn, cpus }), warnings: c.seen };
};

test("homeDir: uses DOTIME_HOME, else the default folder", () => {
    const dir = tempDir("settings");
    assert.equal(homeDir({ DOTIME_HOME: dir }), dir);
    assert.equal(homeDir({}), defaultHome());
    assert.ok(defaultHome().endsWith(".dotime"));
});

test("isMainModule: compares real paths, so a symlink to the script still matches", () => {
    const script = join(HERE, "cli.mjs"), link = join(tempDir("settings"), "linked-cli.mjs");
    symlinkSync(script, link);
    const url = pathToFileURL(script).href;
    assert.equal(isMainModule(url, script), true);
    assert.equal(isMainModule(url, link), true);
    assert.equal(isMainModule(url, join(HERE, "reaper.mjs")), false);
    assert.equal(isMainModule(url, undefined), false);
});

test("paths: every file lies inside the state folder", () => {
    const dir = tempDir("settings"), all = paths({ DOTIME_HOME: dir });
    assert.equal(all.home, dir);
    assert.equal(all.journal, join(dir, "journal.jsonl"));
    assert.equal(all.notices, join(dir, "notices"));
    assert.equal(Object.values(all).every((p) => p === dir || p.startsWith(dir + sep)), true);
});

test("timeZone: DOTIME_TZ when it is a known zone, else UTC", () => {
    assert.equal(timeZone({ DOTIME_TZ: "Africa/Nairobi" }), "Africa/Nairobi");
    assert.equal(timeZone({ DOTIME_TZ: "Atlantis/Central" }), "UTC");
    assert.equal(timeZone({}), "UTC");
});

test("loadSettings: gives the defaults when there is no config file", () => {
    const c = collect();
    assert.deepEqual(loadSettings({ DOTIME_HOME: tempDir("settings") }, { warn: c.warn }), DEFAULTS);
    assert.deepEqual(c.seen, []);
});

test("loadSettings: a config.json that exists but cannot be read is reported, and the defaults are used", () => {
    const home = tempDir("settings"), c = collect();
    mkdirSync(join(home, "config.json"));
    assert.deepEqual(loadSettings({ DOTIME_HOME: home }, { warn: c.warn }), DEFAULTS);
    assert.deepEqual(c.seen, ["config.json ignored: it could not be read (EISDIR), defaults kept"]);
});

test("loadSettings: config.json replaces single values and leaves the rest", () => {
    const dir = tempDir("settings");
    writeFileSync(join(dir, "config.json"), JSON.stringify({ slots: 4, maxWaitMin: 0, idle: { slotIdleMin: 25 }, outputDirs: ["target"] }));
    const s = loadSettings({ DOTIME_HOME: dir }, { warn: assert.fail });
    assert.equal(s.slots, 4);
    assert.equal(s.maxWaitMin, 0);
    assert.equal(s.idle.slotIdleMin, 25);
    assert.equal(s.idle.serverIdleMin, DEFAULTS.idle.serverIdleMin);
    assert.deepEqual(s.outputDirs, ["target"]);
    assert.deepEqual(s.health, DEFAULTS.health);
});

test("loadSettings: environment variables cannot change a setting", () => {
    // No variable name is special: one is made up for every setting, so a setting added later is covered too.
    const env = settingEnv(DEFAULTS, 987654);
    assert.equal(env.DOTIME_HEALTH_MINFREEDISKGB, "987654");
    assert.equal(Object.keys(env).length > 25, true);
    assert.deepEqual(loadSettings({ ...env, DOTIME_HOME: tempDir("settings") }, { warn: assert.fail }), DEFAULTS);
});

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

test("loadSettings: a config file that is not a JSON object is ignored as a whole", () => {
    for (const text of ["{ slots: 4", "[1, 2]", "7"]) {
        const c = collect();
        assert.deepEqual(loadSettings({}, { configText: text, warn: c.warn }), DEFAULTS);
        assert.equal(c.seen.length, 1);
    }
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

test("loadSettings: the built-in warning is printed once per process for the same value", () => {
    const written = [], original = process.stderr.write;
    process.stderr.write = (text) => { written.push(String(text)); return true; };
    try {
        for (let i = 0; i < 3; i++) loadSettings({}, { configText: '{"limits":{"defaultMin":-7}}' });
    } finally { process.stderr.write = original; }
    assert.deepEqual(written, [`dotime-queue: setting ignored: limits.defaultMin is -7, needs a number above 0, default ${DEFAULTS.limits.defaultMin} kept\n`]);
});

test("DEFAULTS: output folders and dev-server pattern cover the common tools", () => {
    for (const dir of ["dist", "build", "coverage", ".cache", ".next", ".turbo", ".wrangler", ".vercel"]) {
        assert.equal(DEFAULTS.outputDirs.includes(dir), true, dir);
    }
    const server = new RegExp(DEFAULTS.reaper.serverPattern);
    for (const command of ["node bin/vite", "next dev", "wrangler dev --port 8800", "webpack serve", "nodemon api.js"]) {
        assert.equal(server.test(command), true, command);
    }
});

test("README settings table: every number setting has a row, and each row's marking is what the code enforces", async () => {
    const { readFileSync } = await import("node:fs");
    // A setting starts with a small letter; the environment variables in other tables do not.
    const row = /^\| `([a-z][\w.]*)` \| ([\d.]+|not set) \| (.*) \|$/;
    const rows = readFileSync(join(HERE, "README.md"), "utf8").split("\n").map((l) => row.exec(l)).filter(Boolean);
    // A number setting whose default is null is not set until the file sets it.
    const numberKeys = Object.entries(DEFAULTS).flatMap(([k, v]) => (typeof v === "number" || v === null
        ? [k]
        : v && typeof v === "object" && !Array.isArray(v)
            ? Object.entries(v).filter(([, x]) => typeof x === "number").map(([n]) => `${k}.${n}`)
            : []));
    assert.deepEqual(rows.map(([, key]) => key).sort(), numberKeys.sort());
    const refused = (key, value) => {
        const config = {}, path = key.split(".");
        path.reduce((node, part, i) => (node[part] = i === path.length - 1 ? value : {}), config);
        return load(config).warnings.length > 0;
    };
    for (const [, key, , meaning] of rows) {
        // [value, refused?] pairs that tell the three markings apart
        // "at least the base slots" is judged against the base on 8 cores, 2; the base of 1 under a CPU budget below
        // 2 CPUs is pinned by its own test
        const probes = /A whole number, at least the base slots: `slots`, or 1 where/.test(meaning) ? [[0, true], [1, true], [2, false], [2.5, true], [3, false]]
            : /A whole number, at least 1\./.test(meaning) ? [[0, true], [0.5, true], [1, false], [1.5, true], [2, false]]
            : /At least 1[.;]/.test(meaning) ? [[0, true], [0.5, true], [1.5, false]]
            : /Above 0\./.test(meaning) ? [[0, true], [0.5, false], [-1, true]]
            : /Above 0, at most 100\./.test(meaning) ? [[0, true], [0.5, false], [100, false], [100.5, true]]
            : /From 1 to 100\./.test(meaning) ? [[0.5, true], [1, false], [100, false], [100.5, true]]
            : [[0, false], [-1, true]];
        for (const [value, no] of probes) assert.equal(refused(key, value), no, `${key} = ${value}: README marking "${meaning}"`);
    }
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
