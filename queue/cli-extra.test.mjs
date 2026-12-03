// Extra slots end to end: with the base slots taken, a light job takes an extra slot only while the CPU reading
// is low, one settle time apart.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { feedCpuReading, until } from "./testkit.mjs";
import { cli, journal, MINUTE, NODE, sandbox, slots, start, untilFile } from "./cli.testkit.mjs";

const { takeSlot, updateSlot } = await import("./slots.mjs");

// ---- extra slots ----

// A slot a while ago taken by this test process, so it counts as a running job that started long ago.
const oldSlot = (box, label) => takeSlot(process.pid, label, 1, { startedAt: Date.now() - 5 * MINUTE },
    { slots: join(box.home, "slots"), waitingLine: join(box.home, "line") });
const EXTRA = { slots: 1, maxSlots: 2, pollMs: 1000, extraSlotSettleSec: 5 };

test("run: with the base slot taken and the CPU reading low, the next job starts in an extra slot", async (t) => {
    const box = sandbox({ config: EXTRA }), release = join(box.work, "release");
    t.after(feedCpuReading(box.home, 12));
    oldSlot(box, "docs-site: build");
    const job = start(box, ["run", "--label", "shop-api: lint", "--", NODE, "-e", untilFile(release)]);
    await until(() => slots(box).some((s) => s.extra && s.pgid));
    const status = (await cli(box, ["status"])).stdout.split("\n");
    assert.equal(status[0], "slots: 2 taken (1 of 1 base, 1 extra), 0 waiting; "
        + "up to 2 while the CPU has room (maxSlots set in settings)");
    assert.match(status.find((line) => line.startsWith('running "shop-api: lint"')), /: pid \d+, extra slot, kind lint, /);
    writeFileSync(release, "");
    assert.equal((await job.done).code, 0);
    assert.equal(job.seen.stderr, "dotime-queue: extra slot: starts beyond the 1 base slot while the CPU has room\n");
    assert.deepEqual(journal(box).map((line) => [line.label, line.outcome, line.extraSlot]), [["shop-api: lint", "ran", true]]);
});

test("run: with the base slot taken and the CPU reading high, the next job waits and says why", async (t) => {
    const box = sandbox({ config: EXTRA });
    t.after(feedCpuReading(box.home, 95));
    oldSlot(box, "docs-site: build");
    const job = start(box, ["run", "--label", "shop-api: lint", "--max-wait", "0.05", "--", NODE, "-e", "console.log('started')"]);
    const result = await job.done;
    assert.deepEqual([result.code, result.stdout, slots(box).length], [75, "", 1]);
    const why = 'no free slot: 1 of 1 taken, by "docs-site: build"; no extra slot: CPU 95% busy now, extra slots only below 60%';
    assert.equal(result.stderr.startsWith(`dotime-queue: in line: position 1, 0 min waited, wait limit 0.05 min; ${why}\n`), true, result.stderr);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.extraSlot, Object.keys(line.waitBy)]), [["gave-up", undefined, ["slots"]]]);
});

test("run: right after a job started, the next one waits for the settle time before it takes an extra slot", async (t) => {
    // A settle time far longer than a slow start, so the new job surely waits; the test then moves the start back.
    const box = sandbox({ config: { ...EXTRA, pollMs: 200, extraSlotSettleSec: 600 } }), release = join(box.work, "release");
    t.after(feedCpuReading(box.home, 12));
    const dirs = { slots: join(box.home, "slots"), waitingLine: join(box.home, "line") };
    const held = takeSlot(process.pid, "docs-site: build", 1, { startedAt: Date.now() }, dirs);
    const job = start(box, ["run", "--label", "shop-api: lint", "--", NODE, "-e", untilFile(release)]);
    const waits = /in line: .*; no extra slot: a job started \d+ s ago, extra slots wait 600 s after a start$/m;
    await until(() => waits.test(job.seen.stderr), 20_000);
    assert.equal(slots(box).length, 1, "it waits");
    assert.equal(updateSlot(held, process.pid, { startedAt: Date.now() - 20 * MINUTE }), true);
    await until(() => slots(box).some((s) => s.extra && s.pgid));
    writeFileSync(release, "");
    assert.equal((await job.done).code, 0);
    assert.equal(journal(box)[0].extraSlot, true);
});

test("run: six light jobs at once fill the base slots, then extra slots one settle time apart, and refill a freed base slot at once", async (t) => {
    const box = sandbox({ config: { slots: 2, maxSlots: 4, pollMs: 100, extraSlotSettleSec: 1.5 } });
    let stopFeed = feedCpuReading(box.home, 12);
    t.after(() => stopFeed());
    const labels = [1, 2, 3, 4, 5, 6].map((n) => `bench: light agent ${n}`);
    const release = (label) => join(box.work, label.replaceAll(/\W+/g, "-"));
    const jobs = labels.map((label) => start(box, ["run", "--label", label, "--max-wait", "0", "--", NODE, "-e", untilFile(release(label))]));
    const started = () => slots(box).filter((s) => s.pgid);
    await until(() => started().length === 4, 20_000);
    const held = slots(box).sort((a, b) => a.startedAt - b.startedAt);
    assert.deepEqual(held.map((s) => !!s.extra), [false, false, true, true], "two base slots, then two extra slots");
    // A slot claimed but not started counts as a start, so each extra slot is claimed only a settle time after the job
    // before it started, and that job had started by then.
    assert.equal(held[2].at - held[1].startedAt >= 1500, true, "the first extra slot waits the settle time after the last start");
    assert.equal(held[3].at - held[2].startedAt >= 1500, true, "the second extra slot waits the settle time after the first");
    // With the CPU now busy, no extra slot is given, but the base slot a job frees is taken at once.
    stopFeed();
    stopFeed = feedCpuReading(box.home, 95);
    const baseHolder = JSON.parse(readFileSync(join(box.home, "slots", "slot-0.json"), "utf8"));
    writeFileSync(release(baseHolder.label), "");
    // Both conditions come from one reading of the slots: from two, the job could end between them, and its freed
    // slot would pass for a refilled one.
    await until(() => {
        const now = slots(box);
        return now.filter((s) => s.pgid).length === 4 && now.every((s) => s.label !== baseHolder.label);
    }, 10_000);
    const refill = JSON.parse(readFileSync(join(box.home, "slots", "slot-0.json"), "utf8"));
    assert.equal(refill.extra, undefined);
    for (const label of labels) writeFileSync(release(label), "");
    const results = await Promise.all(jobs.map((job) => job.done));
    assert.deepEqual(results.map((r) => r.code), [0, 0, 0, 0, 0, 0]);
    assert.equal(journal(box).filter((line) => line.extraSlot).length, 2);
});
