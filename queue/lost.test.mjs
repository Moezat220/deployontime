// Runs cut off by a restart or a dead queue process, driven in this process with slot files written by hand: the
// claim and the one lost line, and why a lost line counts as no failure anywhere.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { home, iso, putSlot, rowsOf, T0 } from "./lost.testkit.mjs";

const { claimBase, claimPending, finishAbandoned, freeBroken, isLost, lostRow, recordLost, rerunOfEnv } = await import("./lost.mjs");
const { snapshot } = await import("./slots.mjs");
const { DEFAULTS } = await import("./settings.mjs");
const { failStop } = await import("./failstop.mjs");
const { flakyChecks } = await import("./flaky.mjs");
const { kindStats } = await import("./limits.mjs");
const { skipStamp, summarize } = await import("./journal.mjs");
const { reasonsLines, reasonsReport } = await import("./reasons.mjs");
const { historyRow } = await import("./cli.mjs");

test("recordLost: a started run whose holder is gone gets one lost line with what its slot knew, and its slot goes", () => {
    const files = home();
    const { file, entry } = putSlot(files, 0, 4242, { more: { isolate: { id: "0a1b2c3d", path: "/srv/wt/0a1b2c3d", branch: "dotime/0a1b2c3d" } } });
    const row = recordLost(file, entry, files, T0 + 60_000);
    assert.equal(existsSync(file), false);
    assert.deepEqual(rowsOf(files.journal), [row]);
    assert.deepEqual(
        [row.outcome, row.exit, row.label, row.project, row.cwd, row.cmd, row.head, row.clean, row.pid, row.kind],
        ["lost", null, "shop-api: unit tests", "shop-api", "/srv/shop-api", "npm test", "ab12cd34ef", true, 4242, "test"],
    );
    assert.deepEqual([row.queuedAt, row.startedAt, row.endedAt, row.runMin], [iso(T0), iso(T0 + 2000), iso(T0 + 60_000), 1]);
    assert.deepEqual(row.reason, { class: "lost", source: "slot" });
    assert.deepEqual(row.isolate, { id: "0a1b2c3d", path: "/srv/wt/0a1b2c3d", branch: "dotime/0a1b2c3d" }, "the kept worktree is named");
    assert.equal(recordLost(file, entry, files, T0 + 61_000), null, "a second claim finds nothing");
    assert.equal(rowsOf(files.journal).length, 1);
    assert.deepEqual(readdirSync(files.lost), [], "no claim is left behind");
});

test("recordLost: no line for a holder that never started, nor for a run that has its own line already", () => {
    const files = home();
    const waiting = putSlot(files, 0, 4243, { started: false });
    assert.equal(recordLost(waiting.file, waiting.entry, files, T0 + 60_000), null);
    const ended = putSlot(files, 1, 4244);
    writeFileSync(files.journal, `${JSON.stringify({ pid: 4244, startedAt: iso(T0 + 2000), outcome: "ran", exit: 0 })}\n`);
    assert.equal(recordLost(ended.file, ended.entry, files, T0 + 60_000), null, "the run wrote its line and died before it freed its slot");
    assert.equal(rowsOf(files.journal).length, 1);
});

test("recordLost: a slot taken again by a newer holder between the read and the claim is left to it", () => {
    const files = home();
    const old = putSlot(files, 0, 4245);
    const newer = putSlot(files, 0, 4246);
    assert.equal(recordLost(old.file, old.entry, files, T0 + 60_000), null);
    assert.deepEqual(JSON.parse(readFileSync(newer.file, "utf8")), newer.entry);
    assert.deepEqual(rowsOf(files.journal), []);
});

test("finishAbandoned: a claim left by a claimer that died is finished once it is a minute old, and never twice", () => {
    const files = home();
    const { file } = putSlot(files, 0, 4247);
    mkdirSync(files.lost, { recursive: true });
    const claim = join(files.lost, `${claimBase(JSON.parse(readFileSync(file, "utf8")))}.claim`);
    renameSync(file, claim);
    assert.equal(claimPending(files, 4247), true);
    assert.deepEqual(finishAbandoned(files, Date.now()), [], "a young claim is a claimer still at work");
    const rows = finishAbandoned(files, Date.now() + 61_000);
    assert.deepEqual(rows.map((r) => [r.outcome, r.pid]), [["lost", 4247]]);
    assert.equal(claimPending(files, 4247), false);
    assert.deepEqual(finishAbandoned(files, Date.now() + 120_000), []);
    assert.equal(rowsOf(files.journal).length, 1);
});

test("recordLost: a claimer paused just before its line keeps its claim; a finisher never takes a done claim over", () => {
    const files = home();
    const { file, entry } = putSlot(files, 0, 4248);
    let taken = null;
    const row = recordLost(file, entry, files, T0 + 60_000, { beforeAppend: () => { taken = finishAbandoned(files, Date.now() + 61_000); } });
    assert.deepEqual(taken, [], "the claim was done already, so the finisher left it");
    assert.deepEqual(rowsOf(files.journal), [row]);
    assert.deepEqual(readdirSync(files.lost), []);
});

test("recordLost: a line that could not be written keeps the claim, and the next finder writes it", () => {
    const files = home();
    const { file, entry } = putSlot(files, 0, 4249);
    mkdirSync(files.journal);
    assert.equal(recordLost(file, entry, files, T0 + 60_000), null);
    assert.equal(existsSync(file), false, "the slot is free");
    assert.equal(claimPending(files, 4249), true, "the claim is kept");
    renameSync(files.journal, `${files.journal}.not`);
    const rows = finishAbandoned(files, Date.now() + 61_000);
    assert.deepEqual(rows.map((r) => [r.outcome, r.pid]), [["lost", 4249]]);
    assert.deepEqual(rowsOf(files.journal), rows);
    assert.deepEqual(readdirSync(files.lost), []);
});

