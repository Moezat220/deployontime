// Nested runs: this file's parent stands in for the queue process of the outer job. A nested run takes no slot,
// waits for a place of its parent, and joins the line when its parent ends.
import { test } from "node:test";
import assert from "node:assert/strict";
import { REFUSED_EXIT } from "./exit-codes.mjs";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { FOREVER, pidIn, savePid, track, until } from "./testkit.mjs";
import {
    CALM, fakeClock, fullPlacesBox, journal, makeDeps, nestedBox, nestedDeps, nestedNotes, NODE, places, sandbox, settle,
    slots,
} from "./run.testkit.mjs";

const { EXIT, runCommand } = await import("./run.mjs");
const { readHealth } = await import("./health.mjs");
const { alive } = await import("./proctree.mjs");
const { takeSlot } = await import("./slots.mjs");

test("run: a nested run takes no slot, joins no line, skips the gate, passes the markers on and journals nested", async () => {
    const box = nestedBox(), seen = join(box.work, "marker"), d = nestedDeps(box);
    const script = `require("node:fs").writeFileSync(${JSON.stringify(seen)}, process.env.DOTIME_JOB + " " + process.env.DOTIME_PARENT)`;
    const args = ["run", "--label", "docs-site: unit tests", "--max-wait", "0.01", "--", NODE, "-e", script];
    assert.equal(await runCommand(args, box.ctx, d.deps), 0);
    assert.equal(readFileSync(seen, "utf8"), `slot-0 nested-${process.pid}`,
        "the outer slot stays in DOTIME_JOB, and a run nested one level deeper finds this run as its parent");
    assert.deepEqual(d.said, [`nested: inside "docs-site: test suite", pid ${process.ppid}; starts at once: no slot, no place in line, no health gate`]);
    const [line] = journal(box);
    assert.deepEqual([line.outcome, line.exit, line.nested, line.waitBy, line.waitMin, typeof line.startedAt], ["ran", 0, true, {}, 0, "string"]);
    assert.deepEqual(slots(box).map((slot) => slot.pid), [process.ppid]);
    assert.deepEqual([readdirSync(join(box.home, "line")), nestedNotes(box), places(box), d.signals.eventNames()], [[], [], [], []]);
});

test("run: a nested run notes its start before its command starts, so the settle time of extra slots counts it at once", async () => {
    const box = nestedBox(), noted = [];
    const d = makeDeps(box, { env: { DOTIME_JOB: "slot-0" }, readHealth: assert.fail });
    const spawnJob = d.deps.spawn;
    d.deps.spawn = (...args) => {
        noted.push(...readdirSync(join(box.home, "nested")).map((name) => JSON.parse(readFileSync(join(box.home, "nested", name), "utf8"))));
        return spawnJob(...args);
    };
    const args = ["run", "--label", "docs-site: unit tests", "--max-wait", "0.01", "--", NODE, "-e", "process.exit(0)"];
    assert.equal(await runCommand(args, box.ctx, d.deps), 0);
    assert.deepEqual(noted.map((note) => [note.waiting, Number.isFinite(note.startedAt)]), [[undefined, true]]);
});

test("run: a nested run keeps the repeated-failure stop and its own run limit", async () => {
    const box = nestedBox(), failing = ["run", "--label", "shop-api: unit tests", "--", NODE, "-e", "process.exit(4)"];
    for (const attempt of [1, 2]) assert.equal(await runCommand(failing, box.ctx, nestedDeps(box).deps), 4, `attempt ${attempt}`);
    const refused = nestedDeps(box);
    assert.equal(await runCommand(failing, box.ctx, refused.deps), EXIT.refused);
    assert.equal(refused.said.at(-1).startsWith(`refused: exit ${REFUSED_EXIT}; same check failed twice on unchanged code: `), true);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit, line.nested]), [["ran", 4, true], ["ran", 4, true], ["refused", REFUSED_EXIT, true]]);
    const pidFile = join(box.work, "job.pid"), limited = nestedDeps(box);
    const run = settle(runCommand(["run", "--label", "shop-api: e2e", "--max-run", "2", "--", NODE, "-e", savePid(pidFile)], box.ctx, limited.deps));
    await until(() => existsSync(pidFile));
    assert.deepEqual(limited.clock.advanceTo(2), [2]);
    assert.equal(await run.result, EXIT.timedOut);
    await until(() => !alive(pidIn(pidFile)), 3000);
    assert.deepEqual([journal(box).at(-1).outcome, journal(box).at(-1).nested, nestedNotes(box)], ["timed-out", true, []]);
});

