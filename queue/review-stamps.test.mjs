// Pass stamps and the repeated-failure stop for reviews: when one is skipped, what voids its pass, --after-fix,
// a hidden value that never stamps, and the journal rows reasons and flaky read.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { REFUSED_EXIT } from "./exit-codes.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git as testGit, tempDir } from "./testkit.mjs";
import { calls, cli, head, journal, newCommit, NODE, readText, releaseBox, review, REVIEW_JOB, sandbox, setPlan } from "./review.testkit.mjs";

const reviewRun = await import("./review-run.mjs");

// ---- pass stamp, skipping and the repeated-failure stop ----

test("review: an identical review on a clean commit is skipped; another fail-on, base or command is not; --no-skip runs it", async () => {
    const box = sandbox();
    const first = head(box);
    newCommit(box, "second\n");
    assert.equal((await review(box)).code, 0);
    const again = await review(box);
    assert.equal(again.code, 0, again.stderr);
    assert.match(again.stderr, /skipped: "shop: review" already passed on commit [0-9a-f]{8}/);
    assert.equal(calls(box).length, 1, "the skipped review ran nothing");
    assert.equal((await review(box, ["--fail-on", "medium"])).code, 0);
    assert.equal(calls(box).length, 2, "another fail-on runs");
    assert.equal((await review(box, ["--base", first])).code, 0);
    assert.equal(calls(box).length, 3, "another base runs");
    const sameBase = await review(box, ["--base", first]);
    assert.equal(sameBase.code, 0, sameBase.stderr);
    assert.match(sameBase.stderr, /skipped: "shop: review" already passed on commit [0-9a-f]{8}/);
    assert.equal(calls(box).length, 3, "the same review with the same base is skipped");
    assert.equal((await cli(box, ["review", "--", ...box.command, "other"]).done).code, 0);
    assert.equal(calls(box).length, 4, "another command runs");
    assert.equal((await review(box, ["--no-skip"])).code, 0);
    assert.equal(calls(box).length, 5, "--no-skip runs");
    const stamp = await cli(box, ["passed", "--match", "review"]).done;
    assert.equal(stamp.code, 0, stamp.stdout);
    assert.match(stamp.stdout, /^stamp: commit [0-9a-f]{8}, passed \d+ min ago by "shop: review"/);
});

test("review: a later exit 4 or exit 1 of the same review on the commit voids its pass; a new pass brings the skip back", async () => {
    for (const [plan, exit] of [[{ exit: 0 }, 4], [{ write: { verdict: "fail" } }, 1]]) {
        const box = sandbox();
        assert.equal((await review(box)).code, 0);
        setPlan(box, plan);
        assert.equal((await review(box, ["--no-skip"])).code, exit);
        setPlan(box, { write: {} });
        const after = await review(box);
        assert.equal(after.code, 0, after.stderr);
        assert.doesNotMatch(after.stderr, /skipped:/, `exit ${exit} after the pass`);
        assert.equal(calls(box).length, 3, `exit ${exit}: the plain run after it ran`);
        const again = await review(box);
        assert.equal(again.code, 0, again.stderr);
        assert.match(again.stderr, /skipped: "shop: review" already passed on commit [0-9a-f]{8}/);
        assert.equal(calls(box).length, 3, `exit ${exit}: the new pass is skipped on`);
    }
});

test("review: a dirty tree runs and never stamps; exit 1 and exit 4 never stamp", async () => {
    const box = sandbox();
    writeFileSync(join(box.repo, "notes.txt"), "changed\n");
    assert.equal((await review(box)).code, 0);
    assert.equal((await review(box)).code, 0);
    assert.equal(calls(box).length, 2, "a dirty tree is never skipped");
    assert.equal((await cli(box, ["passed", "--match", "review"]).done).code, 1);
    for (const [plan, exit] of [[{ write: { verdict: "fail" } }, 1], [{ exit: 0 }, 4]]) {
        const clean = sandbox({ plan });
        assert.equal((await review(clean)).code, exit);
        setPlan(clean, { write: {} });
        assert.equal((await review(clean)).code, 0);
        assert.equal(calls(clean).length, 2, `exit ${exit} gave no stamp`);
    }
});

