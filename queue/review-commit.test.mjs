// The folder and the commit that are reviewed: the git top folder, --cwd of another repository or a linked
// worktree, and a HEAD that moved while the command ran.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git as testGit, makeRepo, tempDir, until } from "./testkit.mjs";
import { calls, cli, FAKE_REVIEW, head, journal, newCommit, NODE, releaseBox, review, reviewJob, sandbox, setPlan } from "./review.testkit.mjs";

const topOf = (dir) => testGit(dir, "rev-parse", "--show-toplevel").trim();

// ---- the folder and the commit that are reviewed ----

test("release --cwd from another repository: the review runs at the top folder of the released one, on its commit", async () => {
    const box = releaseBox({ write: {} });
    const other = makeRepo(join(tempDir("review-other"), "other"), { "other.txt": "other\n" });
    const ran = await cli(box, ["release", "--cwd", box.repo], { cwd: other }).done;
    assert.equal(ran.code, 0, ran.stderr);
    const [call] = calls(box);
    assert.equal(call.cwd, topOf(box.repo), "the review command starts in the released repository");
    assert.equal(call.commit, head(box));
    assert.notEqual(call.commit, testGit(other, "rev-parse", "HEAD").trim());
    const row = journal(box).find((r) => r.kind === "review");
    assert.equal(row.head, head(box));
    assert.equal(row.review.commit, row.head, "the journal line and the review name one commit");
});

test("review from a subfolder: the command starts at the git top folder, where a relative command resolves", async () => {
    const box = sandbox({ files: { "notes.txt": "first\n", "tools/review.cjs": FAKE_REVIEW, "src/deep/a.txt": "a\n" } });
    const deep = join(box.repo, "src", "deep");
    const ran = await cli(box, ["review", "--", NODE, "tools/review.cjs"], { cwd: deep }).done;
    assert.equal(ran.code, 0, ran.stderr);
    assert.equal(calls(box)[0].cwd, topOf(box.repo));
    assert.equal(journal(box)[0].cwd, topOf(box.repo));
    writeFileSync(join(box.repo, "dotime.release.json"), JSON.stringify({ deploy: ["true"], review: { command: [NODE, "tools/review.cjs", "committed"] } }));
    testGit(box.repo, "add", "dotime.release.json");
    testGit(box.repo, "commit", "-q", "-m", "config");
    const fromConfig = await cli(box, ["review"], { cwd: deep }).done;
    assert.equal(fromConfig.code, 0, fromConfig.stderr);
    assert.deepEqual(calls(box)[1].argv, ["committed"]);
    assert.equal(calls(box)[1].cwd, topOf(box.repo));
    assert.equal(calls(box)[1].commit, head(box));
});

test("review: HEAD that moved while the command ran is not checked, exit 4, and gives no stamp", async () => {
    const box = sandbox();
    const go = join(box.fakes, "go");
    setPlan(box, { write: {}, waitFor: go });
    const first = head(box);
    const running = cli(box, ["review", "--", ...box.command]);
    await until(() => existsSync(`${box.planFile}.pid`));
    const moved = newCommit(box, "moved\n");
    writeFileSync(go, "");
    const ran = await running.done;
    assert.equal(ran.code, 4, ran.stderr);
    assert.equal(calls(box)[0].commit, first);
    assert.match(ran.stdout, new RegExp(`^review: not checked: HEAD moved from ${first.slice(0, 8)} to ${moved.slice(0, 8)} while the review ran;`, "m"));
    const [row] = journal(box);
    assert.equal(row.exit, 4);
    assert.equal(row.review.verdict, "not-checked");
    assert.deepEqual(row.reason, { class: "not-checked" });
    assert.equal((await cli(box, ["passed", "--match", "review"]).done).code, 1, "no stamp");
    setPlan(box, { write: {} });
    const again = await review(box);
    assert.equal(again.code, 0, again.stderr);
    assert.equal(calls(box).length, 2, "the next review runs");
    assert.equal(calls(box)[1].commit, moved);
});

test("review job: HEAD that is not the commit the review was started for is not checked, and the command never starts", () => {
    const box = sandbox();
    const elsewhere = reviewJob(box, { expected: "0".repeat(40) });
    assert.equal(elsewhere.status, 4, elsewhere.stderr);
    const why = `^review: not checked: HEAD is at ${head(box).slice(0, 8)}, not at 00000000, the commit the review was started for;`;
    assert.match(elsewhere.stdout, new RegExp(why, "m"));
    assert.deepEqual(calls(box), [], "the command was not started");
    const none = reviewJob(box);
    assert.equal(none.status, 2, none.stderr);
    assert.match(none.stderr, /review job: started with words it does not understand/);
    assert.deepEqual(calls(box), []);
    const right = reviewJob(box, { expected: head(box) });
    assert.equal(right.status, 0, right.stderr);
    assert.equal(calls(box).length, 1);
});

test("release --cwd of a linked worktree at another commit: the review is of the worktree's commit, in its folder", async () => {
    const box = releaseBox({ write: {} });
    const side = join(tempDir("review-worktree"), "side");
    testGit(box.repo, "worktree", "add", "-q", "-b", "side", side);
    writeFileSync(join(side, "notes.txt"), "side\n");
    testGit(side, "commit", "-q", "-am", "side");
    const sideHead = testGit(side, "rev-parse", "HEAD").trim();
    assert.notEqual(sideHead, head(box));
    const ran = await cli(box, ["release", "--cwd", side]).done;
    assert.equal(ran.code, 0, ran.stderr);
    const [call] = calls(box);
    assert.equal(call.cwd, topOf(side));
    assert.equal(call.commit, sideHead);
    const row = journal(box).find((r) => r.kind === "review");
    assert.equal(row.head, sideHead);
    assert.equal(row.review.commit, sideHead);
    const main = await cli(box, ["review"]).done;
    assert.equal(main.code, 0, main.stderr);
    assert.equal(calls(box).length, 2, "the main checkout's review is not skipped on the worktree's");
    assert.equal(calls(box)[1].commit, head(box));
    assert.equal(calls(box)[1].cwd, topOf(box.repo));
});
