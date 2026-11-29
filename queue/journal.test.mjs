import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isolateProcess, tempDir } from "./testkit.mjs";

isolateProcess("journal");
const {
    addWait, append, clockMinutes, cmdString, findStamp, historyWindow, isFailedRun, isStopped, isTickNote, jobEnd,
    lineProject, parseLines, readLines, record, skipStamp, summarize,
} = await import("./journal.mjs");
const commandKeys = await import("./redact.mjs");

const MINUTE = 60_000, START = Date.UTC(2031, 2, 14, 16, 30);
const iso = (minutesLater) => new Date(START + minutesLater * MINUTE).toISOString();
const run = (fields = {}) => JSON.stringify({
    project: "mobile-app", label: "mobile-app: integration suite", cmd: "npm run test:integration", outcome: "ran", exit: 0,
    head: "1a2b3c4d5e6f", clean: true, endedAt: iso(0), runMin: 6.5, ...fields,
});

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

test("cmdString: quotes an argument only when it holds unusual characters", () => {
    assert.equal(cmdString(["pnpm", "run", "test:integration", "--shard=2/4"]), "pnpm run test:integration --shard=2/4");
    assert.equal(cmdString(["sh", "-c", "make lint && make docs"]), 'sh -c "make lint && make docs"');
    assert.equal(cmdString(["grep", "", 'say "hi"']), 'grep "" "say \\"hi\\""');
    assert.equal(cmdString(undefined), "");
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

const folder = { project: "mobile-app", head: "1a2b3c4d5e6f", clean: true };
const when = { tz: "UTC", at: START + 25 * MINUTE };
const stamp = (lines, here = folder, match = "") => findStamp(lines, here, match, when);

test("findStamp: found for a passing clean run on the folder's commit", () => {
    const found = stamp([run()]);
    assert.equal(found.stamp.label, "mobile-app: integration suite");
    assert.equal(
        found.text,
        'stamp: commit 1a2b3c4d, passed 25 min ago by "mobile-app: integration suite", ' +
            'command npm run test:integration, run time 6.5 min, tree clean at start, finished 2031-03-14 16:30 UTC'
    );
});

test("findStamp: the match text narrows runs by label or command, in any letter case", () => {
    const lines = [run(), run({ label: "mobile-app: bundle", cmd: "npm run bundle:ios", exit: 3, endedAt: iso(4) })];
    assert.equal(stamp(lines, folder, "INTEGRATION").stamp.cmd, "npm run test:integration");
    assert.equal(stamp(lines, folder, "test:").stamp.cmd, "npm run test:integration");
    assert.equal(
        stamp(lines, folder, "bundle").text,
        'no stamp: newest clean run failed, "mobile-app: bundle", exit 3, commit 1a2b3c4d, ' +
            'ended 2031-03-14 16:34 UTC'
    );
    assert.equal(stamp(lines, folder, "lint").text, 'no stamp: no finished run on record, project mobile-app, filter "lint"');
});

test("findStamp: explains each reason for not finding one", () => {
    assert.equal(stamp([run()], { ...folder, head: null }).text, "no stamp: this folder is not a git checkout");
    assert.equal(stamp([run()], { ...folder, head: null, clean: null, repository: true }).text, "no stamp: the current branch has no commits yet");
    assert.equal(stamp([run()], { ...folder, clean: null }).text, "no stamp: git status could not be read");
    assert.equal(stamp([run()], { ...folder, clean: false }).text, "no stamp: the working tree has uncommitted changes");
    assert.equal(stamp([run({ project: "shop-api" })]).text, "no stamp: no finished run on record, project mobile-app");
    assert.equal(stamp([], folder).stamp, null);
    assert.equal(
        stamp([run()], { ...folder, head: "d00d1e55aa11" }).text,
        "no stamp: commit differs, folder at d00d1e55, newest run at 1a2b3c4d (ended 2031-03-14 16:30 UTC), " +
            "project mobile-app"
    );
    assert.equal(
        stamp([run({ clean: false }), run({ clean: null })]).text,
        "no stamp: every run at 1a2b3c4d began with uncommitted changes, project mobile-app"
    );
});

test("findStamp: a failure after a pass gives no stamp, a pass after a failure gives one, stops are skipped", () => {
    assert.equal(stamp([run(), run({ exit: 1, endedAt: iso(9) })]).stamp, null);
    assert.equal(stamp([run({ exit: 1 }), run({ endedAt: iso(9) })]).stamp.endedAt, iso(9));
    assert.equal(stamp([run(), run({ outcome: "stopped", exit: 130, endedAt: iso(9) }), run({ exit: 137, endedAt: iso(11) })]).stamp.endedAt, iso(0));
    assert.equal(stamp([run(), run({ outcome: "timed-out", exit: 124, endedAt: iso(9) })]).stamp.endedAt, iso(0));
});

test("historyWindow: whole calendar days in the zone, ending now", () => {
    const now = Date.UTC(2031, 2, 14, 22, 10);
    assert.deepEqual(historyWindow({ days: 1, now, tz: "UTC" }), { from: Date.UTC(2031, 2, 14), to: now, title: "2031-03-14 so far, zone UTC" });
    assert.deepEqual(historyWindow({ days: 3, now, tz: "UTC" }), {
        from: Date.UTC(2031, 2, 12), to: now, title: "2031-03-12 through 2031-03-14 (3 days), zone UTC"
    });
    assert.equal(historyWindow({ days: 0.2, now, tz: "UTC" }).from, Date.UTC(2031, 2, 14));
    // 22:10 UTC is already the next morning in Kolkata.
    assert.equal(historyWindow({ days: 1, now, tz: "Asia/Kolkata" }).title, "2031-03-15 so far, zone Asia/Kolkata");
});

test("historyWindow: a single day runs from its midnight to the next, capped at now", () => {
    const now = Date.UTC(2031, 2, 14, 22, 10);
    assert.deepEqual(historyWindow({ day: "2031-03-11", now, tz: "Asia/Kolkata" }), {
        from: Date.UTC(2031, 2, 10, 18, 30), to: Date.UTC(2031, 2, 11, 18, 30),
        title: "2031-03-11, zone Asia/Kolkata"
    });
    assert.equal(historyWindow({ day: "2031-03-14", now, tz: "UTC" }).to, now);
});

test("clockMinutes: overlapping waits count once, and time with a job running is not blocked time", () => {
    const waits = [[2 * MINUTE, 14 * MINUTE], [6 * MINUTE, 20 * MINUTE], [30 * MINUTE, 33 * MINUTE]], runs = [[0, 9 * MINUTE], [31 * MINUTE, 40 * MINUTE]];
    assert.deepEqual(clockMinutes(waits, runs), { waitWallMin: 21, blockedOnlyMin: 12 });
    assert.deepEqual(clockMinutes(waits), { waitWallMin: 21, blockedOnlyMin: 21 });
    assert.deepEqual(clockMinutes([null, [5, 5]], [null]), { waitWallMin: 0, blockedOnlyMin: 0 });
});

test("summarize: median and p90 waits are nearest-rank percentiles, the same as the run limits use", () => {
    const lines = Array.from({ length: 10 }, (_, i) => run({ queuedAt: iso(i), startedAt: iso(i), endedAt: iso(i + 1), waitMin: i + 1 }));
    const { all } = summarize(lines, START, START + 60 * MINUTE);
    assert.deepEqual([all.waitMedian, all.waitP90], [5, 9]);
    assert.deepEqual([summarize([], START, START + MINUTE).all.waitMedian, summarize([], START, START + MINUTE).all.waitP90], [0, 0]);
});

test("summarize: time grows in step with the journal, also when one project has every line", () => {
    const rows = Array.from({ length: 50_000 }, (_, i) => ({
        project: "mobile-app", label: "mobile-app: lint", outcome: "ran", exit: 0, queuedAt: iso(i / 1000), waitMin: 0
    }));
    const began = performance.now(), { byProject } = summarize(rows, START, START + 60 * MINUTE);
    assert.equal(byProject["mobile-app"].jobs, 50_000);
    assert.ok(performance.now() - began < 1500, "50000 lines took too long");
});

test("summarize: totals per project, most waiting first, inside the time range", () => {
    const lines = [
        run({ queuedAt: iso(0), startedAt: iso(6), endedAt: iso(10), waitMin: 6, waitBy: { slots: 6 }, runMin: 4 }),
        run({ queuedAt: iso(2), startedAt: iso(10), endedAt: iso(11), waitMin: 8, waitBy: { slots: 5, memory: 3 }, runMin: 1, exit: 2 }),
        run({ queuedAt: iso(3), endedAt: iso(3.5), waitMin: 0.5, waitBy: {}, runMin: 0, outcome: "refused", exit: 3 }),
        run({
            project: "docs-site", label: "docs-site: build", queuedAt: iso(1), startedAt: iso(1), endedAt: iso(4),
            waitMin: 0, runMin: 3, outcome: "timed-out", exit: 124
        }),
        run({
            project: "docs-site", label: "docs-site: link check", queuedAt: iso(5), endedAt: iso(7),
            waitMin: 2, waitBy: { slots: 2 }, runMin: 0, outcome: "gave-up", exit: 75
        }),
        run({
            project: "docs-site", label: "docs-site: build", queuedAt: iso(12), startedAt: iso(12), endedAt: iso(13),
            waitMin: 0, runMin: 1, outcome: "stopped", exit: 143
        }),
        run({ queuedAt: iso(-900), startedAt: iso(-900), endedAt: iso(-890), waitMin: 0, runMin: 10 }),
        run({ queuedAt: iso(500), startedAt: iso(500), endedAt: iso(501), waitMin: 0, runMin: 1 }),
    ];
    const { all, byProject } = summarize(lines, START, START + 60 * MINUTE);
    assert.deepEqual(Object.keys(byProject), ["mobile-app", "docs-site"]);
    assert.deepEqual(
        [all.jobs, all.waited, all.waitMinTotal, all.runMinTotal, all.failed, all.stopped, all.timedOut, all.refused, all.gaveUp, all.waitBy],
        [6, 3, 16.5, 9, 1, 1, 1, 1, 1, { slots: 13, memory: 3 }],
    );
    const app = byProject["mobile-app"], docs = byProject["docs-site"];
    assert.deepEqual([app.jobs, app.waitMinTotal, app.waitWallMin, app.blockedOnlyMin, app.waitMedian, app.waitP90], [3, 14.5, 10, 6, 6, 8]);
    assert.deepEqual([docs.jobs, docs.waitWallMin, docs.blockedOnlyMin, docs.gaveUp, docs.timedOut, docs.stopped, docs.failed], [3, 2, 2, 1, 1, 1, 0]);
});

const skippedLine = (fields = {}) => run({
    outcome: "skipped", startedAt: null, runMin: 0, waitMin: 0, stamp: { head: "1a2b3c4d5e6f", endedAt: iso(0), runMin: 6.5 }, ...fields,
});

test("summarize: skipped jobs are counted per project with the run time of the stamps they relied on, and nothing else", () => {
    const lines = [
        run({ queuedAt: iso(0), startedAt: iso(0), endedAt: iso(6.5), runMin: 6.5 }),
        skippedLine({ queuedAt: iso(10), endedAt: iso(10) }),
        skippedLine({ queuedAt: iso(20), endedAt: iso(20) }),
        skippedLine({ project: "docs-site", label: "docs-site: lint", queuedAt: iso(30), endedAt: iso(30), stamp: { runMin: 1.2 } }),
    ];
    const { all, byProject } = summarize(lines, START, START + 60 * MINUTE);
    assert.deepEqual([all.jobs, all.skipped, all.savedMin, all.failed, all.runMinTotal, all.waited], [4, 3, 14.2, 0, 6.5, 0]);
    assert.deepEqual([byProject["mobile-app"].skipped, byProject["mobile-app"].savedMin], [2, 13]);
    assert.deepEqual([byProject["docs-site"].skipped, byProject["docs-site"].savedMin], [1, 1.2]);
});

test("findStamp and skipStamp: a skipped line is never a stamp, and a failure after the pass on the commit voids it", () => {
    const folder = { project: "mobile-app", head: "1a2b3c4d5e6f", clean: true };
    const check = { label: "mobile-app: integration suite", cmd: "npm run test:integration", cwd: "/srv/mobile-app", fp: "c0ffee" };
    const line = (fields = {}) => run({ cwd: check.cwd, fp: check.fp, ...fields });
    const opts = { tz: "UTC", at: START + 60 * MINUTE };
    assert.equal(findStamp([skippedLine()], folder, "", opts).stamp, null);
    assert.equal(skipStamp([skippedLine({ cwd: check.cwd, fp: check.fp })], folder, check, opts), null);
    const pass = line({ endedAt: iso(0) });
    assert.equal(skipStamp([pass, skippedLine({ endedAt: iso(5), cwd: check.cwd, fp: check.fp })], folder, check, opts).endedAt, iso(0));
    assert.equal(skipStamp([pass], folder, { ...check, label: "mobile-app: unit tests" }, opts), null);
    assert.equal(skipStamp([pass], folder, { ...check, cmd: "npm run test:unit" }, opts), null);
    assert.equal(skipStamp([pass], { ...folder, clean: false }, check, opts), null);
    for (const later of [line({ endedAt: iso(9), exit: 1, clean: false }), line({ endedAt: iso(9), outcome: "timed-out", exit: 124 })]) {
        assert.equal(skipStamp([pass, later], folder, check, opts), null, JSON.parse(later).outcome);
    }
    const elsewhere = line({ endedAt: iso(9), exit: 1, head: "9e8d7c6b5a4f" });
    assert.equal(skipStamp([pass, elsewhere], folder, check, opts).endedAt, iso(0), "a failure on another commit");
    const stoppedLater = line({ endedAt: iso(9), outcome: "stopped", exit: 143 });
    assert.equal(skipStamp([pass, stoppedLater], folder, check, opts).endedAt, iso(0), "a stopped run says nothing");
});

test("skipStamp: the stamp must come from the same folder, with the same code fingerprint", () => {
    const folder = { project: "mobile-app", head: "1a2b3c4d5e6f", clean: true };
    const check = { label: "mobile-app: integration suite", cmd: "npm run test:integration", cwd: "/srv/mobile-app/web", fp: "c0ffee" };
    const opts = { tz: "UTC", at: START + 60 * MINUTE };
    const pass = run({ endedAt: iso(0), cwd: check.cwd, fp: check.fp });
    assert.equal(skipStamp([pass], folder, check, opts).endedAt, iso(0));
    assert.equal(skipStamp([pass], folder, { ...check, cwd: "/srv/mobile-app/api" }, opts), null, "another folder");
    assert.equal(skipStamp([pass], folder, { ...check, fp: "beef" }, opts), null, "another fingerprint");
    assert.equal(skipStamp([pass], folder, { ...check, fp: null }, opts), null, "no fingerprint now");
    assert.equal(skipStamp([run({ endedAt: iso(0), cwd: check.cwd })], folder, check, opts), null, "no fingerprint on the pass");
    const failedElsewhere = run({ endedAt: iso(9), exit: 1, cwd: "/srv/mobile-app/api", fp: check.fp });
    assert.equal(skipStamp([pass, failedElsewhere], folder, check, opts).endedAt, iso(0), "a failure in another folder");
});

test("summarize: skipped jobs never waited, so they are left out of the wait median and p90", () => {
    const lines = [4, 6, 8].map((waitMin, i) => run({ queuedAt: iso(i), startedAt: iso(i), endedAt: iso(i + 1), waitMin }));
    for (let i = 0; i < 3; i++) lines.push(skippedLine({ queuedAt: iso(10 + i), endedAt: iso(10 + i) }));
    const { all } = summarize(lines, START, START + 60 * MINUTE);
    assert.deepEqual([all.jobs, all.skipped, all.waitMedian, all.waitP90, all.waitMinTotal], [6, 3, 6, 8, 18]);
});

test("summarize: scheduled runs are counted as jobs and as scheduled; the tick's missed and busy lines only as such", () => {
    const at = "2031-03-14T10:00:00.000Z";
    const base = { v: 1, label: "shop-api: lint", project: "shop-api", queuedAt: at, startedAt: at, endedAt: at, waitMin: 0, runMin: 1 };
    const row = (more) => JSON.stringify({ ...base, ...more });
    const lines = [
        row({ outcome: "ran", exit: 0 }), row({ outcome: "ran", exit: 1, scheduled: "0a1b2c3d" }),
        row({ outcome: "refused", exit: 3, scheduled: "0a1b2c3d", startedAt: null }),
        row({ outcome: "missed", exit: null, scheduled: "0a1b2c3d", missed: 4, startedAt: null, runMin: 0, waitMin: 30 }),
        row({ outcome: "busy", exit: null, scheduled: "0a1b2c3d", startedAt: null, runMin: 0 }),
        JSON.stringify({ v: 1, label: "docs-site: build", queuedAt: at, outcome: "missed", scheduled: "4e5f6a7b", missed: 1 }),
    ];
    const { all, byProject } = summarize(lines);
    assert.deepEqual([all.jobs, all.failed, all.refused, all.scheduled, all.missed, all.busy, all.waitMinTotal], [3, 1, 1, 2, 2, 1, 0]);
    assert.deepEqual([byProject["shop-api"].jobs, byProject["shop-api"].missed, byProject["docs-site"].jobs, byProject["docs-site"].missed], [3, 1, 0, 1]);
    assert.equal(isTickNote({ outcome: "missed" }) && isTickNote({ outcome: "busy" }) && !isTickNote({ outcome: "ran" }), true);
});

test("record and skipStamp: the command is stored with its secrets hidden, and only an equal hash or a plain old line stamps it", () => {
    const { commandKey } = commandKeys;
    const raw = 'npm test "--api-key=k1" --token k2';
    const row = record({ label: "mobile-app: unit tests", cwd: "/srv/mobile-app", queuedAt: START, endedAt: START, outcome: "ran", cmd: raw });
    assert.equal(row.cmd, 'npm test "--api-key=***" --token "***"');
    assert.equal(commandKey(row.cmd), row.cmd, "redacting the stored form again changes nothing");
    assert.equal(record({ label: "x: y", outcome: "lost", cmd: null }).cmd, null);
    const folder = { project: "mobile-app", head: "1a2b3c4d5e6f", clean: true };
    const check = { label: "mobile-app: unit tests", cmd: raw, cwd: "/srv/mobile-app", fp: "c0ffee" };
    const opts = { tz: "UTC", at: START + 60 * MINUTE };
    const line = (cmd, more = {}) => run({ label: check.label, cwd: check.cwd, fp: check.fp, endedAt: iso(0), cmd, ...more });
    // A line without the keyed hash of the command cannot tell two values of a hidden part apart, so it
    // stamps only a command with no hidden part; with the hash on both sides, the hashes decide.
    assert.equal(skipStamp([line(row.cmd)], folder, check, opts), null, "a redacted line without a hash");
    assert.equal(skipStamp([line(raw)], folder, check, opts), null, "a line written before redaction, without a hash");
    const hashed = (cmd, cmdKey) => line(cmd, { cmdKey });
    assert.equal(skipStamp([hashed(row.cmd, "aa11")], folder, { ...check, cmdKey: "aa11" }, opts)?.endedAt, iso(0), "equal hashes");
    assert.equal(skipStamp([hashed(row.cmd, "aa11")], folder, { ...check, cmdKey: "bb22" }, opts), null, "other hashes");
    assert.equal(skipStamp([hashed(row.cmd, "aa11")], folder, check, opts), null, "a job without a hash");
    const plain = { ...check, cmd: "npm test" };
    assert.equal(skipStamp([line("npm test")], folder, { ...plain, cmdKey: "cc33" }, opts)?.endedAt, iso(0), "an old plain line");
    assert.equal(skipStamp([line(row.cmd)], folder, plain, opts), null, "another command");
    const found = findStamp([line(raw)], folder, "k1", opts);
    assert.equal(found.stamp, null, "the hidden value is not found by --match");
    assert.equal(findStamp([line(raw)], folder, "unit", opts).text.includes("k1"), false, "nor printed");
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
