// The journal window: a journal larger than the bytes read at most still refuses and skips, and one that cannot be
// read is said.
import { test } from "node:test";
import assert from "node:assert/strict";
import { REFUSED_EXIT } from "./exit-codes.mjs";
import { appendFileSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { countingJob, journal, MINUTE, outcomes, runAt, sandbox, skippedText } from "./run.testkit.mjs";

const { EXIT } = await import("./run.mjs");

// ---- the journal window ----

/** Old lines for a journal, all ended `days` days before now: n of them, about 600 bytes each. */
function oldLines(n, days = 60) {
    const endedAt = new Date(Date.now() - days * 24 * 60 * MINUTE).toISOString();
    const row = (i) => ({ label: `docs-site: build ${i}`, projectKey: "docs-site", outcome: "ran", exit: 0, runMin: 2, kind: "build",
        cmd: `pnpm run build -- --part ${i} ${"x".repeat(440)}`, queuedAt: endedAt, startedAt: endedAt, endedAt });
    return Array.from({ length: n }, (_, i) => `${JSON.stringify(row(i))}\n`).join("");
}
/** The fs option of readWindow that counts the bytes of each read of the journal, and the counts. */
function countedReads() {
    const reads = [];
    let current = null;
    const fs = {
        openSync: (...args) => { const fd = openSync(...args); current = { bytes: 0 }; reads.push(current); return fd; },
        readSync: (...args) => { const n = readSync(...args); current.bytes += n; return n; },
    };
    return { reads, fs };
}

test("run: with a journal larger than the bytes read at most, the third failure is still refused and a pass still skips", async () => {
    const box = sandbox(), job = countingJob(), counted = countedReads(), cap = 64 * 1024;
    writeFileSync(box.ctx.files.journal, oldLines(1000));
    assert.ok(statSync(box.ctx.files.journal).size > 8 * cap, "the journal is far above the cap");
    box.ctx.journalRead = { maxBytes: cap, chunk: 4096, fs: counted.fs };
    const failing = job.args("shop-api: unit tests", { flags: ["--no-skip"] });
    job.failWith(5);
    for (const attempt of [1, 2]) assert.equal((await runAt(box, failing)).code, 5, `attempt ${attempt}`);
    const refused = await runAt(box, failing);
    assert.equal(refused.code, EXIT.refused);
    assert.match(refused.said.at(-1), new RegExp(String.raw`^refused: exit ${REFUSED_EXIT}; same check failed twice on unchanged code: `));
    job.failWith(0);
    const lint = job.args("shop-api: lint", { tail: "lint" });
    assert.equal((await runAt(box, lint)).code, 0);
    const skipped = await runAt(box, lint);
    assert.deepEqual([skipped.code, skipped.said], [0, [skippedText("shop-api: lint")]]);
    assert.equal(job.runs(), 3);
    assert.equal(counted.reads.length >= 5, true, "each run read its window through the reader");
    for (const read of counted.reads) assert.ok(read.bytes > 0 && read.bytes <= 3 * 4096, `read ${read.bytes} bytes`);
});

test("run: a command with a key, over a journal larger than the read cap, is refused and skipped by its cmdKey, and its key is kept nowhere", async () => {
    const box = sandbox(), job = countingJob(), cap = 64 * 1024;
    // Made-up keys, new on every run, so no real-looking key is ever written down.
    const [key, otherKey, lintKey] = [0, 1, 2].map(() => `fake${randomBytes(9).toString("hex")}`);
    writeFileSync(box.ctx.files.journal, oldLines(1000));
    assert.ok(statSync(box.ctx.files.journal).size > 8 * cap, "the journal is far above the cap");
    box.ctx.journalRead = { maxBytes: cap, chunk: 4096 };
    const withKey = (label, value, flags) => [...job.args(label, { flags }), "--token", value];
    job.failWith(5);
    for (const attempt of [1, 2]) assert.equal((await runAt(box, withKey("shop-api: unit tests", key, ["--no-skip"]))).code, 5, `attempt ${attempt}`);
    const refused = await runAt(box, withKey("shop-api: unit tests", key, ["--no-skip"]));
    assert.equal(refused.code, EXIT.refused);
    assert.match(refused.said.at(-1), new RegExp(String.raw`^refused: exit ${REFUSED_EXIT}; same check failed twice on unchanged code: `));
    // The same redacted line with another hidden value is another command: it runs.
    assert.equal((await runAt(box, withKey("shop-api: unit tests", otherKey, ["--no-skip"]))).code, 5);
    job.failWith(0);
    assert.equal((await runAt(box, withKey("shop-api: lint", lintKey))).code, 0);
    const skipped = await runAt(box, withKey("shop-api: lint", lintKey));
    assert.deepEqual([skipped.code, skipped.said], [0, [skippedText("shop-api: lint")]]);
    const notSkipped = await runAt(box, withKey("shop-api: lint", key));
    assert.equal(notSkipped.code, 0);
    assert.doesNotMatch(notSkipped.said.join("\n"), /skipped:/, "a pass with another hidden value is no stamp");
    assert.equal(job.runs(), 5);
    const mine = journal(box).filter((row) => row.label.startsWith("shop-api"));
    assert.deepEqual(mine.map((row) => row.cmd.endsWith("--token \"***\"")), mine.map(() => true), "the journal keeps the redacted command");
    assert.equal(new Set(mine.filter((row) => row.outcome === "ran").map((row) => row.cmdKey)).size, 3, "one cmdKey per raw command: key, otherKey, lintKey");
    for (const name of readdirSync(box.home, { recursive: true })) {
        const file = join(box.home, name);
        if (!statSync(file).isFile()) continue;
        const text = readFileSync(file, "latin1");
        for (const value of [key, otherKey, lintKey]) assert.equal(text.includes(value), false, `${name} holds a key`);
    }
});

test("run: a journal that cannot be read gives one warning line, says the fail-stop was not judged, and skips nothing", async () => {
    const box = sandbox(), job = countingJob(), label = "shop-api: unit tests";
    assert.equal((await runAt(box, job.args(label))).code, 0);
    const denied = () => { throw Object.assign(new Error("permission denied"), { code: "EACCES" }); };
    box.ctx.journalRead = { fs: { openSync: denied } };
    const again = await runAt(box, job.args(label));
    assert.equal(again.code, 0);
    assert.deepEqual(again.said, [`journal: ${box.ctx.files.journal} cannot be read (EACCES); no run is skipped on a pass stamp, and `
        + "the repeated-failure stop could not be judged; hint: check the file, or move it away to start a new one"]);
    assert.deepEqual([job.runs(), outcomes(box)], [2, ["ran", "ran"]], "the check ran again, with no pass stamp");
});

test("run: a window larger than the bytes read at most is said, runs with no pass stamp, and judges the fail-stop when covered", async () => {
    const box = sandbox(), job = countingJob(), label = "shop-api: unit tests";
    assert.equal((await runAt(box, job.args(label))).code, 0);
    // Lines of the last hour, after the pass: more than the cap, yet inside the fail-stop window.
    const lastHour = oldLines(40, 0).replaceAll("docs-site", "blog");
    appendFileSync(box.ctx.files.journal, lastHour);
    box.ctx.journalRead = { maxBytes: 8 * 1024 };
    const notJudged = await runAt(box, job.args(label));
    assert.equal(notJudged.code, 0);
    assert.equal(notJudged.said.length, 1);
    assert.match(notJudged.said[0], new RegExp("^journal: .* holds more in the window than the 8192 bytes read at most; "
        + "only its newest lines were read, back to .*; no run is skipped on a pass stamp, and the repeated-failure stop could "
        + "not be judged; hint: "));
    // Rows read back past the fail-stop window judge it: only the skip is left out.
    box.ctx.settings = { ...box.ctx.settings, limits: { ...box.ctx.settings.limits, failWindowHours: 0.001 } };
    const judged = await runAt(box, job.args(label, { tail: "again" }), { now: () => Date.now() + 10 * MINUTE });
    assert.match(judged.said[0], /; no run is skipped on a pass stamp; hint: /);
    assert.deepEqual([job.runs(), outcomes(box).slice(-2)], [3, ["ran", "ran"]], "both ran, with no pass stamp");
});
