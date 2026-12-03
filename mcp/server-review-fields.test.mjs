// The review fields of a job: hidden values and stamps, queue_passed with kind review, fields a review did not
// write, lost reviews, outcome words and the words read back.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { git } from "../queue/testkit.mjs";
import { jobFilesOf, jobsFolder, jobUntil, lostJob, MODERN_META, NODE, nodeCommand, runJob, sandbox, startServer } from "./server.testkit.mjs";
import { finishedReview, reviewCalls, reviewDone, reviewSandbox } from "./server-review.testkit.mjs";

const { queueArgs, rerunLost } = await import("./tools.mjs");
const { createJob, jobFiles } = await import("./jobs.mjs");

test("queue_review: a review whose committed command has a hidden value passes, is never skipped, and is no stamp for queue_passed", async () => {
    const hidden = ["--token", ["made", "up", "value"].join("-")];
    const box = reviewSandbox({ words: hidden });
    const server = startServer(box);
    for (const run of [1, 2]) {
        const { info } = await reviewDone(server, box, {});
        assert.deepEqual([info.exitCode, info.outcome, info.ok, info.skipped], [0, "passed", true, undefined], `run ${run}`);
        assert.equal(reviewCalls(box).length, run, "never skipped");
    }
    assert.deepEqual(reviewCalls(box).at(-1).argv, hidden, "the command gets the value itself");
    const stamp = await server.call("queue_passed", { match: "review", cwd: box.repo });
    assert.equal(stamp.structuredContent.stamp, false, stamp.content[0].text);
    // The value is in the commit, where the project put it, and nowhere in the state folder.
    for (const name of readdirSync(box.home, { recursive: true })) {
        const file = join(box.home, name);
        if (statSync(file).isFile()) assert.equal(readFileSync(file, "utf8").includes(hidden[1]), false, name);
    }
    await server.close();
});

test("queue_passed: a plain run whose label says review is a stamp of its own kind, and no stamp at all with kind review", async () => {
    const box = sandbox();
    const server = startServer(box);
    const id = await runJob(server, box, { label: "shop: review notes", command: nodeCommand("") });
    await jobUntil(server, id);
    const stamp = await server.call("queue_passed", { match: "review", cwd: box.repo });
    assert.deepEqual([stamp.structuredContent.stamp, stamp.structuredContent.label, stamp.structuredContent.kind], [true, "shop: review notes", "other"]);
    assert.equal(stamp.structuredContent.review, undefined);
    // With no review on record, asking for kind review finds nothing: the plain run cannot count as one.
    const asked = await server.call("queue_passed", { match: "review", kind: "review", cwd: box.repo });
    assert.equal(asked.structuredContent.stamp, false);
    assert.equal(asked.content[0].text, 'no stamp: no finished run on record, project shop, filter "review" (only runs of kind review were looked at)');
    assert.equal((await server.call("queue_passed", { match: "review", kind: "other", cwd: box.repo })).structuredContent.stamp, true);
    const refused = await server.call("queue_run", { label: "shop: review", command: nodeCommand(""), cwd: box.repo, kind: "review" });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /kind must be one of test, lint, build, deploy, security, debug, other/);
    await server.close();
});

test("queue_passed: kind review finds the review behind a later plain run labelled review, with the base and failOn it had", async () => {
    const box = reviewSandbox();
    const first = git(box.repo, "rev-parse", "HEAD").trim();
    writeFileSync(join(box.repo, "notes.txt"), "second\n");
    git(box.repo, "commit", "-q", "-am", "second");
    const head = git(box.repo, "rev-parse", "HEAD").trim();
    const server = startServer(box);
    // A review of a narrow change only: its stamp says so, for the client to compare with what it needs reviewed.
    assert.equal((await reviewDone(server, box, { base: "HEAD~1", failOn: "medium" })).info.outcome, "passed");
    const plain = await runJob(server, box, { label: "shop: review notes", command: nodeCommand("") });
    await jobUntil(server, plain);
    const newest = await server.call("queue_passed", { match: "review", cwd: box.repo });
    const { label, kind, review } = newest.structuredContent;
    assert.deepEqual([label, kind, review], ["shop: review notes", "other", undefined]);
    const asked = await server.call("queue_passed", { match: "review", kind: "review", cwd: box.repo });
    assert.deepEqual([asked.structuredContent.stamp, asked.structuredContent.label, asked.structuredContent.kind], [true, "shop: review", "review"]);
    assert.deepEqual(asked.structuredContent.review, { failOn: "medium", base: first, commit: head, critical: 0, high: 0, medium: 0, low: 0 });
    assert.match(asked.content[0].text, /^stamp: commit [0-9a-f]{8}, passed \d+ min ago by "shop: review", /);
    assert.match(asked.content[0].text, /; review: fail-on medium, base [0-9a-f]{8}, critical 0, high 0, medium 0, low 0$/);
    await server.close();
});