test("run: a signal reaches a nested job, which is journalled as stopped", async () => {
    const box = nestedBox(), pidFile = join(box.work, "job.pid"), d = nestedDeps(box);
    const run = settle(runCommand(["run", "--label", "docs-site: unit tests", "--", NODE, "-e", savePid(pidFile)], box.ctx, d.deps));
    await until(() => existsSync(pidFile));
    d.signals.emit("SIGTERM");
    assert.equal(await run.result, 1);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.signal, line.nested]), [["stopped", "SIGTERM", true]]);
    assert.deepEqual([nestedNotes(box), d.signals.eventNames()], [[], []]);
});

test("run: a nested run whose parent's places are all taken waits for one, and gives up with exit 75 at its wait limit", async () => {
    const { box, blocker } = fullPlacesBox({ pollMs: 3000 }), clock = fakeClock();
    const d = nestedDeps(box, { now: clock.now, sleep: clock.sleep, spawn: assert.fail });
    const args = ["run", "--label", "docs-site: unit tests", "--max-wait", "0.5", "--", NODE, "-e", "process.exit(0)"];
    assert.equal(await runCommand(args, box.ctx, d.deps), EXIT.gaveUp);
    const why = `no free nested place: 1 of 1 taken under "docs-site: test suite", pid ${process.ppid}`;
    assert.deepEqual(d.said, [
        `in line for a nested place: position 1, 0 min waited, wait limit 0.5 min; ${why}`,
        `gave up: exit 75, nested position 1, 1 min waited; ${why}; hint: --max-wait 0 waits without limit, and nestedPerJob in config.json sets the places`,
    ]);
    const [line] = journal(box);
    assert.deepEqual([line.outcome, line.exit, line.nested, line.startedAt, line.waitBy], ["gave-up", 75, true, null, { nested: 0.5 }]);
    assert.equal(line.waitMin, 0.5, "the wait is journalled");
    assert.deepEqual([nestedNotes(box), places(box), readdirSync(join(box.home, "line")), d.signals.eventNames()], [[], [blocker.split("/").at(-1)], [], []]);
    assert.deepEqual(slots(box).map((slot) => slot.pid), [process.ppid], "no slot was taken or freed");
});

test("run: a nested run that waits for a place starts once its parent's place is freed, without the health gate", async () => {
    const { box, blocker } = fullPlacesBox(), d = nestedDeps(box);
    const run = settle(runCommand(["run", "--label", "docs-site: unit tests", "--max-wait", "0", "--", NODE, "-e", "process.exit(0)"], box.ctx, d.deps));
    await until(() => d.said.length === 1);
    assert.equal(nestedNotes(box).length, 1);
    assert.equal(JSON.parse(readFileSync(join(box.home, "nested", nestedNotes(box)[0]), "utf8")).waiting, true);
    assert.equal(run.done, false);
    rmSync(blocker);
    assert.equal(await run.result, 0);
    const started = "starts now that a nested place is free: no slot, no place in line, no health gate";
    assert.equal(d.said.at(-1), `nested: inside "docs-site: test suite", pid ${process.ppid}; ${started}`);
    assert.deepEqual([journal(box)[0].outcome, journal(box)[0].nested, nestedNotes(box), places(box)], ["ran", true, [], []]);
});

