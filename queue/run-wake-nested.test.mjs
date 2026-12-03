// Waking a nested run that waits for its parent's place, and how the naps a change ends are booked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { until } from "./testkit.mjs";
import {
    CALM, fullPlacesBox, journal, MINUTE, nestedDeps, NODE, NOW, places, sandbox, settle, slotDeps, slots, waiter, wakeKit,
} from "./run.testkit.mjs";

const { EXIT, runCommand, waitForSlot } = await import("./run.mjs");
const { readHealth } = await import("./health.mjs");
const { addNested, enqueue, takeSlot } = await import("./slots.mjs");

test("run: a nested run starts as soon as its parent's place is freed, with no poll having passed", async () => {
    const { box, blocker } = fullPlacesBox({ pollMs: 60_000 }), kit = wakeKit();
    const d = nestedDeps(box, { sleep: kit.sleep, watchFolders: kit.watchFolders });
    const run = settle(runCommand(["run", "--label", "docs-site: unit tests", "--max-wait", "0", "--", NODE, "-e", "process.exit(0)"], box.ctx, d.deps));
    const started = "starts now that a nested place is free: no slot, no place in line, no health gate";
    try {
        await until(() => d.said.length === 1 && kit.polls.length === 1);
        const { places: placesDir, nested, slots: slotsDir } = box.ctx.files;
        assert.deepEqual(kit.opened, [[placesDir, nested, slotsDir]], "the places, the nested notes and the slots are watched");
        rmSync(blocker);
        kit.change(placesDir, blocker.split("/").at(-1));
        await new Promise((r) => setImmediate(r));
        assert.equal(d.said.at(-1), `nested: inside "docs-site: test suite", pid ${process.ppid}; ${started}`);
        assert.equal(await run.result, 0);
        assert.deepEqual([kit.polls.length, kit.polls[0].ms, kit.polls[0].signal.aborted, kit.w.live()], [1, 60_000, true, []]);
    } finally {
        if (!run.done) { kit.stop(); d.signals.emit("SIGTERM"); }
    }
});

test("run: a nested run that prunes a dead run's note in its look is not woken by that removal", async () => {
    const { box } = fullPlacesBox({ pollMs: 60_000 }), kit = wakeKit();
    const parent = JSON.parse(readFileSync(join(box.home, "slots", "slot-0.json"), "utf8"));
    const dead = addNested(2 ** 30 + 9, "docs-site: lint", { marker: "slot-0", pid: parent.pid, born: parent.born }, box.ctx.files, { waiting: true });
    const d = nestedDeps(box, { sleep: kit.sleep, watchFolders: kit.watchFolders });
    const run = settle(runCommand(["run", "--label", "docs-site: unit tests", "--max-wait", "0", "--", NODE, "-e", "process.exit(0)"], box.ctx, d.deps));
    try {
        await until(() => kit.polls.length === 1);
        assert.equal(existsSync(dead), false, "the look pruned the dead run's note");
        kit.w.emit(box.ctx.files.nested, dead.split("/").at(-1));
        assert.deepEqual([kit.timers.made, kit.polls.length, run.done], [0, 1, false], "no settle timer and no new look");
    } finally {
        kit.stop();
        d.signals.emit("SIGTERM");
    }
    assert.equal(await run.result, EXIT.left);
});

test("run: a nested run that waits for a place closes its watchers when it gives up and when a signal takes it out", async () => {
    const args = ["run", "--label", "docs-site: unit tests", "--max-wait", "0.5", "--", NODE, "-e", "process.exit(0)"];
    const limited = fullPlacesBox(), kit = wakeKit();
    let now = NOW;
    const sleep = async (ms) => { now += ms; };
    const d = nestedDeps(limited.box, { now: () => now, sleep, watchFolders: kit.watchFolders, spawn: assert.fail });
    assert.equal(await runCommand(args, limited.box.ctx, d.deps), EXIT.gaveUp);
    assert.deepEqual([kit.opened.length, kit.w.made.length, kit.w.live(), kit.timers.pending], [1, 3, [], []]);
    const left = fullPlacesBox(), other = wakeKit();
    const e = nestedDeps(left.box, { sleep: other.sleep, watchFolders: other.watchFolders, spawn: assert.fail });
    const run = settle(runCommand(args, left.box.ctx, e.deps));
    await until(() => other.polls.length === 1);
    e.signals.emit("SIGTERM");
    other.stop();
    assert.equal(await run.result, EXIT.left);
    assert.deepEqual([other.w.made.length, other.w.live()], [3, []]);
});