test(`review: exit 4 twice does not trip the repeated-failure stop; exit 1 twice refuses the third with exit ${REFUSED_EXIT}`, async () => {
    const notChecked = sandbox({ plan: { exit: 0 } });
    for (let i = 0; i < 3; i++) assert.equal((await review(notChecked)).code, 4);
    assert.equal(calls(notChecked).length, 3);
    const failing = sandbox({ plan: { write: { verdict: "fail" } } });
    assert.equal((await review(failing)).code, 1);
    assert.equal((await review(failing)).code, 1);
    const third = await review(failing);
    assert.equal(third.code, REFUSED_EXIT, third.stderr);
    assert.match(third.stderr, new RegExp(String.raw`refused: exit ${REFUSED_EXIT}; same check failed twice on unchanged code: "shop: review"`));
    assert.equal(calls(failing).length, 2);
});

// ---- --after-fix ----

test("review: the refusal after two failures names review --after-fix, which runs the review and keeps the note", async () => {
    const box = sandbox({ plan: { write: { verdict: "fail" } } });
    assert.equal((await review(box)).code, 1);
    assert.equal((await review(box)).code, 1);
    const third = await review(box);
    assert.equal(third.code, REFUSED_EXIT, third.stderr);
    assert.match(third.stderr, /hint: change the code, or run dotime-queue review --after-fix "<note>" to run it anyway/);
    assert.doesNotMatch(third.stderr, /before the --/);
    const noted = await review(box, ["--after-fix", "the reviewer was updated"]);
    assert.equal(noted.code, 1, noted.stderr);
    assert.match(noted.stderr, /--after-fix accepted: note "the reviewer was updated"/);
    assert.equal(calls(box).length, 3, "the review ran");
    assert.equal(journal(box).at(-1).afterFix, "the reviewer was updated");
    setPlan(box, { write: {} });
    const joined = await review(box, ["--after-fix=second look"]);
    assert.equal(joined.code, 0, joined.stderr);
    const empty = await review(box, ["--after-fix"]);
    assert.equal(empty.code, 2, empty.stderr);
    assert.match(empty.stderr, /option --after-fix needs a value/);
});

// ---- a hidden value ----

test("review: a command with a hidden value is never skipped and never stamps, alone and in a release", async () => {
    const hidden = ["--token", ["made", "up", "value"].join("-")];
    const box = sandbox();
    const run = () => cli(box, ["review", "--", ...box.command, ...hidden]).done;
    const first = await run();
    assert.equal(first.code, 0, first.stderr);
    const second = await run();
    assert.equal(second.code, 0, second.stderr);
    assert.doesNotMatch(second.stderr, /skipped:/);
    assert.equal(calls(box).length, 2, "the second review ran");
    assert.deepEqual(calls(box)[1].argv, hidden, "the command gets the value itself");
    const stamp = await cli(box, ["passed", "--match", "review"]).done;
    assert.equal(stamp.code, 1, stamp.stdout);
    const text = readText(join(box.home, "journal.jsonl"));
    assert.equal(text.includes(hidden[1]), false, "the value is not in the journal");
    assert.equal(journal(box).every((row) => row.cmd.includes("***")), true);

    const shipped = releaseBox({ write: {} });
    const raw = JSON.parse(readFileSync(join(shipped.repo, "dotime.release.json"), "utf8"));
    writeFileSync(join(shipped.repo, "dotime.release.json"), JSON.stringify({ ...raw, review: { command: [...shipped.command, ...hidden] } }));
    testGit(shipped.repo, "commit", "-q", "-am", "a review command with a hidden value");
    assert.equal((await cli(shipped, ["review"]).done).code, 0);
    const dry = await cli(shipped, ["release", "--dry-run"]).done;
    assert.match(dry.stdout, /^release: 2\. review: would run, never skipped, its command has a hidden value;/m);
    const released = await cli(shipped, ["release"]).done;
    assert.equal(released.code, 0, released.stderr);
    assert.equal(calls(shipped).length, 2, "the review of the release ran, with a pass of the same review on record");
    assert.equal(readText(join(shipped.home, "releases.jsonl")).includes(hidden[1]), false);
});

