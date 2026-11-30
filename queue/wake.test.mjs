// The wake-up of a waiting job, driven with a stand-in for fs.watch, timers that fire only when the test says so,
// and a fallback sleep that ends only when the test ends it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeTimers, fakeWatch, tempDir, until } from "./testkit.mjs";

const { isTempName, SETTLE_MS, watchChanges } = await import("./wake.mjs");
const { tempName } = await import("./files.mjs");

/** A fallback sleep that ends only when end() is called; it notes each call and whether its signal was aborted. */
function fakeFallback() {
    const calls = [];
    const sleep = (ms, { signal } = {}) => new Promise((resolve) => { calls.push({ ms, signal, end: resolve }); });
    return { sleep, calls, end: () => calls.at(-1).end() };
}
/** A promise's state after every pending callback has run: "ended" or "waiting". */
const state = (promise) => Promise.race([promise.then(() => "ended"), new Promise((r) => setImmediate(() => r("waiting")))]);

const DIRS = ["/state/slots", "/state/line"];
const setup = (options = {}) => {
    const w = fakeWatch(options.missing), timers = fakeTimers(), fallback = fakeFallback();
    const changes = watchChanges(options.dirs ?? DIRS, { watch: w.watch, later: timers.later });
    return { w, timers, fallback, changes };
};

test("watchChanges: watches every folder without keeping the process alive", () => {
    const { w, changes } = setup();
    assert.deepEqual(w.made.map((x) => [x.dir, x.options.persistent]), [["/state/slots", false], ["/state/line", false]]);
    assert.equal(changes.watching(), 2);
    changes.close();
});

test("watchChanges: a change wakes the wait once the settle time has passed, and the fallback is aborted", async () => {
    const { w, timers, fallback, changes } = setup();
    const slept = changes.sleep(3000, changes.mark(), fallback.sleep);
    assert.equal(await state(slept), "waiting");
    w.emit("/state/slots", "slot-0.json");
    assert.deepEqual(timers.pending, [SETTLE_MS]);
    assert.equal(await state(slept), "waiting", "not before the settle time");
    timers.fire();
    assert.equal(await state(slept), "ended");
    assert.deepEqual([fallback.calls.length, fallback.calls[0].ms, fallback.calls[0].signal.aborted], [1, 3000, true]);
    changes.close();
});

test("watchChanges: many changes close together wake the wait once", async () => {
    const { w, timers, fallback, changes } = setup();
    let woke = 0;
    const slept = changes.sleep(3000, changes.mark(), fallback.sleep).then(() => { woke++; });
    for (const name of ["slot-0.json", "slot-1.json", "slot-0.json"]) w.emit("/state/slots", name);
    w.emit("/state/line", "1700000000000-4242.json");
    assert.deepEqual(timers.pending, [SETTLE_MS], "each change starts the settle time again: one timer is left");
    timers.fire();
    await slept;
    w.emit("/state/slots", "slot-1.json");
    assert.deepEqual([woke, timers.pending], [1, []], "a change while no one sleeps sets no timer");
    changes.close();
});

test("watchChanges: the event of a temporary file wakes nothing and does not move the fallback", async () => {
    const { w, timers, fallback, changes } = setup();
    const slept = changes.sleep(3000, changes.mark(), fallback.sleep);
    w.emit("/state/slots", tempName("/state/slots/slot-0.json").split("/").at(-1));
    w.emit("/state/line", "1700000000000-4242.json.tmp-99");
    assert.deepEqual([timers.made, changes.mark()], [0, 0], "no timer, and no change counted");
    assert.equal(await state(slept), "waiting");
    fallback.end();
    assert.equal(await state(slept), "ended");
    assert.deepEqual(fallback.calls.map((c) => c.ms), [3000], "the fallback was asked once, for the full time");
    changes.close();
});

test("isTempName: the names tempName() gives, and no entry name", () => {
    assert.equal(isTempName(tempName("/state/slots/slot-0.json").split("/").at(-1)), true);
    for (const name of ["slot-0.json", "1700000000000-4242.json", "nested-4242.json", "slots"]) assert.equal(isTempName(name), false, name);
});

test("watchChanges: an event with no file name counts as a change", async () => {
    const { w, timers, fallback, changes } = setup();
    const slept = changes.sleep(3000, changes.mark(), fallback.sleep);
    w.emit("/state/line", null);
    timers.fire();
    assert.equal(await state(slept), "ended");
    w.emit("/state/line", undefined);
    assert.equal(changes.mark(), 2);
    changes.close();
});