// A wait that a change ends is booked like one a poll ends: the time from the start of the nap to its end, per gate.
test("waitForSlot: a nap a freed slot ends is booked to the slots, and so is one a change before the nap ends", async () => {
    for (const before of [false, true]) {
        const box = sandbox({ slots: 1 }), kit = wakeKit();
        let now = NOW;
        const blocker = takeSlot(process.pid, "docs-site: build", 1, {}, box.ctx.files);
        enqueue(process.pid, "shop-api: lint", false, box.ctx.files);
        let looks = 0;
        // The first look reads the health for the line it prints; with before, the slot is given back right then.
        const readHealth = () => {
            if (before && ++looks === 1) { rmSync(blocker); kit.w.emit(box.ctx.files.slots, "slot-0.json"); }
            return CALM;
        };
        const waiting = waitForSlot(waiter(box), slotDeps(kit, { now: () => now, readHealth }));
        try {
            await until(() => kit.polls.length === 1);
            now += 4000;
            if (before) kit.timers.fire();
            else { rmSync(blocker); kit.change(box.ctx.files.slots, "slot-0.json"); }
            const got = await waiting;
            assert.deepEqual([typeof got.slot, got.tally, kit.polls.length], ["string", { slots: 4000 }, 1], `before: ${before}`);
        } finally { kit.stop(); }
    }
});

test("run: a nested run's wait for a place that a change ends is journalled under nested, also when its parent ended", async () => {
    for (const how of ["place freed", "parent ended", "place freed before the nap"]) {
        const { box, blocker } = fullPlacesBox({ pollMs: 60_000 }), kit = wakeKit();
        const { places: placesDir, slots: slotsDir } = box.ctx.files;
        let now = NOW;
        // The nested run says its place in line just before its first nap; with the third way, the place is freed then.
        const said = [];
        const say = (text) => {
            said.push(text);
            if (how === "place freed before the nap" && said.length === 1) { rmSync(blocker); kit.w.emit(placesDir, blocker.split("/").at(-1)); }
        };
        const d = nestedDeps(box, { now: () => now, sleep: kit.sleep, watchFolders: kit.watchFolders, readHealth: () => CALM, say });
        const run = settle(runCommand(["run", "--label", "docs-site: unit tests", "--max-wait", "0", "--", NODE, "-e", "process.exit(0)"], box.ctx, d.deps));
        try {
            await until(() => kit.polls.length === 1);
            assert.match(said[0], /^in line for a nested place: position 1, /);
            now += 3 * MINUTE;
            if (how === "place freed") { rmSync(blocker); kit.change(placesDir, blocker.split("/").at(-1)); }
            else if (how === "parent ended") kit.change(slotsDir, rmParentSlot(box));
            else kit.timers.fire();
            assert.equal(await run.result, 0, how);
            const [line] = journal(box);
            assert.deepEqual([line.outcome, line.nested ?? false, line.waitBy.nested], ["ran", how !== "parent ended", 3], how);
        } finally {
            if (!run.done) { kit.stop(); d.signals.emit("SIGTERM"); }
        }
    }
});

/** Ends the parent of fullPlacesBox() as far as the queue can tell: its slot is gone. Gives the slot's file name. */
const rmParentSlot = (box) => { rmSync(join(box.home, "slots", "slot-0.json")); return "slot-0.json"; };