test("passed: a failing review with a hidden value still shows; only its pass is no stamp", async () => {
    const hidden = ["--token", ["made", "up", "value"].join("-")];
    const box = sandbox();
    assert.equal((await review(box)).code, 0);
    assert.equal((await cli(box, ["passed", "--match", "review"]).done).code, 0, "the review without a hidden value stamps");
    setPlan(box, { write: { verdict: "fail" } });
    const failed = await cli(box, ["review", "--", ...box.command, ...hidden]).done;
    assert.equal(failed.code, 1, failed.stderr);
    const after = await cli(box, ["passed", "--match", "review"]).done;
    assert.equal(after.code, 1, after.stdout);
    assert.match(after.stdout, /newest clean run failed, "shop: review", exit 1/);
    setPlan(box, { write: {} });
    assert.equal((await cli(box, ["review", "--", ...box.command, ...hidden, "--no-skip"]).done).code, 0);
    const still = await cli(box, ["passed", "--match", "review"]).done;
    assert.equal(still.code, 1, "a pass with a hidden value does not hide the failure before it");
    assert.match(still.stdout, /newest clean run failed, "shop: review", exit 1/);
});

test("review: a pass of the same words that was not a review, started with run, is no stamp for a review", async () => {
    const box = sandbox();
    const out = tempDir("review-run-out"), summary = join(tempDir("review-run-summary"), "summary");
    const env = { ...box.env, [reviewRun.OUT_ENV]: out, [reviewRun.SUMMARY_ENV]: summary, [reviewRun.HEAD_ENV]: head(box) };
    const words = ["run", "--label", "shop: review", "--", NODE, REVIEW_JOB, "--fail-on=high", "--", ...box.command];
    const byRun = await cli(box, words, { env }).done;
    assert.equal(byRun.code, 0, byRun.stderr);
    assert.notEqual(journal(box)[0].kind, "review");
    const ran = await review(box);
    assert.equal(ran.code, 0, ran.stderr);
    assert.doesNotMatch(ran.stderr, /skipped:/);
    assert.equal(calls(box).length, 2, "the review ran");
});

test("review rows: a not-checked review is never flaky; a pass and a fail on one commit are; reasons counts class review", async () => {
    const { flakyChecks } = await import("./flaky.mjs");
    const { reasonsReport } = await import("./reasons.mjs");
    const now = Date.parse("2026-03-02T12:00:00Z");
    const row = (exit, reason, minutes) => ({
        v: 1, label: "shop: review", project: "shop", projectKey: "shop", cwd: "/w/shop", cmd: "node review-run.mjs -- x",
        kind: "review", outcome: "ran", exit, head: "a".repeat(40), clean: true, runMin: 1,
        queuedAt: new Date(now - minutes * 60_000).toISOString(), endedAt: new Date(now - minutes * 60_000).toISOString(),
        ...(reason ? { reason: { class: reason } } : {}),
    });
    const notChecked = [row(0, null, 30), row(4, "not-checked", 20)];
    assert.deepEqual(flakyChecks(notChecked, { now }), []);
    assert.equal(flakyChecks([...notChecked, row(1, "review", 10)], { now }).length, 1);
    const report = reasonsReport([row(1, "review", 10), row(4, "not-checked", 5)], { now });
    assert.deepEqual(report.classes.map((c) => [c.class, c.failures]), [["review", 1], ["not-checked", 1]]);
});