test("run: a nested run whose parent ends while it waits for a place stops waiting and joins the line as a normal run", async () => {
    const { box, blocker } = fullPlacesBox(), other = track(spawn(NODE, ["-e", FOREVER], { stdio: "ignore" }));
    const d = nestedDeps(box, { readHealth: () => CALM });
    const run = settle(runCommand(["run", "--label", "docs-site: unit tests", "--max-wait", "0", "--", NODE, "-e", "process.exit(0)"], box.ctx, d.deps));
    await until(() => d.said.length === 1);
    // The parent ends: its place is freed and another job takes its slot.
    rmSync(join(box.home, "slots", "slot-0.json"));
    takeSlot(other.pid, "shop-api: e2e", 1, {}, box.ctx.files);
    rmSync(blocker);
    await until(() => d.said.some((line) => line.startsWith("in line: position 1")));
    const gone = `parent gone: "docs-site: test suite", pid ${process.ppid}, ended while this run waited for a nested place`;
    assert.equal(d.said[1], `${gone}; joins the line as a normal run`);
    assert.equal(d.said[2].endsWith('no free slot: 1 of 1 taken, by "shop-api: e2e"'), true, d.said[2]);
    assert.equal(run.done, false, "it waits for the slot and does not run beside the job in it");
    assert.deepEqual([nestedNotes(box), places(box), readdirSync(join(box.home, "line")).length], [[], [], 1]);
    other.kill("SIGKILL");
    assert.equal(await run.result, 0);
    const [line] = journal(box);
    assert.deepEqual([line.outcome, line.exit, line.nested, Object.keys(line.waitBy).sort()], ["ran", 0, undefined, ["nested", "slots"]]);
    assert.deepEqual([slots(box), nestedNotes(box), places(box), readdirSync(join(box.home, "line")), d.signals.eventNames()], [[], [], [], [], []]);
});

test("run: a signal while a nested run waits for a place ends it with 130 and leaves no place, note or line entry", async () => {
    const { box, blocker } = fullPlacesBox(), d = nestedDeps(box, { spawn: assert.fail });
    const run = settle(runCommand(["run", "--label", "docs-site: unit tests", "--max-wait", "0", "--", NODE, "-e", "process.exit(0)"], box.ctx, d.deps));
    await until(() => d.said.length === 1);
    d.signals.emit("SIGTERM");
    assert.equal(await run.result, EXIT.left);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit, line.signal, line.nested]), [["left", 130, "SIGTERM", true]]);
    assert.deepEqual([nestedNotes(box), places(box), readdirSync(join(box.home, "line")), d.signals.eventNames()], [[], [blocker.split("/").at(-1)], [], []]);
});

// ---- a `run` that stands still between starting the job and noting the job's process group in its slot ----

/** A spawn that starts the job and then holds this process still for ms before it hands the child back, as a busy
 *  computer can hold a `run` between the two. */
const lateSpawn = (spawnJob, ms = 300) => (...args) => {
    const child = spawnJob(...args);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    return child;
};

test("run: a run of the queue inside a job is nested in it even when the job's process group reaches its slot late", async () => {
    const box = sandbox({ slots: 1 }), d = makeDeps(box);
    // The inner run is the real command, which reads its settings from the state folder: one slot, held by its parent.
    writeFileSync(join(box.home, "config.json"), JSON.stringify({ slots: 1, maxSlots: 1, pollMs: 60 }));
    d.deps.spawn = lateSpawn(d.deps.spawn);
    const cli = fileURLToPath(new URL("./cli.mjs", import.meta.url));
    const inner = [NODE, cli, "run", "--label", "docs-site: unit tests", "--max-wait", "0.01", "--", NODE, "-e", "process.exit(0)"];
    const ctx = { ...box.ctx, runIn: box.work, jobEnv: { DOTIME_HOME: box.home } };
    const exit = await runCommand(["run", "--label", "docs-site: test suite", "--", ...inner], ctx, d.deps);
    assert.deepEqual(journal(box).map((line) => [line.label, line.outcome, line.exit, line.nested ?? false]), [
        ["docs-site: unit tests", "ran", 0, true], ["docs-site: test suite", "ran", 0, false],
    ], "a run that did not find its parent's slot waits for the one slot and gives up with exit 75");
    assert.equal(exit, 0);
    assert.deepEqual([slots(box), nestedNotes(box), d.signals.eventNames()], [[], [], []]);
});
