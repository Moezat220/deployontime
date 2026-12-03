// queue_review when HEAD moves: while the review waits, while its command runs, or after it ended, and what the
// MCP page, the manual and the changelog say about it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { git, tempDir, until } from "../queue/testkit.mjs";
import { jobUntil, nodeCommand, requestOf, runJob, startServer, untilFile } from "./server.testkit.mjs";
import { finishedReview, reviewCalls, reviewDone, reviewJob, reviewSandbox } from "./server-review.testkit.mjs";

/** What queue_job says, in whole, of a review job of another commit than the one queue_review was called on. */
const movedText = (from, to) => `; HEAD moved after queue_review was called: it was called on commit ${from.slice(0, 8)}, and the review job `
    + `ran on, or its review names, commit ${to.slice(0, 8)}; this is no result for commit ${from.slice(0, 8)}: call queue_review again for the `
    + "commit on HEAD now";
const writeJournal = (box, rows) => writeFileSync(join(box.home, "journal.jsonl"), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));

test("queue_review: HEAD that moved while the review waited in line is not checked, exit 4, and queue_job says HEAD moved", async () => {
    const box = reviewSandbox({ config: { slots: 1 } });
    const server = startServer(box);
    const first = git(box.repo, "rev-parse", "HEAD").trim();
    const open = join(tempDir("mcp-review-open"), "open");
    const holder = await runJob(server, box, { label: "shop: build site", command: nodeCommand(untilFile(open)) });
    await jobUntil(server, holder, (info) => info.state === "running");
    const { id } = await reviewJob(server, box, {});
    assert.equal(requestOf(box, id).commit, first, "the request keeps the commit the tool read");
    await jobUntil(server, id, (info) => info.state === "waiting");
    writeFileSync(join(box.repo, "notes.txt"), "second\n");
    git(box.repo, "commit", "-q", "-am", "second");
    const second = git(box.repo, "rev-parse", "HEAD").trim();
    writeFileSync(open, "");
    const done = await jobUntil(server, id);
    const info = done.structuredContent;
    assert.deepEqual([info.exitCode, info.outcome, info.ok], [4, "not-checked", false]);
    assert.deepEqual(info.headMoved, { from: first, to: second });
    // The line of this job is on the second commit: the text is true of it, and of a job only whose review names another.
    assert.equal(done.content[0].text.split("\n")[0].endsWith(movedText(first, second)), true, done.content[0].text);
    assert.match(info.review.reason, new RegExp(`^HEAD is at ${second.slice(0, 8)}, not at ${first.slice(0, 8)}`));
    assert.deepEqual(reviewCalls(box), [], "the review command never started");
    await server.close();
});