test("recordLost: a finder with an old reading of a slot leaves the newer holder's file where it is, the same file", () => {
    const files = home();
    const dead = putSlot(files, 0, 4250);
    assert.equal(recordLost(dead.file, dead.entry, files, T0 + 60_000)?.outcome, "lost");
    const live = putSlot(files, 0, 4251);
    const before = statSync(live.file).ino;
    assert.equal(recordLost(dead.file, dead.entry, files, T0 + 61_000), null);
    assert.equal(statSync(live.file).ino, before);
    assert.deepEqual(readdirSync(files.lost), []);
    assert.equal(rowsOf(files.journal).length, 1);
});

test("freeBroken: a slot file that cannot be read goes only once it is old; a young or readable one stays", () => {
    const files = home();
    mkdirSync(files.slots, { recursive: true });
    const slot = join(files.slots, "slot-0.json");
    writeFileSync(slot, "{ cut");
    snapshot({ dirs: files, prune: true });
    assert.equal(existsSync(slot), true, "a young file may be a holder's that was just taken");
    const old = (Date.now() - 120_000) / 1000;
    utimesSync(slot, old, old);
    snapshot({ dirs: files, prune: true });
    assert.equal(existsSync(slot), false);
    writeFileSync(slot, JSON.stringify({ pid: process.pid, label: "shop-api: unit tests", at: 1 }));
    utimesSync(slot, old, old);
    freeBroken(slot, files.lost);
    assert.equal(existsSync(slot), true, "a file that reads whole now is a holder's");
    assert.deepEqual(readdirSync(files.lost), []);
});

test("lost lines are no failure: the repeated-failure stop, the flaky flag, run limits and pass stamps never count them", () => {
    const check = { label: "shop-api: unit tests", cmd: "npm test", project: "shop-api", cwd: "/srv/shop-api", head: "ab12cd34ef" };
    const draft = (n) => ({
        label: check.label, project: "shop-api", cwd: check.cwd, priority: false, queuedAt: T0 + n * 60_000,
        startedAt: T0 + n * 60_000, cmd: check.cmd, head: check.head, clean: true, extra: { pid: 100 + n, kind: "test", fp: "f00d" },
    });
    const lost = [1, 2, 3].map((n) => JSON.stringify(lostRow(draft(n), T0 + n * 60_000 + 30_000, "slot")));
    const at = T0 + 10 * 60_000;
    assert.equal(failStop(lost, { ...check, fingerprint: "f00d", at }, DEFAULTS.limits, "UTC").refuse, false);
    assert.deepEqual(flakyChecks(lost, { now: at }), []);
    assert.equal(kindStats(lost, { project: "shop-api", kind: "test", now: at, windowDays: 30 }).n ?? 0, 0);
    const pass = JSON.stringify({ ...lostRow(draft(0), T0 + 30_000, "slot"), outcome: "ran", exit: 0, reason: undefined });
    const folder = { project: "shop-api", head: check.head, clean: true };
    const job = { label: check.label, cmd: check.cmd, cwd: check.cwd, fp: "f00d" };
    assert.notEqual(skipStamp([pass, ...lost], folder, job, { tz: "UTC", at }), null, "a lost run after a pass takes no stamp away");
    assert.equal(skipStamp(lost, folder, job, { tz: "UTC", at }), null, "and gives none");
    assert.equal(isLost(JSON.parse(lost[0])), true);
});

test("history counts lost runs, and reasons gives them a line of their own outside every class", () => {
    const draft = { label: "shop-api: unit tests", project: "shop-api", cwd: "/srv/shop-api", queuedAt: T0, startedAt: T0, extra: { pid: 9 } };
    const lines = [JSON.stringify(lostRow(draft, T0 + 60_000, "slot")), JSON.stringify(lostRow({ ...draft, extra: { pid: 10 } }, T0 + 90_000, "tick"))];
    const { all } = summarize(lines, T0 - 1, T0 + 120_000);
    assert.deepEqual([all.jobs, all.lost, all.failed], [2, 2, 0]);
    assert.match(historyRow("all projects", all), /^all projects: jobs 2, failed 0, stopped 0, timed out 0, refused 0, gave up 0, lost 2, flaky 0/);
    const report = reasonsReport(lines, { now: T0 + 120_000 });
    assert.deepEqual([report.lost, report.classes, report.total.failures], [2, [], 0]);
    assert.deepEqual(reasonsLines(report), ["reasons: no failures in 7 days", "lost: 2 runs cut off by a restart or a dead queue process"]);
    assert.deepEqual(reasonsLines(reasonsReport([], { now: T0 })), ["reasons: no failures in 7 days"]);
});

test("rerunOfEnv: only a job id counts", () => {
    assert.equal(rerunOfEnv({ DOTIME_RERUN_OF: "ab".repeat(12) }), "ab".repeat(12));
    assert.equal(rerunOfEnv({ DOTIME_RERUN_OF: "../x" }), null);
    assert.equal(rerunOfEnv({}), null);
});

test("finishAbandoned: a stale claim named after a dead run but holding another holder's entry is removed, never journalled", () => {
    const files = home();
    const { file } = putSlot(files, 0, 4247);
    mkdirSync(files.lost, { recursive: true });
    const claim = join(files.lost, "9999-slot-0-1-ffff.claim");
    renameSync(file, claim);
    assert.deepEqual(finishAbandoned(files, Date.now() + 61_000), []);
    assert.deepEqual(readdirSync(files.lost), []);
    assert.deepEqual(rowsOf(files.journal), []);
});
