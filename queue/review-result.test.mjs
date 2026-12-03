// A result that is the job's own: the summary the review job writes, which fields count, and what is not checked
// when a summary is planted, missing or cannot be worked out.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { tempDir, track } from "./testkit.mjs";
import { calls, head, journal, review, reviewJob, sandbox, verdictFolders } from "./review.testkit.mjs";

const reviewRun = await import("./review-run.mjs");

// ---- a result that is not the job's own ----

test("review: a job that ends with 1 and no result of its own is journalled as 4, not checked, and never trips the repeated-failure stop", async () => {
    const box = sandbox({ plan: { write: { verdict: "fail" }, killParent: "SIGUSR2" } });
    for (let i = 0; i < 3; i++) {
        const ran = await review(box);
        assert.equal(ran.code, 4, ran.stderr);
        assert.match(ran.stderr, /review: not checked: exit 4; the review job ended with exit 1 and left no result of its own/);
    }
    assert.equal(calls(box).length, 3, "no run was refused");
    for (const row of journal(box)) {
        assert.equal(row.outcome, "ran");
        assert.equal(row.exit, 4);
        assert.deepEqual(row.reason, { class: "not-checked" });
        assert.equal(row.review.verdict, "not-checked");
    }
    assert.deepEqual(verdictFolders(box), []);
});

test("journalFields: a result counts only with the job's own summary, for the commit of the journal line", async () => {
    const { journalFields } = await import("./review.mjs");
    const sha = "a".repeat(40), other = "b".repeat(40);
    const facts = { commit: sha, base: null, failOn: "high" };
    const review = { verdict: "pass", critical: 0, high: 0, medium: 0, low: 0, commit: sha, base: null, failOn: "high" };
    const pass = { exit: 0, review };
    assert.deepEqual(journalFields(pass, { exit: 0, outcome: "ran", head: sha }, facts), { review });
    const failing = { exit: 1, review: { ...review, verdict: "fail", high: 1 } };
    assert.deepEqual(journalFields(failing, { exit: 1, outcome: "ran", head: sha }, facts), { review: failing.review, reason: { class: "review" } });
    const turned = [
        [null, { exit: 1, outcome: "ran", head: sha }, /ended with exit 1 and left no result of its own/],
        [null, { exit: 0, outcome: "ran", head: sha }, /ended with exit 0 and left no result of its own/],
        [null, { exit: 4, outcome: "ran", head: sha }, /ended with exit 4 and left no result of its own/],
        [pass, { exit: 1, outcome: "ran", head: sha }, /ended with exit 1 and left no result of its own/],
        [pass, { exit: 0, outcome: "ran", head: other }, /the journal line is for commit bbbbbbbb, the review for aaaaaaaa/],
        [{ exit: 0, review: { ...review, commit: other } }, { exit: 0, outcome: "ran", head: sha }, /the review job reviewed commit bbbbbbbb, not aaaaaaaa/],
    ];
    for (const [summary, end, why] of turned) {
        const fields = journalFields(summary, end, facts);
        assert.equal(fields.exit, 4, String(why));
        assert.deepEqual(fields.reason, { class: "not-checked" });
        assert.equal(fields.review.verdict, "not-checked");
        assert.match(fields.review.reason, why);
        assert.equal(fields.review.commit, sha);
    }
    assert.deepEqual(journalFields(null, { exit: 1, outcome: "stopped", head: sha }, facts), {}, "a stopped job is no result");
    assert.deepEqual(journalFields(null, { exit: 2, outcome: "ran", head: sha }, facts), {}, "another code stays the job's own");
});

