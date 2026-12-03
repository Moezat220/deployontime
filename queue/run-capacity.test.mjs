// Extra slots in run and status, and the capacity plan on computers of every size, with the default settings and
// with slots set by the user.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { until } from "./testkit.mjs";
import { CALM, fakeClock, journal, makeDeps, MINUTE, NODE, NOW, sandbox, settle, slots, untilFile, waiter } from "./run.testkit.mjs";

const { EXIT, runCommand, waitForSlot } = await import("./run.mjs");
const { cmdStatus, runDeps } = await import("./cli.mjs");
const { readHealth } = await import("./health.mjs");
const { enqueue, takeSlot } = await import("./slots.mjs");

test("run and status: a job in an extra slot is journalled with extraSlot, and status counts it apart", async () => {
    const box = sandbox({ slots: 1, maxSlots: 2 }), clock = fakeClock();
    takeSlot(process.pid, "docs-site: build", 1, { startedAt: Date.now() - MINUTE }, box.ctx.files);
    const roomy = { ...CALM, busyCpuPct: 25 };
    const d = makeDeps(box, { now: clock.now, sleep: clock.sleep, readHealth: () => roomy });
    const done = join(box.work, "done");
    const run = settle(runCommand(["run", "--label", "shop-api: lint", "--", NODE, "-e", untilFile(done)], box.ctx, d.deps));
    await until(() => slots(box).some((s) => s.extra && s.pgid));
    const printed = [], asked = [];
    cmdStatus(box.ctx, { readHealth: (options) => { asked.push(options); return { ...roomy, busyCpuPct: 70 }; }, print: (t) => printed.push(t) });
    assert.deepEqual(asked, [{ limits: box.ctx.settings.health, cpuSince: null }], "with every extra slot taken, no CPU reading is asked for");
    assert.equal(printed[0], "slots: 2 taken (1 of 1 base, 1 extra), 0 waiting; "
        + "up to 2 while the CPU has room (maxSlots set in settings)");
    assert.match(printed[2], /^running "shop-api: lint": pid \d+, extra slot, kind lint, /);
    assert.equal(printed.at(-1), 'gate: shut; no free slot: 2 taken (1 of 1 base, 1 extra), by '
        + `${slots(box).map((s) => `"${s.label}"`).join(" and ")}; no extra slot: all 2 slots taken, extra ones included`);
    writeFileSync(done, "");
    assert.equal(await run.result, 0);
    assert.equal(d.said.includes("extra slot: starts beyond the 1 base slot while the CPU has room"), true);
    const [line] = journal(box);
    assert.deepEqual([line.outcome, line.extraSlot], ["ran", true]);
});

test("run: a job in a base slot is journalled without extraSlot", async () => {
    const box = sandbox({ slots: 1, maxSlots: 2 }), d = makeDeps(box, { readHealth: () => ({ ...CALM, busyCpuPct: 5 }) });
    assert.equal(await runCommand(["run", "--label", "shop-api: lint", "--", NODE, "-e", "process.exit(0)"], box.ctx, d.deps), 0);
    assert.equal("extraSlot" in journal(box)[0], false);
});

test("run: a folder handed to it is where the command starts, not the current folder", async () => {
    const box = sandbox(), d = makeDeps(box), seen = join(box.home, "seen");
    const script = `require("node:fs").writeFileSync(${JSON.stringify(seen)}, process.cwd())`;
    assert.notEqual(realpathSync(box.work), process.cwd());
    assert.equal(await runCommand(["run", "--label", "shop-api: lint", "--", NODE, "-e", script], box.ctx, d.deps), 0);
    assert.equal(readFileSync(seen, "utf8"), realpathSync(box.work));
    assert.equal(journal(box)[0].cwd, box.work);
});

test("run: a folder handed to it that is gone when the job starts: could-not-start, exit 127, the folder named and the slot freed", async () => {
    const box = sandbox(), d = makeDeps(box), ran = join(box.home, "ran");
    rmSync(box.work, { recursive: true });
    const script = `require("node:fs").writeFileSync(${JSON.stringify(ran)}, "")`;
    assert.equal(await runCommand(["run", "--label", "shop-api: lint", "--", NODE, "-e", script], box.ctx, d.deps), EXIT.noStart);
    assert.equal(existsSync(ran), false);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit]), [["could-not-start", 127]]);
    assert.deepEqual(d.said.filter((line) => line.startsWith("start failed")), [`start failed: exit 127, the folder ${box.work} is gone`]);
    assert.deepEqual([slots(box), d.clock.pending, d.signals.eventNames()], [[], [], []]);
});

