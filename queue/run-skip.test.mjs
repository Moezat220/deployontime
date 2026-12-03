// Skipping a check that already passed on the same clean commit: when it is skipped, when it runs, --no-skip, and
// what a skipped line never counts as.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./testkit.mjs";
import {
    countingJob, fullPlacesBox, HEAD, journal, MINUTE, nestedBox, nestedNotes, NODE, OTHER_HEAD, outcomes, places, runAt,
    sandbox, skippedText, slots,
} from "./run.testkit.mjs";

const { EXIT } = await import("./run.mjs");
const { takePlace, takeSlot } = await import("./slots.mjs");
const { placeKey } = await import("./nested.mjs");

test("run: a test check that passed on this clean commit is skipped: exit 0 at once, no slot, no run, one skipped line", async () => {
    const box = sandbox({ slots: 1 }), job = countingJob(), label = "shop-api: unit tests";
    assert.equal((await runAt(box, job.args(label))).code, 0);
    // With the only slot taken, a job that waited for one would give up with exit 75.
    takeSlot(process.pid, "docs-site: build", 1, {}, box.ctx.files);
    const again = await runAt(box, job.args(label, { flags: ["--max-wait", "0.01"] }), { now: () => Date.now() + 7 * MINUTE });
    assert.equal(again.code, 0);
    assert.deepEqual(again.said, [skippedText(label, 7)]);
    assert.equal(job.runs(), 1, "the job ran once");
    const [passed, skipped] = journal(box);
    assert.deepEqual(
        [skipped.outcome, skipped.exit, skipped.label, skipped.cmd, skipped.head, skipped.clean, skipped.kind, skipped.startedAt, skipped.runMin],
        ["skipped", 0, label, passed.cmd, HEAD, true, "test", null, 0],
    );
    assert.deepEqual(skipped.stamp, { head: HEAD, endedAt: passed.endedAt, runMin: passed.runMin }, "the stamp it relied on");
    assert.deepEqual(skipped.waitBy, {});
    assert.deepEqual([slots(box).map((slot) => slot.pid), readdirSync(join(box.home, "line")), again.signals.eventNames()], [[process.pid], [], []]);
});

test("run: no skip with uncommitted changes, on another commit, without a git answer, or for another label or command", async () => {
    for (const [what, label, options, tail] of [
        ["uncommitted changes", "shop-api: unit tests", { clean: false }, null],
        ["another commit", "shop-api: unit tests", { head: OTHER_HEAD }, null],
        ["no git answer", "shop-api: unit tests", { head: null, clean: null }, null],
        ["another label", "shop-api: api tests", {}, null],
        ["another command", "shop-api: unit tests", {}, "--verbose"],
    ]) {
        const box = sandbox(), job = countingJob();
        assert.equal((await runAt(box, job.args("shop-api: unit tests"))).code, 0, what);
        const other = await runAt(box, job.args(label, { tail }), options);
        assert.deepEqual([other.code, other.said, job.runs()], [0, [], 2], what);
        // The first check itself, on its clean commit, is still skipped.
        assert.deepEqual((await runAt(box, job.args("shop-api: unit tests"))).said, [skippedText("shop-api: unit tests")], what);
        assert.deepEqual([outcomes(box), job.runs()], [["ran", "ran", "skipped"], 2], what);
    }
});

test("run: no skip once a file the command names has changed outside git, as the code fingerprint shows", async () => {
    const box = sandbox(), job = countingJob(), label = "shop-api: lint";
    assert.equal((await runAt(box, job.args(label))).code, 0);
    const script = job.args(label).at(-1);
    writeFileSync(script, `${readFileSync(script, "utf8")}// edited\n`);
    const edited = await runAt(box, job.args(label));
    assert.deepEqual([edited.code, edited.said, job.runs()], [0, [], 2]);
    assert.notEqual(journal(box)[1].fp, journal(box)[0].fp);
    // The edited script has passed now, and is skipped on that pass.
    assert.deepEqual((await runAt(box, job.args(label))).said, [skippedText(label)]);
    assert.deepEqual(outcomes(box), ["ran", "ran", "skipped"]);
});

test("run: a test job whose label or command also names a build or a deploy is skipped only with --kind test or lint", async () => {
    for (const [label, flags, tail, second] of [
        ["shop-api: build and test", [], null, "ran"],
        ["shop-api: unit tests", [], "--build", "ran"],
        ["shop-api: tests then deploy-preview", ["--kind", "test"], null, "skipped"],
        ["shop-api: build and test", ["--kind", "test"], null, "skipped"],
        ["shop-api: unit tests", ["--kind", "lint"], "--build", "skipped"],
    ]) {
        const box = sandbox(), job = countingJob(), what = `${label} ${flags.join(" ")} ${tail ?? ""}`;
        for (let i = 0; i < 2; i++) assert.equal((await runAt(box, job.args(label, { flags, tail }))).code, 0, what);
        assert.deepEqual(outcomes(box), ["ran", second], what);
        assert.equal(journal(box)[0].kind, flags[1] ?? "test", what);
    }
});

