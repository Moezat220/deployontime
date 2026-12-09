// queue_review input: bad words, no review command, no commit, a weaker failOn, a waiting review cancelled, and the
// repeated-failure stop with afterFix.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CANCEL_EXIT, REFUSED_EXIT } from "../queue/exit-codes.mjs";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FOREVER, git, tempDir } from "../queue/testkit.mjs";
import {
    cancelFiles, jobFilesOf, jobUntil, journalOf, NODE, nodeCommand, requestOf, runJob, SLOW_GIT, startServer, TASKS_META,
} from "./server.testkit.mjs";
import { reviewCalls, reviewDone, reviewJob, reviewSandbox } from "./server-review.testkit.mjs";

test("queue_review: with no review.command in the committed dotime.release.json it ends exit 2, bad-input", async () => {
    const box = reviewSandbox({ release: { deploy: ["true"] } });
    // Only the commit counts: a review.command in the working copy is not read.
    const working = { deploy: ["true"], review: { command: [NODE, "scripts/review.cjs"] } };
    writeFileSync(join(box.repo, "dotime.release.json"), JSON.stringify(working));
    const server = startServer(box);
    const { done, info } = await reviewDone(server, box, {});
    assert.deepEqual([info.exitCode, info.outcome, info.ok, info.review], [2, "bad-input", false, undefined]);
    assert.match(info.tail, /^dotime-queue: review: no review command: give one after --, or set review\.command in dotime\.release\.json and commit it$/m);
    assert.match(done.content[0].text, /, exit 2, outcome bad-input\n/);
    assert.deepEqual(reviewCalls(box), []);
    await server.close();
});

test("queue_review: bad input is refused before anything starts, and no command can be passed", async () => {
    const box = reviewSandbox();
    const server = startServer(box);
    const plain = tempDir("mcp-review-plain");
    const refusals = [
        [{}, /^invalid arguments for queue_review: cwd is required$/],
        [{ cwd: "shop" }, /^invalid arguments for queue_review: cwd must be an absolute path, got "shop"$/],
        [{ cwd: box.repo, command: [NODE, "scripts/review.cjs"] }, /^invalid arguments for queue_review: unknown argument "command"$/],
        [{ cwd: box.repo, verdict: "pass" }, /^invalid arguments for queue_review: unknown argument "verdict"$/],
        [{ cwd: box.repo, base: "--output=planted" }, /^invalid arguments for queue_review: base "--output=planted" names no commit in this repository$/],
        [{ cwd: box.repo, base: "-n" }, /base "-n" names no commit in this repository$/],
        [{ cwd: box.repo, base: "no-such-branch" }, /base "no-such-branch" names no commit in this repository$/],
        [{ cwd: box.repo, base: "" }, /base must not be empty/],
        [{ cwd: box.repo, failOn: "moderate" }, /failOn must be one of low, medium, high, critical/],
        [{ cwd: box.repo, label: "no colon here" }, /label must look like "<project>: <task>"/],
        [{ cwd: box.repo, label: "shop: review\nmore" }, /control characters/],
        [{ cwd: box.repo, maxWait: -1 }, /maxWait must be at least 0/],
        [{ cwd: box.repo, maxWait: 10081 }, /maxWait must be at most 10080/],
        [{ cwd: box.repo, noSkip: "yes" }, /noSkip must be a boolean/],
        [{ cwd: box.repo, afterFix: "" }, /afterFix must not be empty/],
        [{ cwd: box.repo, afterFix: "fixed\nit" }, /afterFix must be one line/],
        [{ cwd: plain }, /^invalid arguments for queue_review: this folder is not in a git repository/],
    ];
    for (const [args, expected] of refusals) {
        const out = await server.call("queue_review", args, TASKS_META);
        assert.equal(out.isError, true, JSON.stringify(args));
        assert.match(out.content[0].text, expected, JSON.stringify(args));
    }
    assert.deepEqual(jobFilesOf(box), [], "nothing was started");
    assert.deepEqual(reviewCalls(box), []);
    await server.close();
});

test("queue_review: a repository with no commit on HEAD is refused before anything starts", async () => {
    const box = reviewSandbox();
    const server = startServer(box);
    const empty = join(tempDir("mcp-review-empty"), "shop");
    mkdirSync(empty);
    git(empty, "init", "-q");
    const out = await server.call("queue_review", { cwd: empty }, TASKS_META);
    assert.equal(out.isError, true, JSON.stringify(out));
    assert.equal(out.content[0].text, "invalid arguments for queue_review: there is no commit on HEAD to review; commit first");
    assert.equal(out.structuredContent?.jobId, undefined);
    assert.equal(out.taskId, undefined);
    assert.deepEqual(jobFilesOf(box), [], "nothing was started");
    assert.equal(existsSync(join(box.home, "journal.jsonl")), false, "no journal line");
    assert.deepEqual((await server.call("queue_status", {})).structuredContent.line, []);
    assert.deepEqual(reviewCalls(box), []);
    await server.close();
    // The refusal of a git that does not answer comes first.
    const slow = startServer(box, { nodeArgs: SLOW_GIT });
    const late = await slow.call("queue_review", { cwd: empty }, TASKS_META);
    assert.equal(late.isError, true, JSON.stringify(late));
    assert.equal(late.content[0].text,
        "invalid arguments for queue_review: git did not answer within 10 s; run it again when the computer is less busy");
    await slow.close();
    assert.deepEqual(jobFilesOf(box), [], "nothing was started");
});