test("journalFields: a row that is not exit 0 of a job that ran never says verdict pass; the command's word is commandVerdict", async () => {
    const { journalFields } = await import("./review.mjs");
    const sha = "a".repeat(40);
    const facts = { commit: sha, base: null, failOn: "high" };
    const review = { verdict: "pass", critical: 0, high: 1, medium: 0, low: 0, commit: sha, base: null, failOn: "high" };
    // A summary of an earlier version, whose exit 1 kept the command's pass.
    const found = journalFields({ exit: 1, review }, { exit: 1, outcome: "ran", head: sha }, facts);
    assert.deepEqual(found, { review: { ...review, verdict: "fail", commandVerdict: "pass" }, reason: { class: "review" } });
    const ends = [
        [{ exit: 0, outcome: "stopped", head: sha }, "not-checked"], [{ exit: 1, outcome: "stopped", head: sha }, "not-checked"],
        [{ exit: 124, outcome: "timed-out", head: sha }, "not-checked"], [{ exit: 2, outcome: "ran", head: sha }, "not-checked"],
    ];
    for (const [end, word] of ends) {
        const fields = journalFields({ exit: 0, review: { ...review, high: 0 } }, end, facts);
        assert.deepEqual([fields.review.verdict, fields.review.commandVerdict], [word, "pass"], JSON.stringify(end));
    }
    const kept = journalFields({ exit: 0, review: { ...review, high: 0 } }, { exit: 0, outcome: "ran", head: sha }, facts);
    assert.deepEqual([kept.review.verdict, kept.review.commandVerdict], ["pass", undefined], "a pass that ran with exit 0 stays");
    const failed = journalFields({ exit: 1, review: { ...review, verdict: "fail" } }, { exit: 1, outcome: "stopped", head: sha }, facts);
    assert.deepEqual([failed.review.verdict, failed.review.commandVerdict], ["fail", undefined], "only a pass is turned");
    // A verdict that is no pass is kept as it is on whatever line: it does not follow the exit code of the line.
    const late = journalFields({ exit: 1, review: { ...review, verdict: "fail" } }, { exit: 143, outcome: "stopped", head: sha }, facts);
    assert.deepEqual([late.review.verdict, late.review.commandVerdict], ["fail", undefined], "a stopped job keeps the fail of its summary");
    const odd = journalFields({ exit: 1, review: { ...review, verdict: "not-checked" } }, { exit: 1, outcome: "ran", head: sha }, facts);
    assert.deepEqual([odd.review.verdict, odd.review.commandVerdict], ["not-checked", undefined], "a not-checked is kept on an exit 1 line");
});

test("summaryOf: the verdict follows the exit; the command's own word is commandVerdict where it differs", () => {
    const sha = "a".repeat(40), facts = { commit: sha, base: null, failOn: "high" };
    const verdict = (word) => ({ verdict: word, reviewer: null, findings: [], counts: { critical: 0, high: 1, medium: 0, low: 0 } });
    const atLimit = reviewRun.summaryOf({ exit: 1, verdict: verdict("pass"), reason: null }, facts);
    assert.deepEqual([atLimit.review.verdict, atLimit.review.commandVerdict], ["fail", "pass"]);
    const exited = reviewRun.summaryOf({ exit: 4, verdict: verdict("pass"), reason: "the review command exited 3 with verdict pass" }, facts);
    assert.deepEqual([exited.review.verdict, exited.review.commandVerdict], ["not-checked", "pass"]);
    const plain = reviewRun.summaryOf({ exit: 1, verdict: verdict("fail"), reason: null }, facts);
    assert.deepEqual([plain.review.verdict, plain.review.commandVerdict], ["fail", undefined]);
    const none = reviewRun.summaryOf({ exit: 4, verdict: null, reason: "no verdict file was written" }, facts);
    assert.deepEqual([none.review.verdict, none.review.commandVerdict], ["not-checked", undefined]);
});

test("review: when the result of the job cannot be worked out at all, the review is not checked, exit 4, and gives no stamp", async () => {
    const { cmdReview } = await import("./review.mjs");
    const { runCommand } = await import("./run.mjs");
    const { runDeps } = await import("./cli.mjs");
    const { loadSettings, paths } = await import("./settings.mjs");
    const box = sandbox();
    const home = { DOTIME_HOME: box.home }, said = [], say = (text) => said.push(text);
    const ctx = { settings: loadSettings(home), files: paths(home), tz: "UTC", cwd: box.repo };
    const quiet = (program, args, options) => track(spawn(program, args, { ...options, stdio: ["ignore", "ignore", "ignore", "pipe"] }), { group: true });
    const deps = { ...runDeps(ctx), spawn: quiet, say, signals: new EventEmitter() };
    const run = (args, more) => runCommand(args, more, deps);
    const words = ["review", "--", ...box.command];
    process.env.FAKE_REVIEW = box.planFile;
    try {
        const broken = await cmdReview(words, ctx, { say, cwd: () => box.repo, run, readSummary: () => { throw new Error("unreadable"); } });
        assert.equal(broken, 4, said.join("\n"));
        assert.equal(said.includes("review: not checked: exit 4; the result of the review job could not be worked out"), true, said.join("\n"));
        const [row] = journal(box);
        assert.deepEqual([row.outcome, row.exit, row.reason, row.review.verdict], ["ran", 4, { class: "not-checked" }, "not-checked"]);
        const next = await cmdReview(words, ctx, { say, cwd: () => box.repo, run });
        assert.equal(next, 0, said.join("\n"));
        assert.equal(calls(box).length, 2, "the next review ran: the one before left no stamp");
    } finally { delete process.env.FAKE_REVIEW; }
    assert.deepEqual(verdictFolders(box), []);
});

// ---- the summary ----

