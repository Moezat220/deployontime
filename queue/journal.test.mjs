// The journal's lines: how a job's end and its times are recorded, read back and appended, and which files are
// never read as a journal. Pass stamps are in journal-stamps.test.mjs, the summaries in journal-summary.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./testkit.mjs";
import { iso, MINUTE, START } from "./journal.testkit.mjs";

const { addWait, append, isFailedRun, isStopped, jobEnd, lineProject, parseLines, readLines, record } = await import("./journal.mjs");

test("parseLines: keeps JSON lines and objects, skips anything else", () => {
    assert.deepEqual(parseLines(['{"exit":0}', "", "{half", { exit: 5 }, null, "[]"]), [{ exit: 0 }, { exit: 5 }]);
    assert.deepEqual(parseLines(["null", "7", "[1]", '"s"', "true", '{"exit":1}', [2], 3]), [{ exit: 1 }], "only object rows");
});

test("addWait: adds the time to every gate in the blocks", () => {
    const tally = addWait({}, [{ gate: "slots" }], 4_000);
    addWait(tally, [{ gate: "load" }, { gate: "disk" }], 1_500);
    addWait(tally, [], 9_000);
    assert.deepEqual(addWait(tally, [{ gate: "slots" }, { gate: "load" }], 500), { slots: 4_500, load: 2_000, disk: 1_500 });
});

test("jobEnd: stopped for a stop signal, its exit code, or a signal the queue received", () => {
    assert.deepEqual(jobEnd({ signal: "SIGINT" }), { outcome: "stopped", signal: "SIGINT" });
    assert.deepEqual(jobEnd({ signal: "SIGKILL" }), { outcome: "stopped", signal: "SIGKILL" });
    assert.deepEqual(jobEnd({ code: 143 }), { outcome: "stopped", signal: "SIGTERM" });
    assert.deepEqual(jobEnd({ code: 129 }), { outcome: "stopped", signal: "SIGHUP" });
    assert.deepEqual(jobEnd({ code: 0, received: "SIGTERM" }), { outcome: "stopped", signal: "SIGTERM" });
    assert.deepEqual(jobEnd({ code: 4, received: "SIGINT" }), { outcome: "stopped", signal: "SIGINT" });
});

test("jobEnd: ran for an ordinary exit and for a crash signal", () => {
    for (const end of [{ code: 0 }, { code: 2 }, { code: 127 }, { signal: "SIGABRT" }, { signal: "SIGBUS" }, {}])
        assert.deepEqual(jobEnd(end), { outcome: "ran" });
});

test("isStopped, isFailedRun: a stop is not a failure and a time-out is neither", () => {
    const rows = [
        { outcome: "stopped", exit: 1 }, { outcome: "ran", exit: 130 }, { outcome: "ran", exit: 137 },
        { outcome: "ran", exit: 3 }, { outcome: "ran", exit: 0 }, { outcome: "timed-out", exit: 124 },
        { outcome: "gave-up", exit: 75 }
    ];
    assert.deepEqual(rows.map(isStopped), [true, true, true, false, false, false, false]);
    assert.deepEqual(rows.map(isFailedRun), [false, false, false, true, false, false, false]);
});

test("record: times in minutes with one decimal, and the project key from the label", () => {
    const row = record({
        label: "shop-api: build", project: "storefront", cwd: "/srv/storefront", priority: 1,
        queuedAt: START, startedAt: START + 150_000, endedAt: START + 150_000 + 7.26 * MINUTE,
        outcome: "ran", exit: 0, tally: { slots: 120_000, load: 30_000 }, cmd: "pnpm run build",
        head: "0f0f0f0f0f", clean: false, extra: { kind: "build", limitMin: 30 },
    });
    assert.deepEqual(
        [row.v, row.project, row.projectKey, row.priority, row.waitMin, row.runMin, row.waitBy, row.queuedAt, row.kind, row.limitMin, row.clean],
        [1, "storefront", "shop-api", true, 2.5, 7.3, { slots: 2, load: 0.5 }, iso(0), "build", 30, false],
    );
});

test("record: a job that never started has its whole life as waiting time", () => {
    const row = record({ label: "typecheck", project: "storefront", queuedAt: START, endedAt: START + 12 * MINUTE, outcome: "gave-up", exit: 75 });
    assert.deepEqual([row.waitMin, row.runMin, row.startedAt, row.exit, row.cmd, row.head, row.waitBy], [12, 0, null, 75, null, null, {}]);
});

test("lineProject: the stored key, else worked out from label, project and folder", () => {
    assert.equal(lineProject({ projectKey: "shop-api", label: "docs-site: build" }), "shop-api");
    assert.equal(lineProject({ label: "docs-site: build", project: "storefront" }), "docs-site");
    assert.equal(lineProject({ label: "typecheck", project: "storefront" }), "storefront");
    assert.equal(lineProject({ label: "typecheck", cwd: "/srv/mobile-app" }), "mobile-app");
});

test("append, readLines: lines come back in order, and a missing file is an empty journal", () => {
    const file = join(tempDir("journal"), "nested", "folder", "journal.jsonl");
    assert.deepEqual(readLines(file), []);
    for (const exit of [0, 2, 0]) assert.equal(append({ exit }, file), true);
    assert.deepEqual(readLines(file).map((line) => JSON.parse(line).exit), [0, 2, 0]);
});

test("append: false, without throwing, when the file cannot be written", () => {
    const blocker = join(tempDir("journal"), "plain-file");
    writeFileSync(blocker, "");
    assert.equal(append({ exit: 0 }, join(blocker, "journal.jsonl")), false);
});

/** Runs code (an ES module body) in a child node with a time limit, so a read that waits forever fails the test
 *  instead of stopping it; gives what the code printed. */
function inChild(code) {
    const ran = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 20_000 });
    assert.equal(ran.signal, null, "the read did not wait on the FIFO");
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim();
}
/** A FIFO at a new path in a new folder. */
function fifo(name) {
    const path = join(tempDir(name), "fifo");
    const made = spawnSync("mkfifo", [path]);
    assert.equal(made.status, 0, "mkfifo is there");
    return path;
}

test("readLines: a FIFO or a link in place of the journal gives no lines, and is never waited on", () => {
    const pipe = fifo("journal-fifo");
    const mod = JSON.stringify(new URL("./journal.mjs", import.meta.url).href);
    assert.equal(inChild(`import { readLines } from ${mod}; console.log(readLines(${JSON.stringify(pipe)}).length);`), "0");
    const dir = tempDir("journal-link"), real = join(dir, "elsewhere.jsonl"), link = join(dir, "journal.jsonl");
    writeFileSync(real, "{}\n");
    symlinkSync(real, link);
    assert.deepEqual([readLines(real).length, readLines(link)], [1, []]);
});