test("queue_job: a review of another commit than the one queue_review read is never ok, even when it passed", async () => {
    const box = reviewSandbox();
    const server = startServer(box);
    const head = git(box.repo, "rev-parse", "HEAD").trim(), asked = "c".repeat(40);
    const at = Date.now() - 60_000, iso = (ms) => new Date(ms).toISOString();
    const finished = (id, request, fields) => finishedReview(box, id, { head, at, request, fields: { outcome: "ran", ...fields } });
    const review = { verdict: "pass", critical: 0, high: 0, medium: 0, low: 0, commit: head, base: null, failOn: "high" };
    const moved = "1a".repeat(12), same = "2b".repeat(12), older = "3c".repeat(12), skipped = "4d".repeat(12);
    const rows = [
        finished(moved, { commit: asked }, { review }), finished(same, { commit: head }, { review }), finished(older, {}, { review }),
        finished(skipped, { commit: asked }, { outcome: "skipped", stamp: { head, endedAt: iso(at), runMin: 0 } }),
    ];
    writeFileSync(join(box.home, "journal.jsonl"), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
    const job = await server.call("queue_job", { jobId: moved });
    assert.deepEqual([job.structuredContent.outcome, job.structuredContent.ok, job.structuredContent.headMoved], ["passed", false, { from: asked, to: head }]);
    assert.equal(job.content[0].text.split("\n")[0].endsWith(movedText(asked, head)), true, job.content[0].text);
    const kept = (await server.call("queue_job", { jobId: same })).structuredContent;
    assert.deepEqual([kept.outcome, kept.ok, kept.headMoved], ["passed", true, undefined]);
    const stored = (await server.call("queue_job", { jobId: older })).structuredContent;
    assert.deepEqual([stored.ok, stored.headMoved], [true, undefined], "a request stored before it kept a commit is judged as before");
    const skip = (await server.call("queue_job", { jobId: skipped })).structuredContent;
    assert.deepEqual([skip.outcome, skip.skipped, skip.ok, skip.headMoved], ["passed", true, false, { from: asked, to: head }]);
    await server.close();
});

test("queue_job: a review whose journal line is on the commit asked for but whose review names another is never ok and says HEAD moved", async () => {
    const box = reviewSandbox();
    const server = startServer(box);
    const head = git(box.repo, "rev-parse", "HEAD").trim(), other = "d".repeat(40);
    const review = { verdict: "pass", critical: 0, high: 0, medium: 0, low: 0, commit: other, base: null, failOn: "high" };
    // What a review leaves that read HEAD at another commit and found it back when its job started: not checked.
    const reason = `HEAD is at ${head.slice(0, 8)}, not at ${other.slice(0, 8)}, the commit the review was started for`;
    const back = "5e".repeat(12), passed = "6f".repeat(12), headless = "7a".repeat(12), same = "8b".repeat(12);
    writeJournal(box, [
        finishedReview(box, back, {
            head, exit: 4, request: { commit: head },
            fields: { outcome: "ran", review: { ...review, verdict: "not-checked", reason }, reason: { class: "not-checked" } },
        }),
        finishedReview(box, passed, { head, request: { commit: head }, fields: { outcome: "ran", review } }),
        finishedReview(box, headless, { head: null, request: { commit: head }, fields: { outcome: "ran", review } }),
        finishedReview(box, same, { head, request: { commit: head }, fields: { outcome: "ran", review: { ...review, commit: head } } }),
    ]);
    const job = await server.call("queue_job", { jobId: back });
    const info = job.structuredContent;
    assert.deepEqual([info.exitCode, info.outcome, info.ok, info.headMoved], [4, "not-checked", false, { from: head, to: other }]);
    // HEAD was at the commit asked for when this job ran, so the text may not say it was at the other one then.
    assert.equal(job.content[0].text.split("\n")[0].endsWith(movedText(head, other)), true, job.content[0].text);
    assert.doesNotMatch(job.content[0].text, /HEAD was at/);
    // A line that says passed is no pass of the commit asked for when its review names another commit.
    for (const id of [passed, headless]) {
        const forged = (await server.call("queue_job", { jobId: id })).structuredContent;
        assert.deepEqual([forged.exitCode, forged.ok, forged.headMoved], [0, false, { from: head, to: other }], id);
    }
    const kept = (await server.call("queue_job", { jobId: same })).structuredContent;
    assert.deepEqual([kept.outcome, kept.ok, kept.headMoved], ["passed", true, undefined]);
    await server.close();
});

test("queue_review: HEAD that moved while the review command ran is not checked, exit 4, with no headMoved and no stamp", async () => {
    const go = join(tempDir("mcp-review-go"), "go");
    const box = reviewSandbox({ plan: { write: {}, waitFor: go } });
    const server = startServer(box);
    const first = git(box.repo, "rev-parse", "HEAD").trim();
    const { id } = await reviewJob(server, box, {});
    await until(() => existsSync(`${box.planFile}.pid`), 10_000);
    // The command has started and written a pass verdict for the first commit; HEAD moves before it ends.
    writeFileSync(join(box.repo, "notes.txt"), "second\n");
    git(box.repo, "commit", "-q", "-am", "second");
    const second = git(box.repo, "rev-parse", "HEAD").trim();
    writeFileSync(go, "");
    const done = await jobUntil(server, id);
    const info = done.structuredContent;
    assert.deepEqual([info.exitCode, info.outcome, info.ok], [4, "not-checked", false]);
    // The job started on the commit the tool was called on, and its review names that commit: nothing says headMoved.
    assert.equal(Object.hasOwn(info, "headMoved"), false, JSON.stringify(info.headMoved));
    assert.doesNotMatch(done.content[0].text, /HEAD moved after queue_review was called/);
    assert.deepEqual([info.review.verdict, info.review.commit, info.reason], ["not-checked", first, { class: "not-checked" }]);
    assert.match(info.review.reason, new RegExp(`^HEAD moved from ${first.slice(0, 8)} to ${second.slice(0, 8)} while the review ran$`));
    assert.match(done.content[0].text, new RegExp(`, exit 4, outcome not-checked; review: verdict not-checked, .*, not checked: HEAD moved from `
        + `${first.slice(0, 8)} to ${second.slice(0, 8)} while the review ran`));
    assert.equal(reviewCalls(box).length, 1, "the review command ran once");
    const stamp = await server.call("queue_passed", { match: "review", kind: "review", cwd: box.repo });
    assert.equal(stamp.structuredContent.stamp, false, stamp.content[0].text);
    await server.close();
});

test("queue_review: the MCP page, the manual and the changelog say what a move of HEAD does at each moment, as the tests show it", () => {
    const read = (name) => readFileSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), "utf8").replace(/\s+/g, " ");
    const docs = {
        "docs/mcp.md": [
            "if HEAD moves before the review job starts, so that the job runs on, or its review names, another commit, `queue_job` gives `headMoved`",
            "If HEAD is on another commit when the review command ends, the review is not checked (4), never a pass, with the reason in `review` and "
                + "no `headMoved`.",
            "If HEAD moves after the job has ended, the result of `queue_job` stays that of the commit in `review`.",
            "the `verdict` in `review` is `pass` only for exit 0 of a job that ran",
        ],
        "queue/README.md": [
            "another commit, because HEAD moved before the review job started, gets `headMoved` (`from`, `to`), a text that says HEAD moved, and `ok` false.",
            "If HEAD is on another commit when the review command ends, the review is not checked (exit 4), never a pass, with the reason in `review`, "
                + "and there is no `headMoved`",
            "When HEAD moves after the job has ended, the result of `queue_job` stays that of the commit in `review`",
            "Its `verdict` is `pass` only on exit 0 of a job that ran: on any other line a `pass` is written as `fail` when the job ran and ended with "
                + "exit 1, and as `not-checked` for any other end",
            "This rule turns only a `pass`: it leaves a `fail` or `not-checked` as it finds it",
        ],
        "CHANGELOG.md": [
            "A review whose command ends with HEAD on another commit is not checked (exit 4), as before, and has no `headMoved`",
            "HEAD that moves after the job has ended changes nothing in `queue_job`.",
            "such a `pass` is written as `fail` when the job ran and ended with exit 1, and as `not-checked` for any other end",
            "This rule turns only a `pass`: it leaves a verdict `fail` or `not-checked` as it finds it.",
        ],
    };
    for (const [name, parts] of Object.entries(docs)) {
        const text = read(name);
        for (const part of parts) assert.equal(text.includes(part), true, `${name}: ${part}`);
        // No move of HEAD is told by headMoved up to the end of the job, and no verdict but pass follows the exit code.
        assert.doesNotMatch(text, /before the job has ended|follows (the|its) exit code|HEAD moves while the review command runs/, name);
    }
    assert.equal(read("README.md").includes("(docs/mcp.md)"), true, "README.md links to the MCP page");
});

