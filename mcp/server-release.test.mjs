// queue_release end to end: dry runs, refusals, a release that deploys and verifies, a waiting release cancelled,
// and a lost release.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CANCEL_EXIT } from "../queue/exit-codes.mjs";
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ended, FOREVER, git } from "../queue/testkit.mjs";
import {
    cancelFiles, jobFilesOf, jobUntil, journalOf, MODERN_META, nodeCommand, requestOf, runJob, startServer, TASKS_META,
    taskUntil,
} from "./server.testkit.mjs";
import { goneReleaseJob, releaseJob, releaseSandbox } from "./server-release.testkit.mjs";

const liveCommit = (box) => { try { return readFileSync(join(box.live, "current.txt"), "utf8"); } catch { return null; } };

test("queue_release: dryRun is a job of dotime-queue release --dry-run; queue_job gives its text, outcome dry-run", async () => {
    const box = releaseSandbox();
    const server = startServer(box);
    const { id, started } = await releaseJob(server, box, { dryRun: true });
    assert.deepEqual(started.structuredContent, {
        jobId: id, state: "starting", label: "shop: release", command: ["dotime-queue", "release", "--dry-run"],
        cwd: realpathSync(box.repo), dryRun: true,
    });
    const request = requestOf(box, id);
    // No label given: the command makes its own default, so the words name none.
    assert.deepEqual([request.queueArgs, request.kind, request.dryRun, request.label], [["release", "--dry-run"], "release", true, "shop: release"]);
    const done = await jobUntil(server, id);
    const info = done.structuredContent;
    assert.deepEqual([info.exitCode, info.outcome, info.ok], [0, "dry-run", true]);
    assert.match(info.tail, /^release: dry run, nothing is run; repository \S+shop, commit [0-9a-f]{8}, tree clean$/m);
    assert.match(info.tail, /^release: \d+\. deploy: run limit \d+ min; command /m);
    assert.match(done.content[0].text, /, exit 0, outcome dry-run\n/);
    assert.equal(liveCommit(box), null, "nothing was deployed");
    await server.close();
});

test("queue_release: a dirty tree is refused, exit 5, outcome refused, and nothing is deployed", async () => {
    const box = releaseSandbox();
    writeFileSync(join(box.repo, "notes.txt"), "not committed\n");
    const server = startServer(box);
    const { id } = await releaseJob(server, box, { label: "shop: ship", maxWait: 5 });
    assert.deepEqual(requestOf(box, id).queueArgs, ["release", "--label=shop: ship", "--max-wait=5"]);
    const done = await jobUntil(server, id);
    const info = done.structuredContent;
    assert.deepEqual([info.exitCode, info.outcome, info.ok], [5, "refused", false]);
    assert.match(info.tail, /release: refused: exit 5; the working tree has uncommitted changes; .*nothing was deployed/);
    assert.match(done.content[0].text, /, exit 5, outcome refused\n/);
    assert.equal(liveCommit(box), null);
    await server.close();
});

test("queue_release: a release that deploys and verifies is released, exit 0, and the tasks extension gets it as a task", async () => {
    const box = releaseSandbox();
    const server = startServer(box);
    const head = git(box.repo, "rev-parse", "HEAD").trim();
    const { id, started } = await releaseJob(server, box, {}, TASKS_META);
    assert.equal(started.resultType, "task", JSON.stringify(started));
    const done = await taskUntil(server, id);
    assert.deepEqual([done.status, done.result.isError, done.statusMessage], ["completed", false, "finished, exit 0, outcome released"]);
    const info = done.result.structuredContent;
    assert.deepEqual([info.exitCode, info.outcome, info.ok, info.label], [0, "released", true, "shop: release"]);
    assert.match(info.tail, /release: released: commit [0-9a-f]{8} is live, verified on try 1/);
    assert.equal(liveCommit(box), head);
    const rows = journalOf(box);
    assert.deepEqual(rows.map((r) => [r.label, r.kind]), [["shop: release security", "security"], ["shop: release", "release"]]);
    await server.close();
});

