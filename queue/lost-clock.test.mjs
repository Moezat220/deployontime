// Whether a live pid is still the same process after the wall clock is set or the computer restarted: its group,
// its start in clock ticks and the boot decide, never its age alone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { home, putSlot, rowsOf } from "./lost.testkit.mjs";

const { processGone, snapshot } = await import("./slots.mjs");
const { sameProcess } = await import("./proctree.mjs");

test("snapshot: after the wall clock is set, a live holder whose age alone disagrees is kept while its job's group lives", () => {
    const files = home();
    const { entry } = putSlot(files, 0, 4252);
    // ps says the process started an hour later than its slot says, as after the clock was set back an hour on Linux.
    const shifted = { isAlive: () => true, ages: (pids) => new Map(pids.map((pid) => [pid, 1])), now: entry.born + 3_600_000 + 1000 };
    const groups = [];
    const kept = snapshot({ dirs: files, ...shifted, hasGroup: (pgid) => (groups.push(pgid), true) });
    assert.deepEqual([kept.holders.map((h) => h.pid), groups, rowsOf(files.journal).length], [[4252], [4253], 0]);
    assert.equal(processGone(entry, { ...shifted, hasGroup: () => true }), false);
    assert.equal(processGone(entry, { ...shifted, hasGroup: () => false }), true);
    const gone = snapshot({ dirs: files, ...shifted, hasGroup: () => false });
    assert.deepEqual([gone.holders.length, rowsOf(files.journal).map((r) => r.outcome)], [0, ["lost"]], "with its group gone it was reused");
});

test("sameProcess: a live pid whose age alone disagrees is the same process while its group lives, never when strict", () => {
    const at = Date.UTC(2031, 4, 6, 10, 0);
    const opts = { isAlive: () => true, ages: () => new Map([[4300, 1]]), now: at + 3_600_000 };
    assert.equal(sameProcess(4300, at, opts), false, "no group given: reused");
    assert.equal(sameProcess(4300, at, { ...opts, group: 4300, hasGroup: () => true }), true);
    assert.equal(sameProcess(4300, at, { ...opts, group: 4300, hasGroup: () => false }), false);
    assert.equal(sameProcess(4300, at, { ...opts, group: 4300, hasGroup: () => true, strict: true }), false);
    assert.equal(sameProcess(4300, at, { ...opts, ages: () => new Map([[4300, 3600]]) }), true, "an age that agrees");
});

const BOOT = "7a6b5c4d-3e2f-4a1b-8c9d-0e1f2a3b4c5d";
test("sameProcess: equal ticks are the same process after a clock step either way, also when strict; other ticks never", () => {
    const at = Date.UTC(2031, 4, 6, 10, 0);
    for (const step of [3_600_000, -3_600_000]) {
        const opts = {
            isAlive: () => true, ages: () => new Map([[4300, 1]]), now: at + 1000 + step,
            ticks: 52_000, readTicks: () => 52_000, boot: BOOT, readBoot: () => BOOT,
        };
        assert.equal(sameProcess(4300, at, opts), true, `step ${step}`);
        assert.equal(sameProcess(4300, at, { ...opts, strict: true }), true, `strict, step ${step}`);
    }
    const agrees = { isAlive: () => true, ages: () => new Map([[4300, 1]]), now: at + 1000, ticks: 52_000, boot: BOOT, readBoot: () => BOOT };
    assert.equal(sameProcess(4300, at, { ...agrees, readTicks: () => 52_001 }), false, "other ticks, the age agrees");
    assert.equal(sameProcess(4300, at, { ...agrees, readTicks: () => 52_001, group: 4300, hasGroup: () => true }), false, "nor its group");
    assert.equal(sameProcess(4300, at, { ...agrees, readTicks: () => null }), true, "unreadable: the age decides");
    assert.equal(sameProcess(4300, at, { ...agrees, isAlive: () => false, readTicks: () => 52_000 }), false, "a dead pid");
});

test("sameProcess: after a restart the same pid and ticks name another process; without a boot the age decides", () => {
    const at = Date.UTC(2031, 4, 6, 10, 0);
    const far = { isAlive: () => true, ages: () => new Map([[4300, 1]]), now: at + 1000 + 3_600_000, ticks: 52_000, readTicks: () => 52_000 };
    const other = { ...far, boot: BOOT, readBoot: () => "0d1c2b3a-4f5e-4d6c-9b8a-7f6e5d4c3b2a" };
    assert.equal(sameProcess(4300, at, { ...other, strict: true }), false, "another boot, strict: never signalled");
    assert.equal(sameProcess(4300, at, other), false, "another boot, the age far off: gone");
    assert.equal(sameProcess(4300, at, { ...other, now: at + 1000 }), false, "another boot, the age agrees: still gone");
    assert.equal(sameProcess(4300, at, { ...other, now: at + 1000, strict: true }), false, "another boot, the age agrees, strict: never signalled");
    assert.equal(sameProcess(4300, at, { ...other, ticks: undefined, now: at + 1000 }), false, "another boot, no ticks kept: gone");
    assert.equal(sameProcess(4300, at, { ...other, group: 4300, hasGroup: () => true }), false, "another boot, its group lives: gone");
    assert.equal(sameProcess(4300, at, { ...far, boot: BOOT, readBoot: () => BOOT, strict: true }), true, "the same boot: the ticks decide");
    assert.equal(sameProcess(4300, at, { ...far, readBoot: () => BOOT, strict: true }), false, "no boot kept: the age decides");
    assert.equal(sameProcess(4300, at, { ...far, boot: BOOT, readBoot: () => null, strict: true }), false, "this boot unread: the age decides");
});

test("sameProcess: a process kept with another boot is never the same, even strict with the age agreeing; one boot unknown keeps the age rule", () => {
    const at = Date.UTC(2031, 4, 6, 10, 0);
    const probe = {
        strict: true, ticks: 5, boot: "aaaaaaaa", readBoot: () => "bbbbbbbb", readTicks: () => 5, ages: () => new Map([[4300, 1]]), now: at + 1000,
        isAlive: () => true,
    };
    assert.equal(sameProcess(4300, at, probe), false, "another boot, strict, same ticks, the age agrees");
    assert.equal(sameProcess(4300, at, { ...probe, strict: false }), false, "another boot, not strict");
    assert.equal(sameProcess(4300, at, { ...probe, readBoot: () => "aaaaaaaa" }), true, "the same boot and ticks, the age agrees");
    assert.equal(sameProcess(4300, at, { ...probe, boot: undefined }), true, "no boot kept: the age agrees");
    assert.equal(sameProcess(4300, at, { ...probe, readBoot: () => null }), true, "this boot unread: the age agrees");
    assert.equal(sameProcess(4300, at, { ...probe, boot: undefined, now: at + 3_600_000 }), false, "no boot kept, strict: the age far off");
    assert.equal(sameProcess(4300, at, { ...probe, boot: undefined, strict: false, now: at + 3_600_000, group: 4300, hasGroup: () => true }), true,
        "no boot kept, not strict: its group still lives");
});