test("queue_job: HEAD that moves after a review job has ended changes nothing in its result, which stays that of the commit in review", async () => {
    const box = reviewSandbox();
    const server = startServer(box);
    const first = git(box.repo, "rev-parse", "HEAD").trim();
    const { id, info } = await reviewDone(server, box, {});
    assert.deepEqual([info.exitCode, info.outcome, info.ok, info.headMoved, info.review.commit], [0, "passed", true, undefined, first]);
    writeFileSync(join(box.repo, "notes.txt"), "second\n");
    git(box.repo, "commit", "-q", "-am", "second");
    const later = (await server.call("queue_job", { jobId: id })).structuredContent;
    assert.deepEqual([later.exitCode, later.outcome, later.ok, later.headMoved, later.review.commit], [0, "passed", true, undefined, first]);
    // Whether the commit on HEAD now is reviewed is the question of queue_passed, and it is not.
    const stamp = await server.call("queue_passed", { match: "review", kind: "review", cwd: box.repo });
    assert.equal(stamp.structuredContent.stamp, false, stamp.content[0].text);
    await server.close();
});

test("queue_job: a journal line that is not exit 0 of a job that ran never shows verdict pass, also one written before the rule", async () => {
    const box = reviewSandbox();
    const server = startServer(box);
    const head = git(box.repo, "rev-parse", "HEAD").trim();
    const review = { verdict: "pass", critical: 0, high: 1, medium: 0, low: 0, commit: head, base: null, failOn: "high" };
    const ids = ["1a", "2b", "3c", "4d", "5e", "6f"].map((pair) => pair.repeat(12));
    const [failed, unchecked, stopped, passed, said, stoppedFail] = ids;
    const planted = (id, exit, outcome, more = {}) => finishedReview(box, id, { head, exit, fields: { outcome, review: { ...review, ...more } } });
    writeJournal(box, [
        planted(failed, 1, "ran"), planted(unchecked, 4, "ran"), planted(stopped, 0, "stopped"), planted(passed, 0, "ran", { high: 0 }),
        planted(said, 1, "ran", { verdict: "fail", commandVerdict: "pass" }), planted(stoppedFail, 143, "stopped", { verdict: "fail" }),
    ]);
    const read = async (id) => {
        const job = await server.call("queue_job", { jobId: id });
        const { outcome, ok, review: r } = job.structuredContent;
        return { fields: [outcome, ok, r.verdict, r.commandVerdict], text: job.content[0].text };
    };
    const old = await read(failed);
    assert.deepEqual(old.fields, ["findings", false, "fail", "pass"]);
    assert.match(old.text, /, exit 1, outcome findings; review: verdict fail \(the command said pass\), critical 0, high 1, /);
    assert.deepEqual((await read(unchecked)).fields, ["not-checked", false, "not-checked", "pass"]);
    assert.deepEqual((await read(stopped)).fields, ["stopped", false, "not-checked", "pass"]);
    assert.deepEqual((await read(passed)).fields, ["passed", true, "pass", undefined], "a pass that ran with exit 0 stays");
    assert.deepEqual((await read(said)).fields, ["findings", false, "fail", "pass"], "a line that already follows the rule is read as it is");
    assert.deepEqual((await read(stoppedFail)).fields, ["stopped", false, "fail", undefined], "only a pass is turned");
    await server.close();
});