test("queue_release: a waiting release leaves the line by its job id, and nothing is deployed", async () => {
    const box = releaseSandbox({ slots: 1 });
    const server = startServer(box);
    const holder = await runJob(server, box, { label: "shop: build site", command: nodeCommand(FOREVER) });
    await jobUntil(server, holder, (info) => info.state === "running");
    const { id } = await releaseJob(server, box, {});
    await jobUntil(server, id, (info) => info.state === "waiting");
    const left = await server.call("queue_cancel", { jobId: id });
    assert.equal(left.isError, false, left.content[0].text);
    assert.deepEqual([left.structuredContent.cancelled, left.structuredContent.jobId, left.structuredContent.was], [true, id, "waiting in line"]);
    const info = (await jobUntil(server, id)).structuredContent;
    assert.deepEqual([info.exitCode, info.outcome, info.ok], [5, "refused", false]);
    const ended = `the release job ended with exit ${CANCEL_EXIT} before its first step`;
    assert.match(info.tail, new RegExp(`^dotime-queue: release: refused: exit 5; ${ended}; nothing was deployed$`, "m"));
    assert.equal(liveCommit(box), null);
    // Nothing is stranded: the line is empty, no cancel request is left, and the release claim is let go of.
    assert.deepEqual((await server.call("queue_status", {})).structuredContent.line, []);
    assert.deepEqual(cancelFiles(box), []);
    assert.deepEqual(readdirSync(join(box.home, "release-locks")), []);
    await server.call("queue_cancel", { jobId: holder });
    await jobUntil(server, holder);
    await server.close();
});

test("queue_release: a repository without dotime.release.json ends exit 2, bad-config, and its task is an error", async () => {
    const box = releaseSandbox();
    git(box.repo, "rm", "-q", "dotime.release.json");
    git(box.repo, "commit", "-q", "-m", "no release config");
    const server = startServer(box);
    const { id, started } = await releaseJob(server, box, {}, TASKS_META);
    assert.equal(started.resultType, "task", JSON.stringify(started));
    const done = await taskUntil(server, id);
    assert.deepEqual([done.status, done.result.isError, done.statusMessage], ["completed", true, "finished, exit 2, outcome bad-config"]);
    const info = done.result.structuredContent;
    assert.deepEqual([info.exitCode, info.outcome, info.ok], [2, "bad-config", false]);
    assert.match(info.tail, /^dotime-queue: dotime\.release\.json: not found at the git top folder /m);
    assert.equal(liveCommit(box), null);
    await server.close();
});

test("queue_release: with no label, an odd folder name is left to the command's own default label, so a dry run works", async () => {
    const box = releaseSandbox();
    // A direction mark is refused in a given --label, but the command's own default label of a dry run takes it.
    const odd = join(dirname(box.repo), "shop‎web");
    git(box.repo, "clone", "-q", box.repo, odd);
    const server = startServer(box);
    const { id } = await releaseJob(server, { ...box, repo: odd }, { dryRun: true });
    const request = requestOf(box, id);
    assert.deepEqual([request.queueArgs, request.label], [["release", "--dry-run"], "shop‎web: release"]);
    const info = (await jobUntil(server, id)).structuredContent;
    assert.deepEqual([info.exitCode, info.outcome, info.ok], [0, "dry-run", true]);
    await server.close();
});

test("queue_release: a lost release, or one that ended with no release exit code, says the deploy may have run", async () => {
    const box = releaseSandbox();
    const server = startServer(box);
    const lost = "1a".repeat(12), killed = "2b".repeat(12);
    // rerunIfLost is never given by queue_release; a request that holds it anyway is still never started again.
    const lostFiles = goneReleaseJob(box, lost, { rerunIfLost: true });
    goneReleaseJob(box, killed, { exit: { exit: null, signal: "SIGKILL" } });
    const mayHaveRun = "the deploy may have run, and may still be running if only the runner died; check dotime-queue releases and "
        + "the live state before releasing again";
    const job = await server.call("queue_job", { jobId: lost });
    assert.equal(job.structuredContent.state, "lost");
    assert.ok(job.content[0].text.includes(`lost; the release was cut off: the machine restarted or the queue process died; ${mayHaveRun}`),
        job.content[0].text);
    for (const said of ["nothing ran to the end", "run it again", "started again"]) assert.equal(job.content[0].text.includes(said), false, said);
    const task = (await server.request("tasks/get", { taskId: lost, _meta: MODERN_META })).result;
    assert.equal(task.status, "failed");
    assert.ok(task.error.message.includes(mayHaveRun), task.error.message);
    const ended = await server.call("queue_job", { jobId: killed });
    assert.deepEqual([ended.structuredContent.exitCode, ended.structuredContent.outcome, ended.structuredContent.ok], [null, null, false]);
    assert.ok(ended.content[0].text.includes(`, exit none (signal SIGKILL), outcome unknown; ${mayHaveRun}`), ended.content[0].text);
    // The calls that start lost jobs again, queue_run and tasks/get above among them, never start a release again.
    const quick = await runJob(server, box, { label: "shop: lint", command: nodeCommand("") });
    await jobUntil(server, quick);
    assert.equal(existsSync(lostFiles.rerun), false, "the lost release is not started again");
    assert.equal(jobFilesOf(box).filter((name) => name.endsWith(".json")).length, 3, "no new job besides the one queue_run started");
    await server.close();
});
