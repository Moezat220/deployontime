// Waking a waiting job: watchers on fakeWatch, settle timers on fakeTimers, and polls that end only when the test
// says so. A freed slot starts the next job at once, in line order, and every watcher and timer is closed after.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { FOREVER, track, until } from "./testkit.mjs";
import { CALM, MINUTE, NODE, NOW, sandbox, slotDeps, slots, state, waiter, wakeKit } from "./run.testkit.mjs";

const { waitForSlot } = await import("./run.mjs");
const { readHealth } = await import("./health.mjs");
const { enqueue, takeSlot } = await import("./slots.mjs");
const { SETTLE_MS } = await import("./wake.mjs");

test("waitForSlot: a freed slot starts the next job at once, with no poll having passed", async () => {
    const box = sandbox({ slots: 1 }), kit = wakeKit();
    const blocker = takeSlot(process.pid, "docs-site: build", 1, {}, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    const waiting = waitForSlot(waiter(box), slotDeps(kit));
    try {
        await until(() => kit.polls.length === 1);
        assert.deepEqual(kit.opened, [[box.ctx.files.slots, box.ctx.files.waitingLine]], "the slots and the line are watched");
        rmSync(blocker);
        kit.change(box.ctx.files.slots, "slot-0.json");
        assert.equal(await state(waiting), "ended");
        const got = await waiting;
        assert.deepEqual([typeof got.slot, kit.polls.length, kit.polls[0].ms, kit.polls[0].signal.aborted], ["string", 1, 60, true]);
        assert.deepEqual([kit.w.live(), kit.timers.pending], [[], []], "every watcher and timer is closed");
    } finally { kit.stop(); }
});

test("waitForSlot: a slot freed while the job looks at the line, before it waits, starts it with no poll having passed", async () => {
    const box = sandbox({ slots: 1 }), kit = wakeKit();
    const blocker = takeSlot(process.pid, "docs-site: build", 1, {}, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    let looks = 0;
    // The first look reads the health for the line it prints; the slot is given back right then, after the slots were read.
    const readHealth = () => {
        if (++looks === 1) { rmSync(blocker); kit.w.emit(box.ctx.files.slots, "slot-0.json"); }
        return CALM;
    };
    const waiting = waitForSlot(waiter(box), slotDeps(kit, { readHealth }));
    try {
        await until(() => kit.polls.length === 1);
        assert.deepEqual(kit.timers.pending, [SETTLE_MS], "the change before the wait is remembered");
        kit.timers.fire();
        const got = await waiting;
        assert.deepEqual([typeof got.slot, kit.polls.length, kit.polls[0].signal.aborted], ["string", 1, true]);
    } finally { kit.stop(); }
});

test("waitForSlot: a woken look that finds the slots full reads no health and is followed by a full poll", async () => {
    const box = sandbox({ slots: 1 }), kit = wakeKit();
    takeSlot(process.pid, "docs-site: build", 1, {}, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    let readings = 0;
    const waiting = waitForSlot(waiter(box), slotDeps(kit, { readHealth: () => { readings++; return CALM; } }));
    try {
        await until(() => kit.polls.length === 1);
        assert.equal(readings, 1, "the first look reads the health for the line it prints");
        enqueue(process.pid, "mobile-app: lint", false, box.ctx.files);
        kit.change(box.ctx.files.waitingLine, "1700000000000-4242.json");
        await until(() => kit.polls.length === 2);
        assert.deepEqual([readings, kit.polls[1].ms, kit.timers.pending], [1, 60, []]);
        assert.equal(await state(waiting), "waiting", "a look that changes nothing for the job ends in a normal wait");
    } finally { kit.stop(); }
    assert.equal((await waiting).left, "SIGTERM");
});

test("waitForSlot: what it writes itself in a look, a pruned ticket and an extra slot taken and given back, does not end its nap", async () => {
    const box = sandbox({ slots: 2, maxSlots: 3, extraSlotSettleSec: 10 }), kit = wakeKit();
    const { slots: slotsDir, waitingLine } = box.ctx.files;
    const first = takeSlot(process.pid, "docs-site: build", 2, { startedAt: NOW - MINUTE }, box.ctx.files);
    takeSlot(process.pid, "mobile-app: bundle", 2, { startedAt: NOW - MINUTE }, box.ctx.files);
    const stale = enqueue(2 ** 30 + 9, "docs-site: lint", false, box.ctx.files, Date.now() - 5000);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    // While this job reads the health, the first job ends and a --priority job takes its base slot, so the extra slot
    // this job then takes is given back.
    let calls = 0;
    const readHealth = () => {
        if (calls++ === 0) {
            rmSync(first);
            takeSlot(process.pid, "docs-site: hotfix", 1, { startedAt: NOW, priority: true }, box.ctx.files);
        }
        return { ...CALM, busyCpuPct: 20 };
    };
    const waiting = waitForSlot(waiter(box), slotDeps(kit, { readHealth }));
    try {
        await until(() => kit.polls.length === 1);
        assert.deepEqual([existsSync(stale), slots(box).map((s) => s.label).sort()], [false, ["docs-site: hotfix", "mobile-app: bundle"]],
            "the look pruned the stale ticket and gave the extra slot back");
        // The events the folders give for those writes: the ticket removed, slot-2 linked and removed.
        kit.w.emit(waitingLine, stale.split("/").at(-1));
        kit.w.emit(slotsDir, "slot-2.json");
        kit.w.emit(slotsDir, "slot-2.json");
        assert.deepEqual([kit.timers.made, await state(waiting), kit.polls.length], [0, "waiting", 1], "no settle timer and no new look");
        // The other job's change in that look still wakes it, and that look ends in a normal wait.
        kit.change(slotsDir, "slot-0.json");
        await until(() => kit.polls.length === 2);
        assert.deepEqual([kit.timers.pending, await state(waiting)], [[], "waiting"]);
    } finally { kit.stop(); }
    assert.equal((await waiting).left, "SIGTERM");
});

test("waitForSlot: with a bad health reading a freed slot does not start the job; the poll starts it once the reading is good", async () => {
    const box = sandbox({ slots: 1, health: { minFreeDiskGB: 12 } }), kit = wakeKit();
    const blocker = takeSlot(process.pid, "docs-site: build", 1, {}, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    let reading = { ...CALM, diskGB: 3 };
    const waiting = waitForSlot(waiter(box), slotDeps(kit, { readHealth: () => reading }));
    try {
        await until(() => kit.polls.length === 1);
        rmSync(blocker);
        kit.change(box.ctx.files.slots, "slot-0.json");
        await until(() => kit.polls.length === 2);
        assert.deepEqual([slots(box), await state(waiting)], [[], "waiting"], "the health gate holds it as before");
        reading = CALM;
        const made = kit.timers.made;
        kit.polls[1].end();
        const got = await waiting;
        assert.deepEqual([typeof got.slot, kit.polls.length, kit.timers.made], ["string", 2, made], "started on the poll, with no event");
    } finally { kit.stop(); }
});

test("waitForSlot: the wait limit still ends a wait that watches, and closes every watcher and timer", async () => {
    const box = sandbox({ slots: 1 }), kit = wakeKit();
    takeSlot(process.pid, "docs-site: build", 1, {}, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    let now = NOW;
    const sleep = async (ms) => { now += ms; };
    const got = await waitForSlot(waiter(box, { maxWait: 0.003 }), slotDeps(kit, { now: () => now, sleep }));
    assert.deepEqual([got.gaveUp, kit.opened.length, kit.w.made.length, kit.w.live(), kit.timers.pending], [true, 1, 2, [], []]);
});

test("waitForSlot: a signal still takes a watching job out of the line, and its watchers are closed", async () => {
    const box = sandbox({ slots: 1 }), kit = wakeKit();
    takeSlot(process.pid, "docs-site: build", 1, {}, box.ctx.files);
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    const waiting = waitForSlot(waiter(box), slotDeps(kit));
    await until(() => kit.polls.length === 1);
    kit.stop();
    assert.deepEqual(await waiting, { left: "SIGTERM", tally: {} });
    assert.deepEqual([kit.w.made.length, kit.w.live()], [2, []]);
});

test("waitForSlot: an exception from the health gate closes the watchers before it is passed on", async () => {
    const box = sandbox({ slots: 1 }), kit = wakeKit();
    enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
    const readHealth = () => { throw new Error("the health probe failed"); };
    await assert.rejects(waitForSlot(waiter(box), slotDeps(kit, { readHealth })), /the health probe failed/);
    assert.deepEqual([kit.w.made.length, kit.w.live()], [2, []]);
});

test("waitForSlot: when a slot is freed every waiter may wake, and still they start in line order, one per free slot", async () => {
    const box = sandbox({ slots: 1 }), kit = wakeKit();
    const blocker = takeSlot(process.pid, "docs-site: build", 1, {}, box.ctx.files);
    const jobs = ["first", "second", "third"].map((name, n) => {
        const pid = track(spawn(NODE, ["-e", FOREVER], { stdio: "ignore" })).pid;
        const ticket = enqueue(pid, `shop-api: ${name}`, false, box.ctx.files, Date.now() - 3000 + n);
        return { pid, ticket, name };
    });
    const waits = jobs.map((job) => waitForSlot(waiter(box, { pid: job.pid, label: `shop-api: ${job.name}` }), slotDeps(kit)));
    const started = [];
    const holders = () => slots(box).map((s) => jobs.find((job) => job.pid === s.pid)?.name ?? "blocker");
    try {
        await until(() => kit.polls.length === 3);
        let free = blocker;
        for (const job of jobs) {
            rmSync(free);
            kit.change(box.ctx.files.slots, "slot-0.json");
            const states = await Promise.all(waits.map(state));
            const now = jobs.filter((_, n) => states[n] === "ended" && !started.includes(jobs[n].name)).map((j) => j.name);
            started.push(...now);
            assert.deepEqual([now, holders()], [[job.name], [job.name]], "one job starts, the first in line, and holds the only slot");
            free = (await waits[jobs.indexOf(job)]).slot;
            rmSync(job.ticket);
        }
        assert.deepEqual(started, ["first", "second", "third"]);
    } finally { kit.stop(); }
});
