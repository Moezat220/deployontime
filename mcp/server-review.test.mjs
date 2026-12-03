// queue_review end to end: passing, failing and not-checked reviews, how a signal or a lost run shows, and the skip
// on a stamp.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, until } from "../queue/testkit.mjs";
import { jobsFolder, jobUntil, MODERN_META, requestOf, startServer, TASKS_META, taskUntil } from "./server.testkit.mjs";
import { reviewCalls, reviewDone, reviewJob, reviewSandbox } from "./server-review.testkit.mjs";

const { jobFiles } = await import("./jobs.mjs");

const setReviewPlan = (box, plan) => writeFileSync(box.planFile, JSON.stringify(plan));

test("queue_review: a passing review is passed, with its counts and commit, and queue_passed with match review finds it", async () => {
    const finding = { severity: "low", title: "a small thing", file: "notes.txt", line: 1 };
    const box = reviewSandbox({ plan: { write: { reviewer: "example-reviewer", findings: [finding] } } });
    const server = startServer(box);
    const head = git(box.repo, "rev-parse", "HEAD").trim();
    const before = await server.call("queue_passed", { match: "review", cwd: box.repo });
    assert.equal(before.structuredContent.stamp, false);
    const { id, started } = await reviewJob(server, box, {});
    assert.deepEqual(started.structuredContent, {
        jobId: id, state: "starting", label: "shop: review", command: ["dotime-queue", "review"], cwd: started.structuredContent.cwd,
    });
    assert.match(started.content[0].text, /^started job [0-9a-f]{24}: "shop: review", the project's own review command, on the commit of /);
    // No label given: the command makes its own default, so the words name none.
    const request = requestOf(box, id);
    assert.deepEqual([request.queueArgs, request.kind, request.label], [["review"], "review", "shop: review"]);
    const done = await jobUntil(server, id);
    const info = done.structuredContent;
    assert.deepEqual([info.exitCode, info.outcome, info.ok, info.skipped], [0, "passed", true, undefined]);
    assert.deepEqual(info.review, {
        verdict: "pass", critical: 0, high: 0, medium: 0, low: 1, commit: head, base: null, failOn: "high", reviewer: "example-reviewer",
    });
    assert.match(info.tail, /^finding: low, a small thing, notes\.txt:1$/m);
    assert.match(info.tail, /^review: pass; findings: critical 0, high 0, medium 0, low 1; fail-on high; commit [0-9a-f]{8}; base none; /m);
    assert.match(done.content[0].text, /, exit 0, outcome passed; review: verdict pass, critical 0, high 0, medium 0, low 1, fail-on high, /);
    assert.match(done.content[0].text, /, fail-on high, commit [0-9a-f]{8}, base none, reviewer example-reviewer\n/);
    const passed = await server.call("queue_passed", { match: "review", cwd: box.repo });
    assert.equal(passed.structuredContent.stamp, true, passed.content[0].text);
    assert.deepEqual([passed.structuredContent.head, passed.structuredContent.label, passed.structuredContent.kind], [head, "shop: review", "review"]);
    // What was reviewed comes with the stamp: the settings of that review and its counts.
    assert.deepEqual(passed.structuredContent.review, { failOn: "high", base: null, commit: head, critical: 0, high: 0, medium: 0, low: 1 });
    assert.match(passed.content[0].text, /; review: fail-on high, base none, critical 0, high 0, medium 0, low 1$/);
    assert.deepEqual(reviewCalls(box), [{ argv: [], base: "" }]);
    await server.close();
});

test("queue_review: a failing review is findings, exit 1, an error for a task, and queue_passed does not find it", async () => {
    const box = reviewSandbox({ plan: { write: { verdict: "fail", findings: [{ severity: "high", title: "an open door" }] } } });
    const server = startServer(box);
    const head = git(box.repo, "rev-parse", "HEAD").trim();
    const { id, started } = await reviewJob(server, box, {}, TASKS_META);
    assert.equal(started.resultType, "task", JSON.stringify(started));
    const done = await taskUntil(server, id);
    assert.deepEqual([done.status, done.result.isError, done.statusMessage], ["completed", true, "finished, exit 1, outcome findings"]);
    const info = done.result.structuredContent;
    assert.deepEqual([info.exitCode, info.outcome, info.ok, info.reason], [1, "findings", false, { class: "review" }]);
    assert.deepEqual(info.review, { verdict: "fail", critical: 0, high: 1, medium: 0, low: 0, commit: head, base: null, failOn: "high" });
    assert.match(info.tail, /^finding: high, an open door$/m);
    const stamp = await server.call("queue_passed", { match: "review", cwd: box.repo });
    assert.equal(stamp.structuredContent.stamp, false);
    assert.match(stamp.content[0].text, /^no stamp: newest clean run failed, "shop: review", exit 1/);
    // A pass verdict with a finding at failOn is findings, exit 1: the verdict says fail, and the command's pass is
    // commandVerdict, so a review never says pass on a job that did not pass.
    setReviewPlan(box, { write: { findings: [{ severity: "medium", title: "a loose end" }] } });
    const strict = await reviewDone(server, box, { failOn: "medium", label: "shop: strict review", maxWait: 5 });
    assert.deepEqual(requestOf(box, strict.id).queueArgs, ["review", "--label=shop: strict review", "--fail-on=medium", "--max-wait=5"]);
    assert.deepEqual([strict.info.exitCode, strict.info.outcome, strict.info.ok, strict.info.label], [1, "findings", false, "shop: strict review"]);
    assert.deepEqual([strict.info.review.verdict, strict.info.review.commandVerdict, strict.info.review.medium, strict.info.review.failOn],
        ["fail", "pass", 1, "medium"]);
    assert.match(strict.done.content[0].text, /, outcome findings; review: verdict fail \(the command said pass\), critical 0, high 0, medium 1, /);
    assert.equal(info.review.commandVerdict, undefined, "a verdict fail needs no other word");
    await server.close();
});

test("queue_job: a review that a signal ended has the journal's word for it as its outcome, never ok", async () => {
    const box = reviewSandbox({ plan: { write: false, hang: true } });
    const server = startServer(box);
    const { id } = await reviewJob(server, box, {}, TASKS_META);
    await until(() => existsSync(`${box.planFile}.pid`), 10_000);
    const cancel = await server.request("tasks/cancel", { taskId: id, _meta: MODERN_META });
    assert.equal(cancel.error, undefined, JSON.stringify(cancel));
    const done = await taskUntil(server, id);
    const info = done.result.structuredContent;
    // The journal says stopped; the exit 4 of the command, not checked, is no word for how it ended.
    assert.deepEqual([info.exitCode, info.outcome, info.ok, info.reason?.class], [4, "stopped", false, "signal"]);
    assert.deepEqual([done.status, done.result.isError], ["completed", true]);
    assert.match(done.result.content[0].text, /, exit 4, outcome stopped\n/);
    await server.close();
});

test("queue_job: a review whose own queue process was killed has the journal's lost as its outcome, never ok", async () => {
    const box = reviewSandbox({ plan: { write: false, hang: true } });
    const server = startServer(box);
    const { id } = await reviewJob(server, box, {});
    await until(() => existsSync(`${box.planFile}.pid`), 10_000);
    process.kill(JSON.parse(readFileSync(jobFiles(jobsFolder(box), id).pid, "utf8")).queuePid, "SIGKILL");
    process.kill(Number(readFileSync(`${box.planFile}.pid`, "utf8")), "SIGKILL");
    // queue_status finds the slot whose holder is gone and writes the lost line.
    const done = await jobUntil(server, id, async (info) => {
        if (info.state === "finished" && info.outcome === null) await server.call("queue_status", {});
        return info.state === "finished" && info.outcome !== null;
    });
    const info = done.structuredContent;
    assert.deepEqual([info.exitCode, info.signal, info.outcome, info.ok, info.reason?.class], [null, "SIGKILL", "lost", false, "lost"]);
    assert.match(done.content[0].text, /, exit none \(signal SIGKILL\), outcome lost/);
    await server.close();
});

test("queue_review: a review that left no verdict is not-checked, exit 4, never a pass, and queue_passed does not find it", async () => {
    const box = reviewSandbox({ plan: { write: false } });
    const server = startServer(box);
    const head = git(box.repo, "rev-parse", "HEAD").trim();
    const { done, info } = await reviewDone(server, box, {});
    assert.deepEqual([info.exitCode, info.outcome, info.ok, info.reason], [4, "not-checked", false, { class: "not-checked" }]);
    assert.deepEqual(info.review, {
        verdict: "not-checked", critical: 0, high: 0, medium: 0, low: 0, commit: head, base: null, failOn: "high", reason: "no verdict file was written",
    });
    assert.match(info.tail, /^review: not checked: no verdict file was written; fail-on high; commit [0-9a-f]{8}; base none$/m);
    assert.match(done.content[0].text, /, exit 4, outcome not-checked; review: verdict not-checked, .*, not checked: no verdict file was written\n/);
    const stamp = await server.call("queue_passed", { match: "review", cwd: box.repo });
    assert.equal(stamp.structuredContent.stamp, false);
    assert.match(stamp.content[0].text, /^no stamp: newest clean run failed, "shop: review", exit 4/);
    await server.close();
});

test("queue_review: the same review on the same commit is skipped on its stamp; noSkip and another base run it", async () => {
    const box = reviewSandbox();
    const first = git(box.repo, "rev-parse", "HEAD").trim();
    writeFileSync(join(box.repo, "notes.txt"), "second\n");
    git(box.repo, "commit", "-q", "-am", "second");
    const head = git(box.repo, "rev-parse", "HEAD").trim();
    const server = startServer(box);
    assert.deepEqual([(await reviewDone(server, box, {})).info.outcome, reviewCalls(box).length], ["passed", 1]);
    const again = await reviewDone(server, box, {});
    assert.deepEqual([again.info.exitCode, again.info.outcome, again.info.ok, again.info.skipped], [0, "passed", true, true]);
    assert.deepEqual([again.info.stamp.head, again.info.review], [head, undefined]);
    assert.match(again.done.content[0].text, /, exit 0, outcome passed; skipped: the same review already passed on commit [0-9a-f]{8}\n/);
    assert.match(again.info.tail, /^dotime-queue: skipped: "shop: review" already passed on commit [0-9a-f]{8}/);
    assert.equal(reviewCalls(box).length, 1, "the skipped review ran nothing");
    const forced = await reviewDone(server, box, { noSkip: true });
    assert.deepEqual(requestOf(box, forced.id).queueArgs, ["review", "--no-skip"]);
    assert.deepEqual([forced.info.outcome, forced.info.skipped, forced.info.review.commit], ["passed", undefined, head]);
    assert.equal(reviewCalls(box).length, 2, "noSkip runs it");
    // The base is a ref as given; the command and the result get the full commit it names.
    const based = await reviewDone(server, box, { base: "HEAD~1" });
    assert.deepEqual(requestOf(box, based.id).queueArgs, ["review", "--base=HEAD~1"]);
    assert.deepEqual([based.info.outcome, based.info.skipped, based.info.review.base], ["passed", undefined, first]);
    assert.deepEqual(reviewCalls(box).at(-1), { argv: [], base: first });
    await server.close();
});