test("queue_review: a waiting review leaves the line by its job id, ends cancelled, and its command never starts", async () => {
    const box = reviewSandbox({ config: { slots: 1 } });
    const server = startServer(box);
    const holder = await runJob(server, box, { label: "shop: build site", command: nodeCommand(FOREVER) });
    await jobUntil(server, holder, (info) => info.state === "running");
    const { id } = await reviewJob(server, box, {});
    await jobUntil(server, id, (info) => info.state === "waiting");
    const left = await server.call("queue_cancel", { jobId: id });
    assert.equal(left.isError, false, left.content[0].text);
    assert.deepEqual([left.structuredContent.cancelled, left.structuredContent.jobId, left.structuredContent.was], [true, id, "waiting in line"]);
    const info = (await jobUntil(server, id)).structuredContent;
    assert.deepEqual([info.exitCode, info.outcome, info.ok, info.review], [CANCEL_EXIT, "cancelled", false, undefined]);
    assert.deepEqual(reviewCalls(box), []);
    // Nothing is stranded: the line is empty, no cancel request is left, and the review's private folders are gone.
    assert.deepEqual((await server.call("queue_status", {})).structuredContent.line, []);
    assert.deepEqual(cancelFiles(box), []);
    assert.deepEqual(readdirSync(join(box.home, "review")), []);
    await server.call("queue_cancel", { jobId: holder });
    await jobUntil(server, holder);
    await server.close();
});

test("queue_review: a review that failed twice on unchanged code is refused, and the text names afterFix, which runs it", async () => {
    const box = reviewSandbox({ plan: { write: { verdict: "fail" } } });
    const server = startServer(box);
    for (let i = 0; i < 2; i++) assert.equal((await reviewDone(server, box, {})).info.outcome, "findings");
    const third = await reviewDone(server, box, {});
    assert.deepEqual([third.info.exitCode, third.info.outcome, third.info.ok, third.info.review], [REFUSED_EXIT, "refused", false, undefined]);
    assert.match(third.done.content[0].text,
        new RegExp(String.raw`, exit ${REFUSED_EXIT}, outcome refused; the review failed twice on unchanged code: change the code, or call `));
    assert.match(third.done.content[0].text, /or call queue_review again with afterFix, a note on what was fixed\n/);
    assert.equal(reviewCalls(box).length, 2, "the refused review ran nothing");
    const noted = await reviewDone(server, box, { afterFix: "  the reviewer was updated " });
    assert.deepEqual(requestOf(box, noted.id).queueArgs, ["review", "--after-fix=the reviewer was updated"]);
    assert.deepEqual([noted.info.exitCode, noted.info.outcome], [1, "findings"]);
    assert.equal(reviewCalls(box).length, 3, "afterFix ran the review");
    assert.equal(journalOf(box).at(-1).afterFix, "the reviewer was updated");
    await server.close();
});

test("queue_review: a failOn weaker than the committed review.failOn is refused before anything starts; the same or a stricter one runs", async () => {
    const committed = (failOn) => ({ deploy: ["true"], review: { command: [NODE, "scripts/review.cjs"], failOn } });
    const jobsOf = (box) => jobFilesOf(box).filter((name) => name.endsWith(".json")).length;
    // The committed level is low and the review command reports one high finding: the review of this commit fails.
    const box = reviewSandbox({ release: committed("low"), plan: { write: { findings: [{ severity: "high", title: "an open door" }] } } });
    const server = startServer(box);
    assert.deepEqual([(await reviewDone(server, box, {})).info.outcome, jobsOf(box)], ["findings", 1]);
    for (const failOn of ["medium", "high", "critical"]) {
        const out = await server.call("queue_review", { cwd: box.repo, failOn }, TASKS_META);
        assert.equal(out.isError, true, failOn);
        assert.equal(out.content[0].text, `invalid arguments for queue_review: failOn ${failOn} is weaker than the committed review.failOn, low: `
            + "review.failOn of dotime.release.json as the commit holds it, high when it gives none, is the level for this tool; give low, or "
            + "leave failOn out");
    }
    assert.deepEqual([jobsOf(box), reviewCalls(box).length], [1, 1], "a refused call starts nothing");
    // So the failure stands: no call with a weaker level can put a pass in front of it.
    const stamp = await server.call("queue_passed", { match: "review", kind: "review", cwd: box.repo });
    assert.equal(stamp.structuredContent.stamp, false);
    assert.match(stamp.content[0].text, /^no stamp: newest clean run failed, "shop: review", exit 1/);
    const same = await reviewDone(server, box, { failOn: "low" });
    assert.deepEqual([requestOf(box, same.id).queueArgs, same.info.outcome], [["review", "--fail-on=low"], "findings"]);
    await server.close();
    // With no review.failOn in the commit the level is high: critical is weaker, low is stricter.
    for (const release of [undefined, { deploy: ["true"] }, null]) {
        const plain = reviewSandbox({ release });
        const other = startServer(plain);
        const weak = await other.call("queue_review", { cwd: plain.repo, failOn: "critical" });
        assert.equal(weak.isError, true, JSON.stringify(release));
        assert.match(weak.content[0].text, /failOn critical is weaker than the committed review\.failOn, high: /);
        assert.match(weak.content[0].text, /; give low, medium or high, or leave failOn out$/);
        assert.equal(jobsOf(plain), 0);
        if (release === undefined) {
            const strict = await reviewDone(other, plain, { failOn: "low" });
            assert.deepEqual([strict.info.outcome, strict.info.review.failOn], ["passed", "low"]);
        }
        await other.close();
    }
});
