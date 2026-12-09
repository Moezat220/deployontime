// --kind and the repeated-failure stop, and the flaky note on a check that passed and failed on one commit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { REFUSED_EXIT } from "./exit-codes.mjs";
import { countingJob, journal, NODE, OTHER_HEAD, runAt, sandbox } from "./run.testkit.mjs";

const { EXIT } = await import("./run.mjs");

test("run: an unknown --kind, or --kind release on a command that is not the release job, exits 2 with no journal line", async () => {
    const box = sandbox();
    const bogus = await runAt(box, ["run", "--label", "shop-api: e2e", "--kind=bogus", "--", NODE, "-e", "process.exit(0)"]);
    assert.deepEqual([bogus.code, bogus.said], [EXIT.usage, ["--kind must be one of test, lint, build, deploy, security, release, debug, other"]]);
    const release = await runAt(box, ["run", "--label", "shop-api: ship", "--kind", "release", "--", NODE, "-e", "process.exit(0)"]);
    assert.equal(release.code, EXIT.usage);
    assert.match(release.said[0], /^--kind release is kept for the queue's own release job/);
    assert.deepEqual(journal(box), []);
});

test("run: a check that failed twice is still refused under --kind security or Security, which is stored lower case", async () => {
    const box = sandbox();
    const failing = (kind) => ["run", "--label", "shop-api: audit", "--kind", kind, "--", NODE, "-e", "process.exit(1)"];
    assert.equal((await runAt(box, failing("Security"))).code, 1);
    assert.equal((await runAt(box, failing("security"))).code, 1);
    assert.equal((await runAt(box, failing("security"))).code, EXIT.refused);
    assert.equal((await runAt(box, failing("Security"))).code, EXIT.refused);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.kind]), [
        ["ran", "security"], ["ran", "security"], ["refused", "security"], ["refused", "security"],
    ]);
});

// ---- the flaky note ----

const FLAKY_ONCE = "flaky: this check passed and failed on the same commit once in 14 days, last 0 min ago; "
    + "the failure may not come from your change";

test("run: a failed run of a check that passed on the same clean commit prints the flaky note, with its own exit code", async () => {
    const box = sandbox(), job = countingJob(), args = job.args("shop-api: unit tests", { flags: ["--no-skip"] });
    assert.deepEqual((await runAt(box, args)).said, []);
    job.failWith(5);
    const failed = await runAt(box, args);
    assert.deepEqual([failed.code, failed.said], [5, [FLAKY_ONCE]]);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit]), [["ran", 0], ["ran", 5]]);
    // A failed run's line carries a reason; the passing run's line has no such field.
    assert.deepEqual(journal(box).map((line) => line.reason?.class ?? ("reason" in line ? "present" : null)), [null, "unknown"]);
});

test("run: a failed run of a check that is not flaky prints nothing extra, and a pass never prints the note", async () => {
    const box = sandbox(), job = countingJob(), args = job.args("shop-api: unit tests", { flags: ["--no-skip"] });
    const ran = (options) => runAt(box, args, options).then((r) => [r.code, r.said]);
    job.failWith(5);
    assert.deepEqual(await ran(), [5, []]);
    // A pass on another commit, or one that began with uncommitted changes, does not make it flaky.
    job.failWith(0);
    assert.deepEqual(await ran({ head: OTHER_HEAD }), [0, []]);
    assert.deepEqual(await ran({ clean: false }), [0, []]);
    job.failWith(5);
    assert.deepEqual(await ran(), [5, []]);
    // A pass of a check that is flaky now still prints nothing; its next failure does.
    job.failWith(0);
    assert.deepEqual(await ran(), [0, []]);
    job.failWith(5);
    assert.deepEqual(await ran(), [5, [FLAKY_ONCE]]);
});

test(`run: the repeated-failure refusal names the flaky note when the check is flaky, and stays exit ${REFUSED_EXIT}`, async () => {
    const box = sandbox(), job = countingJob(), args = job.args("shop-api: unit tests", { flags: ["--no-skip"] });
    job.failWith(5);
    for (const attempt of [1, 2]) assert.equal((await runAt(box, args)).code, 5, `attempt ${attempt}`);
    const plain = await runAt(box, args);
    assert.equal(plain.code, EXIT.refused);
    assert.match(plain.said.at(-1), new RegExp(String.raw`^refused: exit ${REFUSED_EXIT}; same check failed twice on unchanged code: .*to run it anyway$`));
    const flakyBox = sandbox();
    job.failWith(0);
    await runAt(flakyBox, args);
    job.failWith(5);
    for (const attempt of [1, 2]) assert.equal((await runAt(flakyBox, args)).code, 5, `attempt ${attempt}`);
    const refused = await runAt(flakyBox, args);
    assert.equal(refused.code, EXIT.refused);
    assert.match(refused.said.at(-1),
        new RegExp(String.raw`^refused: exit ${REFUSED_EXIT}; same check failed twice on unchanged code: .*to run it anyway; flaky: `));
    assert.equal(refused.said.at(-1).endsWith(`; ${FLAKY_ONCE}`), true);
    assert.equal(job.runs(), 5);
});
