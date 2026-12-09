// The review step of release: it lets the build and the deploy run or refuses them, what --dry-run and the
// started line say, and the previous release it names.
import { test } from "node:test";
import assert from "node:assert/strict";
import { REFUSED_EXIT } from "./exit-codes.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git as testGit } from "./testkit.mjs";
import { calls, cli, head, journal, newCommit, readText, releaseBox, review, setPlan } from "./review.testkit.mjs";

const { readReleases } = await import("./release-log.mjs");

const marks = (box) => { try { return readFileSync(join(box.fakes, "calls"), "utf8").split("\n").filter(Boolean); } catch { return []; } };

const releaseLog = (box) => readReleases(join(box.home, "releases.jsonl"));

test("release: a review that passes lets the build and the deploy run; the started line has the verdict and counts", async () => {
    const box = releaseBox({ write: { findings: [{ severity: "medium", title: "style" }] } });
    const ran = await cli(box, ["release"]).done;
    assert.equal(ran.code, 0, ran.stderr);
    assert.deepEqual(marks(box), ["build", "deploy"]);
    const [call] = calls(box);
    assert.equal(call.base, "", "a first release has no base");
    const started = releaseLog(box).find((r) => r.event === "started");
    assert.deepEqual(started.review, { verdict: "pass", critical: 0, high: 0, medium: 1, low: 0 });
    const rows = journal(box);
    assert.deepEqual(rows.filter((r) => r.kind === "review").map((r) => [r.label, r.nested, r.exit]), [["shop: review", true, 0]]);
    assert.equal(rows.filter((r) => r.kind === "security").length, 1, "the security step has its own journal line");
    assert.ok(rows.findIndex((r) => r.kind === "review") > rows.findIndex((r) => r.kind === "security"), "review runs after security");

    newCommit(box, "next\n");
    const next = await cli(box, ["release"]).done;
    assert.equal(next.code, 0, next.stderr);
    assert.equal(calls(box)[1].base, started.commit, "the base is the previous release");
});

test("release: a review that exits 1 or 4 refuses the release with exit 5; the build and the deploy never start", async () => {
    for (const [plan, why] of [[{ write: { verdict: "fail" } }, /review found a problem \(exit 1\)/], [{ exit: 0 }, /review was not checked \(exit 4\)/]]) {
        const box = releaseBox(plan);
        const ran = await cli(box, ["release"]).done;
        assert.equal(ran.code, 5, ran.stderr);
        assert.match(ran.stderr, why);
        assert.deepEqual(marks(box), []);
        const log = releaseLog(box);
        assert.equal(log.some((r) => r.event === "started"), false);
        assert.match(log.at(-1).reason, why);
    }
});

test("releases: a release refused at the review names the release that is live as its previous one", async () => {
    const box = releaseBox({ write: {} });
    assert.equal((await cli(box, ["release"]).done).code, 0);
    const first = head(box);
    newCommit(box, "next\n");
    setPlan(box, { write: { verdict: "fail" } });
    const refused = await cli(box, ["release"]).done;
    assert.equal(refused.code, 5, refused.stderr);
    const end = releaseLog(box).at(-1);
    assert.deepEqual([end.event, end.outcome, end.previous], ["end", "refused", first]);
    // A refusal before the job is queued, here of a dirty tree, names it too.
    writeFileSync(join(box.repo, "notes.txt"), "changed\n");
    assert.equal((await cli(box, ["release"]).done).code, 5);
    assert.equal(releaseLog(box).at(-1).previous, first);
    const list = await cli(box, ["releases"]).done;
    assert.equal(list.code, 0, list.stderr);
    const short = first.slice(0, 8);
    assert.match(list.stdout, new RegExp(`^refused: commit [0-9a-f]{8}, previous ${short}, .*review found a problem \\(exit 1\\)`, "m"));
    assert.match(list.stdout, new RegExp(`^refused: commit [0-9a-f]{8}, previous ${short}, .*uncommitted changes`, "m"));
    assert.match(list.stdout, /^released: commit [0-9a-f]{8}, previous none/m);
});

