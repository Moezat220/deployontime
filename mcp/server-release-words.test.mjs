// queue_release: its labels and words, the outcome word of each exit code, a slow git, and bad input refused before
// anything starts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ended, git, tempDir } from "../queue/testkit.mjs";
import { jobFilesOf, jobUntil, requestOf, SLOW_GIT, startServer } from "./server.testkit.mjs";
import { goneReleaseJob, releaseJob, releaseSandbox } from "./server-release.testkit.mjs";

test("queue_release: a finished release has flaky null, also when its journal lines would make any other job's check flaky", async () => {
    const box = releaseSandbox();
    const server = startServer(box);
    const { id } = await releaseJob(server, box, { dryRun: true });
    const dry = (await jobUntil(server, id)).structuredContent;
    assert.deepEqual([dry.outcome, Object.hasOwn(dry, "flaky"), dry.flaky], ["dry-run", true, null]);
    // A release job that ended 6, whose own line failed and whose label passed before on the same clean commit. The lines
    // carry no kind, so only queue_job's own rule for a release keeps flaky null here.
    const gone = "3c".repeat(12);
    const files = goneReleaseJob(box, gone, { exit: { exit: 6, signal: null } });
    const { queuePid, startedAt } = JSON.parse(readFileSync(files.pid, "utf8"));
    const head = git(box.repo, "rev-parse", "HEAD").trim();
    const line = (pid, exit, ago) => JSON.stringify({
        label: "shop: release", cmd: "dotime-queue release", project: "shop", cwd: box.repo, head, clean: true, outcome: "ran", exit, pid,
        queuedAt: new Date(startedAt).toISOString(), startedAt: new Date(startedAt).toISOString(), endedAt: new Date(Date.now() - ago).toISOString(),
    });
    writeFileSync(join(box.home, "journal.jsonl"), `${line(queuePid + 1, 0, 50_000)}\n${line(queuePid, 6, 40_000)}\n`);
    const ended = (await server.call("queue_job", { jobId: gone })).structuredContent;
    assert.deepEqual([ended.exitCode, ended.outcome, Object.hasOwn(ended, "flaky"), ended.flaky], [6, "rolled-back", true, null]);
    assert.equal(ended.state, "finished");
    await server.close();
});

test("queue_release: with no label, the default label is the git top folder's name, also when cwd is a folder below it", async () => {
    const box = releaseSandbox();
    const below = join(box.repo, "web", "pages");
    mkdirSync(below, { recursive: true });
    const server = startServer(box);
    const { id, started } = await releaseJob(server, { ...box, repo: below }, { dryRun: true });
    assert.deepEqual([started.structuredContent.label, started.structuredContent.cwd], ["shop: release", realpathSync(below)]);
    const request = requestOf(box, id);
    assert.deepEqual([request.queueArgs, request.label], [["release", "--dry-run"], "shop: release"]);
    const info = (await jobUntil(server, id)).structuredContent;
    assert.deepEqual([info.exitCode, info.outcome, info.label], [0, "dry-run", "shop: release"]);
    await server.close();
});

test("queue_release: a given label with spaces around it is trimmed in the job, its words and the request", async () => {
    const box = releaseSandbox();
    const server = startServer(box);
    const { id, started } = await releaseJob(server, box, { label: "  shop: ship  ", dryRun: true });
    assert.equal(started.structuredContent.label, "shop: ship");
    assert.deepEqual(started.structuredContent.command, ["dotime-queue", "release", "--label=shop: ship", "--dry-run"]);
    const request = requestOf(box, id);
    assert.deepEqual([request.queueArgs, request.label], [["release", "--label=shop: ship", "--dry-run"], "shop: ship"]);
    const info = (await jobUntil(server, id)).structuredContent;
    assert.deepEqual([info.exitCode, info.outcome, info.label], [0, "dry-run", "shop: ship"]);
    await server.close();
});

test("queue_release: a git that does not answer in time is refused as not checked, not as a folder outside git", async () => {
    const box = releaseSandbox();
    const server = startServer(box, { nodeArgs: SLOW_GIT });
    const out = await server.call("queue_release", { cwd: box.repo, dryRun: true });
    assert.equal(out.isError, true, JSON.stringify(out));
    assert.equal(out.content[0].text,
        "invalid arguments for queue_release: git did not answer within 10 s; run it again when the computer is less busy");
    assert.equal(out.content[0].text.includes("not in a git repository"), false);
    assert.deepEqual(jobFilesOf(box), [], "nothing was started");
    await server.close();
});

test("queue_release: each exit code of dotime-queue release has its outcome word, and a dry run is dry-run only on exit 0", async () => {
    const { releaseOutcome } = await import("./tools.mjs");
    const words = [[0, "released"], [5, "refused"], [6, "rolled-back"], [7, "not-restored"], [75, "gave-up"], [130, "left"], [2, "bad-config"]];
    for (const [exit, word] of words) assert.equal(releaseOutcome(exit), word, `exit ${exit}`);
    for (const exit of [1, 3, 8, 127, null]) assert.equal(releaseOutcome(exit), null, `exit ${exit}`);
    assert.deepEqual([releaseOutcome(0, true), releaseOutcome(5, true), releaseOutcome(2, true)], ["dry-run", "refused", "bad-config"]);
});

test("queue_release: its words are read back by dotime-queue release as the same label, wait and dry run", async () => {
    const { releaseWords } = await import("./tools.mjs");
    const { parseReleaseArgs } = await import("../queue/release.mjs");
    const settings = { maxWaitMin: 60 };
    const words = releaseWords({ label: "shop: --dry-run", maxWait: 0, dryRun: false });
    assert.deepEqual(words, ["release", "--label=shop: --dry-run", "--max-wait=0"]);
    assert.deepEqual(parseReleaseArgs(words.slice(1), settings), { dryRun: false, cwd: null, label: "shop: --dry-run", maxWait: 0 });
    const dry = releaseWords({ label: "shop: release", dryRun: true });
    assert.deepEqual(parseReleaseArgs(dry.slice(1), settings), { dryRun: true, cwd: null, label: "shop: release", maxWait: 60 });
});

test("queue_release: bad input is refused before anything starts, and no command can be passed", async () => {
    const box = releaseSandbox();
    const server = startServer(box);
    const plain = tempDir("mcp-release-plain");
    const refusals = [
        [{}, /^invalid arguments for queue_release: cwd is required$/],
        [{ cwd: "shop" }, /^invalid arguments for queue_release: cwd must be an absolute path, got "shop"$/],
        [{ cwd: box.repo, command: ["sh", "-c", "true"] }, /^invalid arguments for queue_release: unknown argument "command"$/],
        [{ cwd: box.repo, dryRun: "yes" }, /dryRun must be a boolean/],
        [{ cwd: box.repo, maxWait: -1 }, /maxWait must be at least 0/],
        [{ cwd: box.repo, label: "no colon here" }, /label must look like "<project>: <task>"/],
        [{ cwd: plain }, /^invalid arguments for queue_release: this folder is not in a git repository/],
    ];
    for (const [args, expected] of refusals) {
        const out = await server.call("queue_release", args);
        assert.equal(out.isError, true, JSON.stringify(args));
        assert.match(out.content[0].text, expected, JSON.stringify(args));
    }
    assert.deepEqual(jobFilesOf(box), [], "nothing was started");
    await server.close();
});