test("run: a job whose end fields cannot be worked out ends as exit 4, not checked, and never as a pass", async () => {
    const box = sandbox({ slots: 1, maxSlots: 2 }), d = makeDeps(box, { readHealth: () => ({ ...CALM, busyCpuPct: 5 }) });
    const ctx = { ...box.ctx, endFields: () => { throw new Error("no fields"); } };
    for (const code of [0, 1]) {
        const words = ["run", "--label", `shop-api: own job ${code}`, "--", NODE, "-e", `process.exit(${code})`];
        assert.equal(await runCommand(words, ctx, d.deps), 4, `a job that exited ${code}`);
    }
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit, line.reason]), [
        ["ran", 4, { class: "not-checked" }], ["ran", 4, { class: "not-checked" }],
    ]);
    const plain = ["run", "--label", "shop-api: lint", "--", NODE, "-e", "process.exit(0)"];
    assert.equal(await runCommand(plain, { ...box.ctx, endFields: () => ({ note: "kept" }) }, d.deps), 0, "end fields that are given change no code");
    assert.deepEqual([journal(box).at(-1).exit, journal(box).at(-1).note], [0, "kept"]);
});

test("status: with extra slots on and a job in line, an open gate says why an extra slot is free", () => {
    const box = sandbox({ slots: 1, maxSlots: 3 }), printed = [];
    takeSlot(process.pid, "docs-site: build", 1, { startedAt: Date.now() - MINUTE }, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    const asked = [];
    cmdStatus(box.ctx, { readHealth: (options) => { asked.push(options); return { ...CALM, busyCpuPct: 31 }; }, print: (t) => printed.push(t) });
    assert.deepEqual(asked, [{ limits: box.ctx.settings.health, cpuSince: null, liveCpu: true }]);
    assert.deepEqual([printed[0], printed.at(-1)], [
        "slots: 1 of 1 taken, 1 waiting; up to 3 while the CPU has room (maxSlots set in settings)",
        "gate: open; extra slot free while the CPU has room: CPU 31% busy now, below 60%",
    ]);
});

test("status: with extra slots on and nobody in line, it takes no live CPU reading and says an extra slot waits for a job", () => {
    const box = sandbox({ slots: 1, maxSlots: 3 }), printed = [], asked = [];
    takeSlot(process.pid, "docs-site: build", 1, { startedAt: Date.now() - MINUTE }, box.ctx.files);
    cmdStatus(box.ctx, { readHealth: (options) => { asked.push(options); return { ...CALM, busyCpuPct: 31 }; }, print: (t) => printed.push(t) });
    assert.deepEqual(asked, [{ limits: box.ctx.settings.health, cpuSince: null }]);
    assert.deepEqual([printed[0], printed.at(-1)], [
        "slots: 1 of 1 taken, 0 waiting; up to 3 while the CPU has room (maxSlots set in settings)",
        'gate: shut; no free slot: 1 of 1 taken, by "docs-site: build"; an extra slot is judged on the live CPU reading once a job waits',
    ]);
});

// The default settings, with nothing set by the user, on a computer of 8 cores, so extra slots are on whatever this
// computer is.
const DEFAULT_PLAN = { userSet: { slots: false, maxSlots: false }, cores: 8 };
/** The probes of a calm computer, on a CPU clock that moves only while a reading waits. waits: each wait in ms. */
function calmProbes() {
    const m = { waits: [], cpuMs: 0 };
    m.probes = {
        load: () => ({ load: 0.5, cores: 8 }), memory: () => 70, disk: () => 100, battery: () => null,
        cpuTimes: () => ({ at: m.cpuMs, cpus: [{ times: { user: m.cpuMs / 5, nice: 0, sys: 0, idle: (m.cpuMs * 4) / 5, irq: 0 } }] }),
        wait: (ms) => { m.waits.push(ms); m.cpuMs += ms; },
    };
    return m;
}

test("run: with the default settings, a job that finds a base slot free takes no live CPU reading and does not wait for one", async () => {
    const box = sandbox({}, DEFAULT_PLAN), m = calmProbes(), asked = [];
    const read = (options) => { asked.push(options); return readHealth({ ...options, probes: m.probes }); };
    const d = makeDeps(box, { readHealth: runDeps(box.ctx, read).readHealth });
    assert.equal(await runCommand(["run", "--label", "docs-site: build", "--", NODE, "-e", "process.exit(0)"], box.ctx, d.deps), 0);
    assert.deepEqual([asked.map((options) => options.liveCpu), m.waits], [[undefined], []]);
});

test("status: with the default settings and a base slot free, it takes no live CPU reading and does not wait for one", () => {
    const box = sandbox({}, DEFAULT_PLAN), m = calmProbes(), asked = [], printed = [];
    takeSlot(process.pid, "docs-site: build", 1, { startedAt: Date.now() - MINUTE }, box.ctx.files);
    const read = (options) => { asked.push(options); return readHealth({ ...options, probes: m.probes }); };
    cmdStatus(box.ctx, { readHealth: read, print: (t) => printed.push(t) });
    assert.deepEqual([asked.map((options) => options.liveCpu), m.waits, printed.at(-1)], [[undefined], [], "gate: open"]);
});

// ---- the capacity plan ----

test("small computer: with 2 to 5 cores and nothing set, no extra slot, no live CPU reading, and today's lines", async () => {
    for (const cores of [2, 3, 4, 5]) {
        const box = sandbox({ pollMs: 3000 }, { userSet: { slots: false, maxSlots: false }, cores }), clock = fakeClock(), said = [], asked = [];
        assert.deepEqual([box.ctx.capacity.base, box.ctx.capacity.max, box.ctx.capacity.source], [2, 2, "cores"]);
        for (const label of ["docs-site: build", "mobile-app: bundle"]) takeSlot(process.pid, label, 2, { startedAt: NOW - 5 * MINUTE }, box.ctx.files);
        enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
        const readHealth = (options) => { asked.push(options); return { ...CALM, busyCpuPct: 3 }; };
        const naps = [];
        const sleep = async (ms) => { naps.push(ms); await clock.sleep(ms); };
        const got = await waitForSlot(waiter(box, { maxWait: 0.1 }), { now: clock.now, sleep, readHealth, say: (t) => said.push(t) });
        assert.equal(got.gaveUp, true, `${cores} cores`);
        assert.deepEqual([...new Set(asked.map((o) => JSON.stringify(o)))], ["{}"], "never asks for the live CPU reading");
        assert.deepEqual([...new Set(naps)], [3000], "polls at pollMs, with no settle-time nap");
        const full = 'no free slot: 2 of 2 taken, by "docs-site: build" and "mobile-app: bundle"';
        assert.deepEqual(said, [`in line: position 1, 0 min waited, wait limit 0.1 min; ${full}`,
            `gave up: exit 75, position 1, 0 min waited; ${full}; hint: --max-wait 0 waits without limit`]);
        assert.equal(slots(box).some((slot) => "extra" in slot), false);
        const printed = [];
        cmdStatus(box.ctx, { readHealth: () => ({ ...CALM, busyCpuPct: 3 }), print: (t) => printed.push(t) });
        assert.deepEqual([printed[0], printed.at(-1)], [
            `slots: 2 of 2 taken, 1 waiting; 2, this computer has ${cores} core${cores === 1 ? "" : "s"}`, `gate: shut; ${full}`,
        ]);
    }
});

test("small CPU budget: under 2 CPUs and nothing set, one slot, and status says why and how to set it", async () => {
    for (const [cores, cpuLimit, cpus] of [[1, null, "1 CPU"], [8, 1.5, "1.5 CPUs"], [64, 0.5, "0.5 CPUs"]]) {
        const box = sandbox({}, { userSet: { slots: false, maxSlots: false }, cores, cpuLimit }), clock = fakeClock(), said = [];
        assert.deepEqual([box.ctx.capacity.base, box.ctx.capacity.max], [1, 1], `${cores} cores, limit ${cpuLimit}`);
        takeSlot(process.pid, "docs-site: build", 1, { startedAt: NOW - 5 * MINUTE }, box.ctx.files);
        enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
        const got = await waitForSlot(waiter(box, { maxWait: 0.0001 }), { ...clock, readHealth: () => CALM, say: (t) => said.push(t) });
        assert.equal(got.gaveUp, true);
        assert.match(said.at(-1), /no free slot: 1 of 1 taken, by "docs-site: build"/);
        const printed = [];
        cmdStatus(box.ctx, { readHealth: () => CALM, print: (t) => printed.push(t) });
        assert.equal(printed[0], `slots: 1 of 1 taken, 1 waiting; 1, the CPU budget is ${cpus}, under 2; set slots in config.json for more`);
    }
    const set = sandbox({ slots: 2 }, { userSet: { slots: true, maxSlots: false }, cores: 8, cpuLimit: 1.5 });
    const printed = [];
    cmdStatus(set.ctx, { readHealth: () => CALM, print: (t) => printed.push(t) });
    assert.equal(printed[0], "slots: 0 of 2 taken, 0 waiting; 2, set in settings", "an explicit slots is never lowered");
});

test("run: with the default lowered to 1 and maxSlots set, an extra slot names the 1 base slot", async () => {
    const box = sandbox({ maxSlots: 2 }, { userSet: { slots: false, maxSlots: true }, cores: 8, cpuLimit: 1.5 }), clock = fakeClock();
    assert.deepEqual([box.ctx.settings.slots, box.ctx.capacity.base, box.ctx.capacity.max], [2, 1, 2]);
    takeSlot(process.pid, "docs-site: build", 1, { startedAt: Date.now() - MINUTE }, box.ctx.files);
    const d = makeDeps(box, { now: clock.now, sleep: clock.sleep, readHealth: () => ({ ...CALM, busyCpuPct: 25 }) });
    assert.equal(await runCommand(["run", "--label", "shop-api: lint", "--", NODE, "-e", "0"], box.ctx, d.deps), 0);
    assert.equal(d.said.includes("extra slot: starts beyond the 1 base slot while the CPU has room"), true, d.said.join("\n"));
});

test("capacity: slots set by the user without maxSlots is exactly that many on a many-core computer", async () => {
    const box = sandbox({ slots: 2 }, { userSet: { slots: true, maxSlots: false }, cores: 32 }), clock = fakeClock(), said = [];
    for (const label of ["docs-site: build", "mobile-app: bundle"]) takeSlot(process.pid, label, 2, { startedAt: NOW - 5 * MINUTE }, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    const got = await waitForSlot(waiter(box, { maxWait: 0.0001 }), { ...clock, readHealth: () => ({ ...CALM, busyCpuPct: 3 }), say: (t) => said.push(t) });
    assert.equal(got.gaveUp, true);
    assert.equal(said.at(-1), 'gave up: exit 75, position 1, 0 min waited; no free slot: 2 of 2 taken, by "docs-site: build" and '
        + '"mobile-app: bundle"; hint: --max-wait 0 waits without limit');
});

test("capacity: with the default settle time, an extra slot may start 5 s after the last start, a base refill included", async () => {
    // A light job that started in a base slot 6 s ago: with a settle time of 10 s every start, base refills included,
    // held the next extra slot back so long that light work never got more than one extra slot at a time.
    const box = sandbox({}, { userSet: { slots: false, maxSlots: false }, cores: 12 }), clock = fakeClock();
    takeSlot(process.pid, "docs-site: lint", 2, { startedAt: NOW - MINUTE }, box.ctx.files);
    takeSlot(process.pid, "mobile-app: lint", 2, { startedAt: NOW - 6000 }, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    const got = await waitForSlot(waiter(box, { maxWait: 0.0001 }), { ...clock, readHealth: () => ({ ...CALM, busyCpuPct: 20 }), say: () => {} });
    assert.equal(got.extra, true);
});

test("capacity: with nothing set on a many-core computer, the next job takes an extra slot up to half the cores", async () => {
    const box = sandbox({}, { userSet: { slots: false, maxSlots: false }, cores: 12 }), clock = fakeClock();
    assert.deepEqual([box.ctx.capacity.max, box.ctx.capacity.reason], [6, "up to 6 while the CPU has room (half of 12 cores)"]);
    const labels = ["docs-site: build", "mobile-app: bundle", "shop-api: e2e", "shop-api: unit tests", "docs-site: lint", "mobile-app: lint"];
    for (const [n, label] of labels.entries()) takeSlot(process.pid, label, n + 1, { startedAt: NOW - 5 * MINUTE }, box.ctx.files);
    assert.equal(slots(box).length, 6);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    const said = [];
    const full = await waitForSlot(waiter(box, { maxWait: 0.0001 }), { ...clock, readHealth: () => ({ ...CALM, busyCpuPct: 3 }), say: (t) => said.push(t) });
    assert.equal(full.gaveUp, true);
    assert.match(said.at(-1), /no extra slot: all 6 slots taken, extra ones included; hint:/);
    rmSync(join(box.home, "slots", "slot-4.json"));
    const got = await waitForSlot(waiter(box), { ...clock, readHealth: () => ({ ...CALM, busyCpuPct: 3 }), say: () => {} });
    assert.deepEqual([got.extra, got.slot.endsWith("slot-4.json")], [true, true]);
});