test("run: --no-skip on a job reaches the runs nested in it, at any depth, and only a nested run heeds the marker", async () => {
    const box = nestedBox(), job = countingJob(), label = "docs-site: unit tests", seen = join(box.work, "marker");
    const handedOn = ["run", "--label", label, "--", NODE, "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(seen)}, process.env.DOTIME_NO_SKIP ?? "none")`];
    assert.equal((await runAt(box, job.args(label), { nested: true })).code, 0);
    assert.deepEqual((await runAt(box, job.args(label), { nested: true })).said, [skippedText(label)]);
    const marked = await runAt(box, job.args(label), { env: { DOTIME_JOB: "slot-0", DOTIME_NO_SKIP: "1" } });
    assert.deepEqual([marked.code, job.runs(), outcomes(box).at(-1)], [0, 2, "ran"], "a nested run inside a --no-skip job runs");
    // Such a nested run hands the marker on to its own job, for the runs nested one level deeper.
    assert.equal((await runAt(box, handedOn, { env: { DOTIME_JOB: "slot-0", DOTIME_NO_SKIP: "1" } })).code, 0);
    assert.equal(readFileSync(seen, "utf8"), "1");
    // Outside a job the variable means nothing, and the check is skipped as usual.
    const outside = sandbox(), plain = countingJob();
    assert.equal((await runAt(outside, plain.args(label))).code, 0);
    assert.deepEqual((await runAt(outside, plain.args(label), { env: { DOTIME_NO_SKIP: "1" } })).said, [skippedText(label)]);
});

test("run: a job gets DOTIME_NO_SKIP only from its own --no-skip, never from the environment of the queue process", async () => {
    const box = sandbox(), seen = join(box.work, "marker");
    const job = (...flags) => ["run", "--label", "docs-site: test suite", ...flags, "--", NODE, "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(seen)}, process.env.DOTIME_NO_SKIP ?? "none")`];
    assert.equal((await runAt(box, job("--no-skip"))).code, 0);
    assert.equal(readFileSync(seen, "utf8"), "1");
    process.env.DOTIME_NO_SKIP = "1";
    try {
        assert.equal((await runAt(box, job(), { head: null, clean: null })).code, 0);
    } finally { delete process.env.DOTIME_NO_SKIP; }
    assert.equal(readFileSync(seen, "utf8"), "none");
});

test("run: only test and lint jobs are skipped, by the kind given with --kind when there is one", async () => {
    for (const [label, flags, second] of [
        ["shop-api: build", [], "ran"],
        ["shop-api: deploy to staging", [], "ran"],
        ["shop-api: refresh fixtures", [], "ran"],
        ["shop-api: unit tests", ["--kind", "build"], "ran"],
        ["shop-api: refresh fixtures", ["--kind", "lint"], "skipped"],
        ["shop-api: lint", [], "skipped"],
        ["shop-api: unit tests", [], "skipped"],
    ]) {
        const box = sandbox(), job = countingJob();
        for (let i = 0; i < 2; i++) assert.equal((await runAt(box, job.args(label, { flags }))).code, 0, label);
        assert.deepEqual(outcomes(box), ["ran", second], `${label} ${flags.join(" ")}`);
        assert.equal(job.runs(), second === "ran" ? 2 : 1, label);
    }
});

test("run: no skip after a failed run, while the newest failure on the commit comes after the pass", async () => {
    const box = sandbox(), job = countingJob(), label = "shop-api: unit tests";
    job.failWith(1);
    assert.equal((await runAt(box, job.args(label))).code, 1);
    job.failWith(0);
    assert.equal((await runAt(box, job.args(label))).code, 0, "a run that failed before is no stamp");
    assert.deepEqual((await runAt(box, job.args(label))).said, [skippedText(label)]);
    // A failure on the same commit after the pass, here with uncommitted changes, takes the stamp away.
    job.failWith(1);
    assert.equal((await runAt(box, job.args(label), { clean: false })).code, 1);
    job.failWith(0);
    const after = await runAt(box, job.args(label));
    assert.deepEqual([after.code, after.said], [0, []]);
    assert.deepEqual([outcomes(box), job.runs()], [["ran", "ran", "skipped", "ran", "ran"], 4]);
});

test("run: a run of the check that could not start takes the stamp away, so the next run runs", async () => {
    const box = sandbox(), dir = tempDir("run-tool"), tool = join(dir, "check-tool"), runs = join(dir, "runs");
    const body = `#!/bin/sh\necho x >> ${JSON.stringify(runs)}\n`;
    const install = () => { writeFileSync(tool, body); chmodSync(tool, 0o755); };
    const args = ["run", "--label", "shop-api: unit tests", "--", tool];
    install();
    assert.equal((await runAt(box, args)).code, 0);
    assert.deepEqual((await runAt(box, args)).said, [skippedText("shop-api: unit tests")]);
    rmSync(tool);
    assert.equal((await runAt(box, args)).code, EXIT.noStart);
    install();
    const after = await runAt(box, args);
    assert.deepEqual([after.code, after.said], [0, []]);
    assert.deepEqual(outcomes(box), ["ran", "skipped", "could-not-start", "ran"]);
    assert.equal(readFileSync(runs, "utf8"), "x\nx\n");
});

test("run: --no-skip runs a check that already passed, and a failure it finds takes the stamp away", async () => {
    const box = sandbox(), job = countingJob(), label = "shop-api: lint";
    assert.equal((await runAt(box, job.args(label))).code, 0);
    const forced = await runAt(box, job.args(label, { flags: ["--no-skip"] }));
    assert.deepEqual([forced.code, forced.said, job.runs()], [0, [], 2]);
    assert.deepEqual((await runAt(box, job.args(label))).said, [skippedText(label)]);
    assert.equal(journal(box)[2].stamp.endedAt, journal(box)[1].endedAt, "the newest pass is the stamp");
    job.failWith(2);
    assert.equal((await runAt(box, job.args(label, { flags: ["--no-skip"] }))).code, 2);
    job.failWith(0);
    assert.deepEqual((await runAt(box, job.args(label))).said, []);
    assert.deepEqual([outcomes(box), job.runs()], [["ran", "ran", "skipped", "ran", "ran"], 4]);
});

test("run: a skipped line is never a stamp, never a learned-limit sample and never a pass for the repeated-failure stop", async () => {
    const { kindStats, stemStats } = await import("./limits.mjs");
    const box = sandbox(), job = countingJob(), label = "shop-api: unit tests";
    for (let i = 0; i < 6; i++) assert.equal((await runAt(box, job.args(label))).code, 0);
    assert.deepEqual([outcomes(box), job.runs()], [["ran", "skipped", "skipped", "skipped", "skipped", "skipped"], 1]);
    const rows = journal(box), window = { project: rows[0].projectKey, now: Date.now(), windowDays: 30 };
    assert.deepEqual([kindStats(rows, { ...window, kind: "test" }).n, stemStats(rows, { ...window, stem: rows[0].stem }).n], [1, 1]);
    // Without the passing run, the skipped lines alone vouch for nothing.
    writeFileSync(box.ctx.files.journal, readFileSync(box.ctx.files.journal, "utf8").split("\n").slice(1).join("\n"));
    assert.deepEqual((await runAt(box, job.args(label))).said, []);
    assert.equal(job.runs(), 2);

    // Two failures on another commit, with a skip on the passed commit between them, are still two in a row.
    const stop = sandbox(), check = countingJob();
    assert.equal((await runAt(stop, check.args(label))).code, 0);
    check.failWith(4);
    assert.equal((await runAt(stop, check.args(label), { head: OTHER_HEAD })).code, 4);
    assert.deepEqual((await runAt(stop, check.args(label))).said, [skippedText(label)]);
    assert.equal((await runAt(stop, check.args(label), { head: OTHER_HEAD })).code, 4);
    assert.equal((await runAt(stop, check.args(label), { head: OTHER_HEAD })).code, EXIT.refused);
    assert.deepEqual(outcomes(stop), ["ran", "ran", "skipped", "ran", "refused"]);
});

test("run: a nested run is skipped by the same rules, without waiting for a place, and journalled as nested", async () => {
    const { box, blocker } = fullPlacesBox(), job = countingJob(), label = "docs-site: unit tests";
    rmSync(blocker);
    const first = await runAt(box, job.args(label), { nested: true });
    assert.equal(first.code, 0);
    assert.equal(first.said[0].startsWith('nested: inside "docs-site: test suite"'), true, first.said[0]);
    // With the one place under the parent taken again, a nested run that did not skip would give up with exit 75.
    const [slotName] = readdirSync(join(box.home, "slots")), slot = join(box.home, "slots", slotName);
    const key = placeKey({ file: slot, born: JSON.parse(readFileSync(slot, "utf8")).born });
    const held = takePlace(process.ppid, "docs-site: lint", key, 1, box.ctx.files);
    assert.equal(typeof held, "string");
    const again = await runAt(box, job.args(label, { flags: ["--max-wait", "0.01"] }), { nested: true });
    assert.deepEqual([again.code, again.said, job.runs()], [0, [skippedText(label)], 1]);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.nested]), [["ran", true], ["skipped", true]]);
    assert.deepEqual([nestedNotes(box), places(box), again.signals.eventNames()], [[], [held.split("/").at(-1)], []]);
    rmSync(held);
    const dirty = await runAt(box, job.args(label), { nested: true, clean: false });
    assert.deepEqual([dirty.code, job.runs(), outcomes(box).at(-1)], [0, 2, "ran"], "a nested run with changes runs");
});