test("release --dry-run shows the review step and whether it would be skipped; an unknown field under review exits 2", async () => {
    const box = releaseBox({ write: {} }, { failOn: "medium" });
    const first = await cli(box, ["release", "--dry-run"]).done;
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /^release: 2\. review: would run; base none, fail-on medium; command .*review\.cjs$/m);
    assert.match(first.stdout, /^release: 3\. build: would run/m);
    assert.deepEqual(calls(box), []);
    assert.equal((await cli(box, ["review"]).done).code, 0);
    const second = await cli(box, ["release", "--dry-run"]).done;
    assert.equal(second.code, 0, second.stderr);
    assert.match(second.stdout, /^release: 2\. review: would be skipped, passed on commit [0-9a-f]{8}; base none, fail-on medium;/m);

    const bad = releaseBox({ write: {} }, { timeoutSec: 5 });
    for (const args of [["release"], ["release", "--dry-run"]]) {
        const ran = await cli(bad, args).done;
        assert.equal(ran.code, 2, ran.stderr);
        assert.match(ran.stderr, /dotime\.release\.json: review\.timeoutSec is not a known field; review has command and failOn/);
    }
    const noCommand = releaseBox({ write: {} });
    writeFileSync(join(noCommand.repo, "dotime.release.json"), JSON.stringify({ deploy: ["true"], review: { failOn: "high" } }));
    testGit(noCommand.repo, "commit", "-q", "-am", "no command");
    const missing = await cli(noCommand, ["release", "--dry-run"]).done;
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /review\.command needs a command as a list of words/);
    assert.deepEqual(marks(bad), []);
});

test("release: a review step that is refused after two failures refuses the release and says how to run it", async () => {
    const box = releaseBox({ write: { verdict: "fail" } });
    for (let i = 0; i < 2; i++) {
        const failed = await cli(box, ["release"]).done;
        assert.equal(failed.code, 5, failed.stderr);
        assert.match(failed.stderr, /review found a problem \(exit 1\)/);
    }
    const third = await cli(box, ["release"]).done;
    assert.equal(third.code, 5, third.stderr);
    assert.match(third.stderr,
        new RegExp(String.raw`review was refused \(exit ${REFUSED_EXIT}\): it failed twice on unchanged code; change the code, or run `));
    assert.match(third.stderr, /or run dotime-queue review --after-fix "<note>" and release again; nothing was deployed/);
    assert.equal(calls(box).length, 2, "the third review did not run");
    assert.deepEqual(marks(box), []);
    assert.match(releaseLog(box).at(-1).reason, new RegExp(String.raw`review was refused \(exit ${REFUSED_EXIT}\)`));
});

// ---- release: the base, the started line and the stamp ----

test("release: a previous release whose commit is not in the repository refuses the release, and --dry-run says so", async () => {
    const box = releaseBox({ write: {} });
    assert.equal((await cli(box, ["release"]).done).code, 0);
    const log = join(box.home, "releases.jsonl");
    writeFileSync(log, readText(log).replaceAll(head(box), "1".repeat(40)));
    newCommit(box, "next\n");
    const why = /the commit of the previous release, 11111111, is not in this repository/;
    const dry = await cli(box, ["release", "--dry-run"]).done;
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /^release: 2\. review: would be refused: the commit of the previous release, 11111111, is not in this repository/m);
    const ran = await cli(box, ["release"]).done;
    assert.equal(ran.code, 5, ran.stderr);
    assert.match(ran.stderr, why);
    assert.doesNotMatch(ran.stderr, /names no commit|review exited 2/);
    assert.match(releaseLog(box).at(-1).reason, why);
    assert.equal(calls(box).length, 1, "the review did not run");
    assert.deepEqual(marks(box), ["build", "deploy"], "nothing was built or deployed again");
});

test("release: the started line says skipped only for a review skipped on its stamp; one that ran with no result is not checked", async () => {
    const box = releaseBox({ write: {} });
    assert.equal((await cli(box, ["review"]).done).code, 0);
    const ran = await cli(box, ["release"]).done;
    assert.equal(ran.code, 0, ran.stderr);
    assert.equal(calls(box).length, 1, "the review of the release was skipped on the stamp");
    assert.deepEqual(releaseLog(box).find((r) => r.event === "started").review, { verdict: "pass", skipped: true });

    const { reviewLine, reviewRefusal } = await import("./release-job.mjs");
    const sha = "e".repeat(40);
    const summary = { verdict: "pass", critical: 0, high: 0, medium: 2, low: 1, commit: sha, base: null, failOn: "high" };
    assert.deepEqual(reviewLine({ exit: 0, summary: null, ran: false }), { verdict: "pass", skipped: true });
    assert.deepEqual(reviewLine({ exit: 0, summary, ran: true }), { verdict: "pass", critical: 0, high: 0, medium: 2, low: 1 });
    assert.deepEqual(reviewLine({ exit: 0, summary: null, ran: true }), { verdict: "not-checked" });
    assert.equal(reviewRefusal({ exit: 0, summary: null, ran: false }, "high", sha), null);
    assert.equal(reviewRefusal({ exit: 0, summary, ran: true }, "high", sha), null);
    const noResult = /review ran and left no result that could be read; not checked is never a pass/;
    assert.match(reviewRefusal({ exit: 0, summary: null, ran: true }, "high", sha), noResult);
    assert.match(reviewRefusal({ exit: 0, summary, ran: true }, "high", "f".repeat(40)), /review was of commit eeeeeeee, not of ffffffff/);
});