test("watchChanges: a watcher that fails is closed, the fallback still ends the wait, and the next look opens it again", async () => {
    const { w, timers, fallback, changes } = setup();
    const slept = changes.sleep(3000, changes.mark(), fallback.sleep);
    const [slotsWatcher] = w.made;
    slotsWatcher.emit("error", new Error("watch failed"));
    assert.deepEqual([slotsWatcher.closed, changes.watching(), timers.made], [true, 1, 0]);
    fallback.end();
    assert.equal(await state(slept), "ended");
    changes.mark();
    assert.deepEqual([changes.watching(), w.live().map((x) => x.dir).sort()], [2, ["/state/line", "/state/slots"]]);
    changes.close();
});

test("watchChanges: a folder that does not exist yet is watched from the first look after it exists", () => {
    const missing = new Set(["/state/places"]);
    const { w, changes } = setup({ dirs: ["/state/places", "/state/nested"], missing });
    assert.equal(changes.watching(), 1);
    changes.mark();
    assert.equal(changes.watching(), 1, "still missing");
    missing.delete("/state/places");
    changes.mark();
    assert.deepEqual([changes.watching(), w.live().map((x) => x.dir).sort()], [2, ["/state/nested", "/state/places"]]);
    changes.close();
});

test("watchChanges: with no watching at all the wait is the fallback alone", async () => {
    const watch = () => { throw Object.assign(new Error("not supported"), { code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM" }); };
    const fallback = fakeFallback(), timers = fakeTimers();
    const changes = watchChanges(DIRS, { watch, later: timers.later });
    const slept = changes.sleep(3000, changes.mark(), fallback.sleep);
    assert.equal(await state(slept), "waiting");
    fallback.end();
    assert.deepEqual([await state(slept), changes.watching(), timers.made], ["ended", 0, 0]);
    changes.close();
});

test("watchChanges: close() closes every watcher and timer and ends a wait still under way", async () => {
    const { w, timers, fallback, changes } = setup();
    const slept = changes.sleep(3000, changes.mark(), fallback.sleep);
    w.emit("/state/slots", "slot-0.json");
    assert.deepEqual(timers.pending, [SETTLE_MS]);
    changes.close();
    assert.deepEqual([w.live(), timers.pending, changes.watching()], [[], [], 0]);
    assert.equal(await state(slept), "ended");
    assert.equal(fallback.calls[0].signal.aborted, true);
    changes.close();
    changes.mark();
    assert.deepEqual([w.made.length, w.live()], [2, []], "nothing is opened again once closed");
});

test("watchChanges: a change between the look and the wait is remembered", async () => {
    const { w, timers, fallback, changes } = setup();
    const seen = changes.mark();
    w.emit("/state/slots", "slot-0.json");
    const slept = changes.sleep(3000, seen, fallback.sleep);
    assert.deepEqual(timers.pending, [SETTLE_MS]);
    timers.fire();
    assert.equal(await state(slept), "ended");
    const quiet = changes.sleep(3000, changes.mark(), fallback.sleep);
    assert.deepEqual([await state(quiet), timers.pending], ["waiting", []], "with no change since the look, a normal wait");
    changes.close();
});

test("watchChanges: an entry the job wrote or removed itself in its look wakes no one until the next look", async () => {
    const { w, timers, fallback, changes } = setup();
    const seen = changes.mark();
    changes.own("/state/slots/slot-2.json");
    const slept = changes.sleep(3000, seen, fallback.sleep);
    for (const event of ["rename", "rename", "change"]) w.emit("/state/slots", "slot-2.json", event);
    assert.deepEqual([await state(slept), timers.made], ["waiting", 0], "its own take and release of a slot are no change");
    w.emit("/state/slots", "slot-0.json");
    assert.deepEqual(timers.pending, [SETTLE_MS], "another entry still wakes it");
    timers.fire();
    assert.equal(await state(slept), "ended");
    const next = changes.sleep(3000, changes.mark(), fallback.sleep);
    w.emit("/state/slots", "slot-2.json");
    assert.deepEqual(timers.pending, [SETTLE_MS], "the next look forgets what the last one wrote");
    changes.close();
    assert.equal(await state(next), "ended");
});

test("watchChanges: with the real fs.watch and timers, a new entry in a folder wakes the wait", async () => {
    const dir = join(tempDir("wake"), "slots");
    mkdirSync(dir);
    const changes = watchChanges([dir]);
    let ended = false;
    const fallback = (ms, { signal }) => new Promise((resolve) => signal.addEventListener("abort", resolve));
    const slept = changes.sleep(60_000, changes.mark(), fallback).then(() => { ended = true; });
    // A new entry each round, so a watcher that begins to report a moment late still sees one.
    let n = 0;
    await until(() => ended || void writeFileSync(join(dir, `slot-${n++}.json`), "{}"), 20_000);
    await slept;
    changes.close();
});