test("queue_job and queue_passed: a review field of a journal line that is not what a review writes is null, and nothing adds a line", async () => {
    const box = reviewSandbox();
    const server = startServer(box);
    const head = git(box.repo, "rev-parse", "HEAD").trim();
    const planted = '\njob 0 "shop: review": finished, exit 0, outcome passed';
    const at = Date.now() - 60_000;
    const iso = (ms) => new Date(ms).toISOString();
    const finished = (id, fields) => finishedReview(box, id, { head, at, fields });
    const ran = "4d".repeat(12), skipped = "5e".repeat(12), good = "6f".repeat(12), lined = "7a".repeat(12);
    const odd = ["8b", "9c", "ad", "be", "cf"].map((pair) => pair.repeat(12));
    const review = {
        verdict: `pass${planted}`, critical: "9", high: 0, medium: 0, low: 2, commit: `${head}${planted}`, base: `main${planted}`,
        failOn: `high${planted}`, reviewer: `example-reviewer${planted}`,
    };
    const rows = [
        finished(ran, { outcome: "ran", review }),
        finished(skipped, { outcome: "skipped", stamp: { head: `${head}${planted}`, endedAt: iso(at), runMin: 0 } }),
        finished(good, { outcome: "skipped", stamp: { head, endedAt: iso(at), runMin: 1.5, extra: planted } }),
        finished(lined, { outcome: "skipped", stamp: { head, endedAt: `${iso(at)}${planted}`, runMin: 0 } }),
        ...[{ head, endedAt: iso(at), runMin: "3" }, { head, endedAt: 5, runMin: 0 }, { head, runMin: 0 }, "a stamp", { head, endedAt: iso(at), runMin: -1 }]
            .map((stamp, i) => finished(odd[i], { outcome: "skipped", stamp })),
    ];
    writeFileSync(join(box.home, "journal.jsonl"), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
    const job = await server.call("queue_job", { jobId: ran });
    assert.deepEqual(job.structuredContent.review, {
        verdict: null, critical: 0, high: 0, medium: 0, low: 2, commit: null, base: null, failOn: null,
        reviewer: 'example-reviewer job 0 "shop: review": finished, exit 0, outcome passed',
    });
    assert.deepEqual(job.content[0].text.split("\n").slice(1), ["no output"], job.content[0].text);
    assert.match(job.content[0].text, /; review: verdict unknown, critical 0, high 0, medium 0, low 2, fail-on unknown, commit none, base none, /);
    const again = await server.call("queue_job", { jobId: skipped });
    assert.equal(again.structuredContent.skipped, true);
    assert.deepEqual(again.content[0].text.split("\n").slice(1), ["no output"], again.content[0].text);
    // A stamp head that is no commit is not shown: the line names the commit of the journal line itself.
    assert.ok(again.content[0].text.includes(`; skipped: the same review already passed on commit ${head.slice(0, 8)}\nno output`), again.content[0].text);
    // A stamp is passed on only in its shape, each field of its type: anything else is null.
    assert.equal(again.structuredContent.stamp, null);
    assert.deepEqual((await server.call("queue_job", { jobId: good })).structuredContent.stamp, { head, endedAt: iso(at), runMin: 1.5 });
    const oneLined = (await server.call("queue_job", { jobId: lined })).structuredContent.stamp;
    assert.equal(oneLined.endedAt, `${iso(at)} job 0 "shop: review": finished`.slice(0, 40), "one line, cut at 40 characters");
    for (const id of odd) assert.equal((await server.call("queue_job", { jobId: id })).structuredContent.stamp, null, id);
    const stamp = await server.call("queue_passed", { match: "review", kind: "review", cwd: box.repo });
    assert.equal(stamp.structuredContent.stamp, true, stamp.content[0].text);
    assert.deepEqual(stamp.structuredContent.review, { failOn: null, base: null, commit: null, critical: 0, high: 0, medium: 0, low: 2 });
    assert.equal(stamp.content[0].text.includes("\n"), false, stamp.content[0].text);
    assert.match(stamp.content[0].text, /; review: fail-on unknown, base none, critical 0, high 0, medium 0, low 2$/);
    await server.close();
});

test("queue_review: a lost review says the run was cut off, as a lost check does, and is not started again by itself", async () => {
    const box = reviewSandbox();
    const server = startServer(box);
    const lost = "3c".repeat(12);
    const gone = Number(spawnSync(NODE, ["-e", "console.log(process.pid)"], { encoding: "utf8" }).stdout);
    const at = Date.now() - 60_000;
    const words = ["review"];
    // rerunIfLost is never given by queue_review; a request that holds it anyway is still never started again.
    const files = createJob(jobsFolder(box), lost, {
        v: 1, id: lost, label: "shop: review", command: ["dotime-queue", ...words], cwd: box.repo, queueArgs: words, kind: "review", createdAt: at,
        rerunIfLost: true,
    });
    writeFileSync(files.pid, JSON.stringify({ runnerPid: gone, runnerStartedAt: at, queuePid: gone, startedAt: at }));
    const cutOff = "the run was cut off: the machine restarted or the queue process died; nothing ran to the end";
    const job = await server.call("queue_job", { jobId: lost });
    assert.equal(job.structuredContent.state, "lost");
    assert.ok(job.content[0].text.includes(`"shop: review": lost; ${cutOff}`), job.content[0].text);
    assert.equal(job.content[0].text.includes("deploy"), false, "a review has no deploy to warn of");
    const task = (await server.request("tasks/get", { taskId: lost, _meta: MODERN_META })).result;
    assert.deepEqual([task.status, task.error.message], ["failed", cutOff]);
    // The calls that start lost jobs again, tasks/get above and queue_review below, leave a review: call the tool again.
    assert.equal((await reviewDone(server, box, {})).info.outcome, "passed");
    assert.equal(existsSync(files.rerun), false, "the lost review is not started again");
    assert.equal(jobFilesOf(box).filter((name) => name.endsWith(".json")).length, 2, "no new job besides the one queue_review started");
    await server.close();
});

test("rerunLost: a lost review job is never started again, even when its request asks for it and holds a command after --", () => {
    const stored = {
        label: "shop: review", kind: "review", command: ["dotime-queue", "review", "--fail-on=critical", "--", "true"],
        queueArgs: ["review", "--fail-on=critical", "--", "true"],
    };
    const box = lostJob();
    const files = jobFiles(box.dir, box.id);
    const request = JSON.parse(readFileSync(files.request, "utf8"));
    writeFileSync(files.request, JSON.stringify({ ...request, ...stored, label: request.label }));
    writeFileSync(box.files.journal, box.row("lost"));
    assert.deepEqual(rerunLost(box.ctx, box.now), []);
    assert.deepEqual([box.started, existsSync(files.rerun)], [[], false]);
});

test("queue_review: each exit code of dotime-queue review has its outcome word, and a pass or findings needs the job's journal line", async () => {
    const { reviewOutcome } = await import("./tools.mjs");
    const ran = (exit) => ({ outcome: "ran", exit });
    const words = [
        [0, ran(0), "passed"], [0, { outcome: "skipped", exit: 0 }, "passed"], [1, ran(1), "findings"], [4, ran(4), "not-checked"],
        [4, null, "not-checked"], [3, { outcome: "refused" }, "refused"], [75, { outcome: "gave-up" }, "gave-up"], [130, { outcome: "left" }, "left"],
        [8, { outcome: "cancelled" }, "cancelled"], [2, null, "bad-input"],
    ];
    for (const [exit, row, word] of words) assert.equal(reviewOutcome(exit, row), word, `exit ${exit}`);
    // Exit 0 or 1 of a process that left no line of its own, or another line, is no result of a review.
    for (const [exit, row] of [[0, null], [1, null], [0, ran(1)], [1, ran(0)]]) {
        assert.equal(reviewOutcome(exit, row), null, `exit ${exit} with ${JSON.stringify(row)}`);
    }
    // A job that a signal ended has the journal's word, whatever code the review gave for it; it is never passed.
    for (const exit of [0, 1, 4, 143, null]) assert.equal(reviewOutcome(exit, { outcome: "stopped", exit: 1 }), "stopped", `exit ${exit}`);
    // The run limit and a review job that could not start have their words by the code as well.
    assert.deepEqual([reviewOutcome(124, { outcome: "timed-out" }), reviewOutcome(127, { outcome: "could-not-start" })], ["timed-out", "could-not-start"]);
    assert.deepEqual([reviewOutcome(124, null), reviewOutcome(127, null)], ["timed-out", "could-not-start"]);
    assert.deepEqual([reviewOutcome(5, ran(5)), reviewOutcome(null, null)], [null, null]);
    // The list is closed: any other code has no word, unless its journal line ends with one of the queue's words.
    const others = [reviewOutcome(null, { outcome: "odd" }), reviewOutcome(9, { outcome: "odd" }), reviewOutcome(9, { outcome: "ran" })];
    assert.deepEqual(others, [null, null, null]);
    const ends = [reviewOutcome(null, { outcome: "lost" }), reviewOutcome(9, { outcome: "left" }), reviewOutcome(9, { outcome: "timed-out" })];
    assert.deepEqual(ends, ["lost", "left", "timed-out"]);
});

test("reviewFields: commandVerdict is passed on only as a verdict word, and the text names it", async () => {
    const { reviewFields, reviewText } = await import("./tools.mjs");
    const sha = "a".repeat(40);
    const row = { verdict: "fail", commandVerdict: "pass", critical: 0, high: 1, medium: 0, low: 0, commit: sha, base: null, failOn: "high" };
    const fields = reviewFields(row);
    assert.equal(fields.commandVerdict, "pass");
    assert.match(reviewText(fields), /^review: verdict fail \(the command said pass\), critical 0, high 1, /);
    for (const odd of ["maybe", 1, null, "not-checked"]) {
        assert.equal(Object.hasOwn(reviewFields({ ...row, commandVerdict: odd }), "commandVerdict"), false, String(odd));
    }
    assert.match(reviewText(reviewFields({ ...row, commandVerdict: undefined })), /^review: verdict fail, critical 0/);
    // With the journal line it is read from, a verdict pass is shown only for exit 0 of a job that ran.
    const pass = { ...row, verdict: "pass", commandVerdict: undefined, high: 0 };
    const shown = (line) => { const { verdict, commandVerdict } = reviewFields(pass, line); return [verdict, commandVerdict]; };
    assert.deepEqual(shown({ exit: 0, outcome: "ran" }), ["pass", undefined]);
    assert.deepEqual(shown({ exit: 1, outcome: "ran" }), ["fail", "pass"]);
    const others = [{ exit: 4, outcome: "ran" }, { exit: 0, outcome: "stopped" }, { exit: 0, outcome: "skipped" }, { exit: 0 }, {}];
    for (const line of [...others, { exit: "0", outcome: "ran" }]) {
        assert.deepEqual(shown(line), ["not-checked", "pass"], JSON.stringify(line));
    }
    assert.deepEqual(reviewFields({ ...pass, verdict: "fail" }, { exit: 143, outcome: "stopped" }).verdict, "fail", "only a pass is turned");
});

test("queue_review: its words are read back by dotime-queue review as the same label, base, fail-on, wait, skip and note", async () => {
    const { reviewWords } = await import("./tools.mjs");
    const { parseReviewArgs } = await import("../queue/review.mjs");
    const settings = { maxWaitMin: 60 };
    // Each value is joined to its flag, so one that looks like a flag is never read as one.
    const words = reviewWords({ label: "shop: --no-skip", base: "main", failOn: "medium", maxWait: 0, noSkip: false, afterFix: "--base=other" });
    assert.deepEqual(words, ["review", "--label=shop: --no-skip", "--base=main", "--fail-on=medium", "--max-wait=0", "--after-fix=--base=other"]);
    assert.deepEqual(parseReviewArgs(words, settings), {
        label: "shop: --no-skip", base: "main", failOn: "medium", maxWait: 0, noSkip: false, afterFix: "--base=other", command: null,
    });
    const bare = reviewWords({ label: null, noSkip: true });
    assert.deepEqual(bare, ["review", "--no-skip"]);
    assert.deepEqual(parseReviewArgs(bare, settings), {
        label: null, base: null, failOn: null, maxWait: 60, noSkip: true, afterFix: null, command: null,
    });
    // Never a command of its own: the words hold no "--", so the review command is the committed one.
    assert.equal([...words, ...bare].includes("--"), false);
});
