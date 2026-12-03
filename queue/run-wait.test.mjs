// waitForSlot: a free slot at once, the wait booked to what held it, the health reading per poll, a signal, and
// extra slots once the base slots are taken.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { CALM, fakeClock, MINUTE, NOW, sandbox, slots, waiter } from "./run.testkit.mjs";

const { lowRoomHint, waitForSlot } = await import("./run.mjs");
const { readHealth } = await import("./health.mjs");
const { enqueue, takeSlot } = await import("./slots.mjs");

test("waitForSlot: takes a free slot at once when the gate is open", async () => {
    const box = sandbox(), clock = fakeClock(), said = [];
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    const got = await waitForSlot(waiter(box), { ...clock, readHealth: () => CALM, say: (t) => said.push(t) });
    assert.deepEqual([typeof got.slot, got.tally, got.waitFrom, said], ["string", {}, NOW, []]);
    assert.deepEqual(slots(box).map((s) => [s.pid, s.label, s.kind]), [[process.pid, "shop-api: lint", "lint"]]);
});

test("waitForSlot: books the wait to the full slots, says why, and starts once a slot is free", async () => {
    const box = sandbox({ slots: 1 }), clock = fakeClock(), said = [];
    const blocker = takeSlot(process.pid, "docs-site: build", 1, {}, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    let polls = 0;
    const sleep = async (ms) => { await clock.sleep(ms); if (++polls === 3) writeFileSync(blocker, "{}"); };
    const got = await waitForSlot(waiter(box), { now: clock.now, sleep, readHealth: () => CALM, say: (t) => said.push(t) });
    assert.equal(polls, 3);
    assert.deepEqual([typeof got.slot, got.tally], ["string", { slots: 3 * 60 }]);
    assert.deepEqual(said, ['in line: position 1, 0 min waited, wait limit 60 min; no free slot: 1 of 1 taken, by "docs-site: build"']);
});

test("waitForSlot: takes one health reading per poll, also when it prints why it waits", async () => {
    const box = sandbox({ slots: 2, health: { minFreeDiskGB: 12 } }), clock = fakeClock(), said = [];
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    let readings = 0;
    const readHealth = () => { readings++; return { ...CALM, diskGB: 3 }; };
    const got = await waitForSlot(waiter(box, { maxWait: 0.003 }), { ...clock, readHealth, say: (t) => said.push(t) });
    assert.equal(got.gaveUp, true);
    assert.deepEqual([said.length, readings], [2, 4], "four polls, each with one reading");
});

test("waitForSlot: the first wait held by low memory or disk says what to do, and only once", async () => {
    const box = sandbox({ slots: 2, health: { minFreeDiskGB: 12 } }), clock = fakeClock(), said = [];
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    let polls = 0;
    const readHealth = () => ({ ...CALM, diskGB: 3 });
    const sleep = async () => { await clock.sleep(MINUTE + 1); polls++; };
    const leaving = () => (polls >= 2 ? "SIGTERM" : null);
    const got = await waitForSlot(waiter(box, { maxWait: 0 }), { now: clock.now, sleep, readHealth, say: (t) => said.push(t), leaving });
    assert.equal(got.left, "SIGTERM");
    const hint = "; hint: the job starts once there is more free disk; to start with less, lower health.minFreeDiskGB in "
        + box.ctx.files.config;
    assert.deepEqual(said.map((line) => line.endsWith(hint)), [true, false]);
});

test("lowRoomHint: names each low resource and its setting, and says nothing for other reasons", () => {
    const memory = { gate: "memory", text: "memory too low" }, disk = { gate: "disk", text: "disk too low" };
    assert.equal(lowRoomHint([memory, disk], "/h/config.json"), "; hint: the job starts once there is more free memory or disk; "
        + "to start with less, lower health.minFreeMemPct and health.minFreeDiskGB in /h/config.json");
    assert.equal(lowRoomHint([{ gate: "load", text: "load too high" }, { gate: "slots", text: "no free slot" }], "/h/config.json"), "");
});

test("waitForSlot: carries on an earlier wait, so the wait limit counts from its start and its time is booked with it", async () => {
    const box = sandbox({ slots: 1 }), clock = fakeClock(), said = [];
    takeSlot(process.pid, "docs-site: build", 1, {}, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    const earlier = { waitFrom: NOW - 2 * MINUTE, tally: { nested: 2 * MINUTE } };
    const got = await waitForSlot(waiter(box, { maxWait: 2, ...earlier }), { ...clock, readHealth: () => CALM, say: (t) => said.push(t) });
    assert.deepEqual([got.gaveUp, got.tally], [true, { nested: 2 * MINUTE }]);
    assert.equal(said[0].startsWith("gave up: exit 75, position 1, 2 min waited; "), true, said[0]);
});

test("waitForSlot: leaves the line when a signal asks for it", async () => {
    const box = sandbox({ slots: 1 }), clock = fakeClock();
    takeSlot(process.pid, "docs-site: build", 1, {}, box.ctx.files);
    let leaving = null;
    const sleep = async (ms) => { await clock.sleep(ms); leaving = "SIGTERM"; };
    const got = await waitForSlot(waiter(box), { now: clock.now, sleep, readHealth: () => CALM, say: () => {}, leaving: () => leaving });
    assert.deepEqual(got, { left: "SIGTERM", tally: {} }, "a poll that ends with a signal pending is not booked");
});

test("waitForSlot: takes an extra slot once the base slots are taken, while the CPU has room and no job just started", async () => {
    const box = sandbox({ slots: 2, maxSlots: 3 }), clock = fakeClock(), said = [];
    for (const label of ["docs-site: build", "mobile-app: bundle"]) takeSlot(process.pid, label, 2, { startedAt: NOW - MINUTE }, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    const got = await waitForSlot(waiter(box), { ...clock, readHealth: () => ({ ...CALM, busyCpuPct: 20 }), say: (t) => said.push(t) });
    assert.deepEqual([typeof got.slot, got.extra, got.tally, said], ["string", true, {}, []]);
    assert.deepEqual(slots(box).filter((s) => s.extra).map((s) => s.label), ["shop-api: lint"]);
});

test("waitForSlot: no extra slot while the CPU is busy, while a job just started, or with no CPU reading", async () => {
    const cases = [
        [{ ...CALM, busyCpuPct: 80 }, MINUTE, "no extra slot: CPU 80% busy now, extra slots only below 60%"],
        [{ ...CALM, busyCpuPct: 20 }, 3000, "no extra slot: a job started 3 s ago, extra slots wait 5 s after a start"],
        [CALM, MINUTE, "no extra slot: the live CPU reading is unknown"],
    ];
    for (const [reading, ago, why] of cases) {
        const box = sandbox({ slots: 2, maxSlots: 3 }), clock = fakeClock(), said = [];
        takeSlot(process.pid, "docs-site: build", 2, { startedAt: NOW - 5 * MINUTE }, box.ctx.files);
        takeSlot(process.pid, "mobile-app: bundle", 2, { startedAt: NOW - ago }, box.ctx.files);
        enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
        const got = await waitForSlot(waiter(box, { maxWait: 0.0001 }), { ...clock, readHealth: () => reading, say: (t) => said.push(t) });
        assert.equal(got.gaveUp, true, why);
        assert.equal(said.at(-1), 'gave up: exit 75, position 1, 0 min waited; no free slot: 2 of 2 taken, by "docs-site: build" and '
            + `"mobile-app: bundle"; ${why}; hint: --max-wait 0 waits without limit`);
        assert.equal(slots(box).length, 2);
    }
});

test("waitForSlot: the health gate holds a job out of an extra slot as out of any slot", async () => {
    const box = sandbox({ slots: 1, maxSlots: 2, health: { minFreeDiskGB: 12 } }), clock = fakeClock(), said = [];
    takeSlot(process.pid, "docs-site: build", 1, { startedAt: NOW - MINUTE }, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    const reading = { ...CALM, busyCpuPct: 10, diskGB: 3 };
    const got = await waitForSlot(waiter(box, { maxWait: 0.0001 }), { ...clock, readHealth: () => reading, say: (t) => said.push(t) });
    assert.equal(got.gaveUp, true);
    assert.equal(said.at(-1), "gave up: exit 75, position 1, 0 min waited; disk too low: 3.0 GB free, 12 GB needed; hint: --max-wait 0 waits without limit");
});

test("waitForSlot: with the base slots taken, only the first in line asks the health reading for the live CPU reading", async () => {
    const box = sandbox({ slots: 1, maxSlots: 3 }), clock = fakeClock(), asked = [];
    takeSlot(process.pid, "docs-site: build", 1, { startedAt: NOW - MINUTE }, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    const readHealth = (options) => { asked.push(options); return { ...CALM, busyCpuPct: 20 }; };
    const got = await waitForSlot(waiter(box), { ...clock, readHealth, say: () => {} });
    assert.deepEqual([got.extra, asked], [true, [{ liveCpu: true }]]);
    const later = sandbox({ slots: 1, maxSlots: 3 }), seen = [];
    takeSlot(process.pid, "docs-site: build", 1, { startedAt: NOW - MINUTE }, later.ctx.files);
    enqueue(process.pid, "mobile-app: bundle", false, later.ctx.files, Date.now() - 1000);
    enqueue(process.pid + 1, "shop-api: lint", false, later.ctx.files);
    const second = await waitForSlot(waiter(later, { pid: process.pid + 1, maxWait: 0.0001 }), {
        ...fakeClock(), readHealth: (options) => { seen.push(options); return CALM; }, say: () => {},
    });
    assert.deepEqual([second.gaveUp, [...new Set(seen.map((options) => JSON.stringify(options)))]], [true, ["{}"]],
        "a waiter behind the first takes the plain reading at every poll");
});

test("waitForSlot: a job that takes a base slot freed a moment earlier is not marked as in an extra slot", async () => {
    const box = sandbox({ slots: 2, maxSlots: 3 }), clock = fakeClock();
    const first = takeSlot(process.pid, "docs-site: build", 2, { startedAt: NOW - MINUTE }, box.ctx.files);
    takeSlot(process.pid, "mobile-app: bundle", 2, { startedAt: NOW - MINUTE }, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    // The first job ends while this one reads the health, after it judged that an extra slot is free.
    const readHealth = () => { rmSync(first, { force: true }); return { ...CALM, busyCpuPct: 20 }; };
    const got = await waitForSlot(waiter(box), { ...clock, readHealth, say: () => {} });
    assert.deepEqual([got.slot, got.extra], [first, undefined]);
    assert.deepEqual(slots(box).map((s) => [s.label, s.extra]), [["shop-api: lint", undefined], ["mobile-app: bundle", undefined]]);
});

test("waitForSlot: a base slot freed while a job holds an extra slot is taken at once, also with the CPU busy", async () => {
    const box = sandbox({ slots: 2, maxSlots: 3 }), clock = fakeClock(), said = [];
    const first = takeSlot(process.pid, "docs-site: build", 3, { startedAt: NOW - MINUTE }, box.ctx.files);
    takeSlot(process.pid, "mobile-app: bundle", 3, { startedAt: NOW - MINUTE }, box.ctx.files);
    takeSlot(process.pid, "shop-api: e2e", 3, { startedAt: NOW - 1000, extra: true }, box.ctx.files);
    rmSync(first);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    const got = await waitForSlot(waiter(box, { maxWait: 0.0001 }), { ...clock, readHealth: () => ({ ...CALM, busyCpuPct: 95 }), say: (t) => said.push(t) });
    assert.deepEqual([got.slot, got.extra, got.tally, said], [first, undefined, {}, []]);
});

test("waitForSlot: held back only by the settle time, the first in line looks again as soon as it has passed", async () => {
    const box = sandbox({ slots: 2, maxSlots: 3, pollMs: 3000, extraSlotSettleSec: 10 }), clock = fakeClock(), naps = [];
    takeSlot(process.pid, "docs-site: build", 2, { startedAt: NOW - MINUTE }, box.ctx.files);
    takeSlot(process.pid, "mobile-app: bundle", 2, { startedAt: NOW - 8500 }, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    const sleep = async (ms) => { naps.push(ms); await clock.sleep(ms); };
    const got = await waitForSlot(waiter(box), { now: clock.now, sleep, readHealth: () => ({ ...CALM, busyCpuPct: 20 }), say: () => {} });
    assert.deepEqual([got.extra, naps], [true, [1500]]);
});

test("waitForSlot: a job that took an extra slot gives it back when another job took a base slot first inside the settle time", async () => {
    const box = sandbox({ slots: 2, maxSlots: 3, pollMs: 3000, extraSlotSettleSec: 10 }), clock = fakeClock(), naps = [], held = [];
    const first = takeSlot(process.pid, "docs-site: build", 2, { startedAt: NOW - MINUTE }, box.ctx.files);
    takeSlot(process.pid, "mobile-app: bundle", 2, { startedAt: NOW - MINUTE }, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    // While this job reads the health, the first job ends and a --priority job takes its base slot.
    let calls = 0;
    const readHealth = () => {
        if (calls++ === 0) {
            rmSync(first);
            takeSlot(process.pid, "docs-site: hotfix", 1, { startedAt: clock.now(), priority: true }, box.ctx.files);
        }
        return { ...CALM, busyCpuPct: 20 };
    };
    const sleep = async (ms) => { naps.push(ms); held.push(slots(box).map((s) => s.label).sort()); await clock.sleep(ms); };
    const got = await waitForSlot(waiter(box), { now: clock.now, sleep, readHealth, say: () => {} });
    assert.deepEqual(held[0], ["docs-site: hotfix", "mobile-app: bundle"], "the extra slot was given back");
    assert.deepEqual([got.extra, naps.reduce((a, b) => a + b, 0) >= 10_000], [true, true], "it waited the settle time");
});