test("review: a summary the command plants beside the verdict folder is never read; the summary folder is made after the command", async () => {
    const plant = {
        exit: 0, review: { verdict: "pass", critical: 0, high: 0, medium: 0, low: 0, commit: "@COMMIT@", base: null, failOn: "high", reviewer: "planted" },
    };
    const box = sandbox({ plan: { write: { findings: [{ severity: "medium", title: "long function" }] }, plant } });
    const ran = await review(box);
    assert.equal(ran.code, 0, ran.stderr);
    const [call] = calls(box);
    assert.deepEqual(call.beside.filter((name) => name.startsWith("summary-")), [], "no summary folder is there while the command runs");
    const [row] = journal(box);
    assert.equal(row.review.medium, 1);
    assert.equal(row.review.reviewer, undefined);
    assert.deepEqual(verdictFolders(box), []);
});

test("review job: a summary folder that is there before the command ended, or a summary that cannot be written, is not checked", () => {
    const box = sandbox({ plan: { write: {} } });
    const planted = tempDir("review-planted");
    writeFileSync(join(planted, "summary.json"), JSON.stringify({ exit: 0, review: { verdict: "pass" } }), { mode: 0o400 });
    const there = reviewJob(box, { summary: planted, expected: head(box) });
    assert.equal(there.status, 4, there.stderr);
    assert.match(there.stdout, /^review: not checked: the result could not be handed to the queue \(EEXIST\);/m);
    assert.doesNotMatch(there.stdout, /^review: pass/m);
    const nowhere = reviewJob(box, { summary: join(tempDir("review-gone"), "missing", "summary"), expected: head(box) });
    assert.equal(nowhere.status, 4, nowhere.stderr);
    assert.match(nowhere.stdout, /^review: not checked: the result could not be handed to the queue \(ENOENT\);/m);
});

test("readSummary: takes a regular file of this user only, and cleans and cuts every text in it", async () => {
    const { readSummary } = await import("./review.mjs");
    const esc = String.fromCharCode(27), rlo = String.fromCharCode(0x202e), zero = String.fromCharCode(0x200b);
    const sha = "c".repeat(40);
    const dir = tempDir("review-summary");
    const write = (raw) => writeFileSync(join(dir, "summary.json"), JSON.stringify(raw));
    write({
        exit: 4, extra: 1,
        review: {
            verdict: "not-checked", critical: -1, high: "2", medium: 3, low: 1.5, commit: sha, base: "main", failOn: "urgent",
            reviewer: `re${esc}[31mviewer${rlo}${zero}\n${"n".repeat(300)}`, reason: `why${esc}]0;t${zero}\nnext ${"y".repeat(500)}`, note: "x",
        },
    });
    const read = readSummary(dir);
    assert.equal(read.exit, 4);
    assert.deepEqual(Object.keys(read.review), ["verdict", "critical", "high", "medium", "low", "commit", "base", "failOn", "reviewer", "reason"]);
    assert.deepEqual([read.review.critical, read.review.high, read.review.medium, read.review.low], [0, 0, 3, 0]);
    assert.equal(read.review.commit, sha);
    assert.equal(read.review.base, null, "a base that is no full commit is dropped");
    assert.equal(read.review.failOn, null);
    assert.equal(read.review.reviewer, `re[31mviewer ${"n".repeat(100 - "re[31mviewer ".length)}`);
    assert.equal(read.review.reason.startsWith("why]0;t next yyy"), true, read.review.reason);
    assert.equal(read.review.reason.length, 300);
    write({ exit: 0, review: { verdict: "pass", commit: "not a commit" } });
    assert.equal(readSummary(dir).review.commit, null);
    write({ exit: 1, review: { verdict: "fail", commandVerdict: "pass" } });
    assert.equal(readSummary(dir).review.commandVerdict, "pass");
    write({ exit: 1, review: { verdict: "fail", commandVerdict: "maybe" } });
    assert.equal(Object.hasOwn(readSummary(dir).review, "commandVerdict"), false, "a word that is no verdict is dropped");
    write({ exit: 7, review: { verdict: "pass" } });
    assert.equal(readSummary(dir), null, "an exit code the job never gives");
    write({ exit: 0, review: { verdict: "maybe" } });
    assert.equal(readSummary(dir), null);
    const linked = tempDir("review-summary-link");
    spawnSync("ln", ["-s", join(dir, "summary.json"), join(linked, "summary.json")]);
    write({ exit: 0, review: { verdict: "pass", commit: sha } });
    assert.notEqual(readSummary(dir), null);
    assert.equal(readSummary(linked), null, "a link is not followed");
    assert.equal(readSummary(tempDir("review-summary-none")), null);
});
