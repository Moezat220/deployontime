// queue_run end to end: a check runs or is skipped, private state and job files, exit codes and output, words
// passed as they are, the state folder, and the limit of jobs at once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { git, tempDir, track, until } from "../queue/testkit.mjs";
import { jobFilesOf, jobsFolder, jobUntil, NODE, nodeCommand, runJob, sandbox, startServer, untilFile } from "./server.testkit.mjs";

const { jobFiles, tailLines } = await import("./jobs.mjs");

test("queue_run: a check runs, the same check on the same commit is skipped, and queue_passed and queue_history see both", async () => {
    const box = sandbox();
    const server = startServer(box);
    const none = await server.call("queue_passed", { match: "unit tests", cwd: box.repo });
    assert.equal(none.structuredContent.stamp, false);
    assert.match(none.content[0].text, /^no stamp: no finished run on record/);
    const args = { label: "shop: unit tests", command: nodeCommand("console.log('all green')") };
    const first = await runJob(server, box, args);
    const ran = (await jobUntil(server, first)).structuredContent;
    assert.equal(ran.exitCode, 0);
    assert.equal(ran.outcome, "ran");
    assert.equal(ran.ok, true);
    assert.equal(ran.tail, "all green");
    const passed = await server.call("queue_passed", { match: "unit tests", cwd: box.repo });
    assert.equal(passed.structuredContent.stamp, true);
    assert.match(passed.content[0].text, /^stamp: commit [0-9a-f]{8}, passed 0 min ago by "shop: unit tests"/);
    const second = await runJob(server, box, args);
    const skipped = await jobUntil(server, second);
    assert.equal(skipped.structuredContent.outcome, "skipped");
    assert.equal(skipped.structuredContent.exitCode, 0);
    assert.equal(skipped.structuredContent.ok, true);
    assert.equal(skipped.structuredContent.stamp.head, passed.structuredContent.head);
    assert.match(skipped.content[0].text, /finished, exit 0, outcome skipped\nlast 1 lines of output:\ndotime-queue: skipped: "shop: unit tests"/);
    const third = await runJob(server, box, { ...args, noSkip: true });
    assert.equal((await jobUntil(server, third)).structuredContent.outcome, "ran");
    const history = await server.call("queue_history", { days: 1 });
    assert.match(history.content[0].text, /jobs 3$/m);
    assert.match(history.content[0].text, /^shop: jobs 3, failed 0, .*skipped 1/m);
    assert.equal(history.structuredContent.jobs, 3);
    const outside = await server.call("queue_passed", { match: "unit", cwd: tempDir("mcp-plain") });
    assert.equal(outside.content[0].text, "no stamp: this folder is not a git checkout");
    await server.close();
});

test("queue_run: the state folder and job files are private, and a key in the command is stored nowhere", async () => {
    const box = sandbox();
    // A fresh state folder, made by the server.
    const home = join(tempDir("mcp-fresh"), "state");
    mkdirSync(home);
    writeFileSync(join(home, "config.json"), readFileSync(join(box.home, "config.json")));
    chmodSync(home, 0o755);
    const fresh = { ...box, home, env: { ...box.env, DOTIME_HOME: home } };
    const server = startServer(fresh);
    const key = `fake${randomBytes(9).toString("hex")}`;
    writeFileSync(join(box.repo, "echo.js"), "console.log(process.argv[2].length)\n");
    git(box.repo, "add", "echo.js");
    git(box.repo, "commit", "-q", "-m", "echo");
    const args = { label: "shop: unit tests", command: [NODE, "echo.js", `--api-key=${key}`] };
    const started = await server.call("queue_run", { cwd: box.repo, ...args });
    assert.equal(started.content[0].text.includes(key), false);
    const id = started.structuredContent.jobId;
    await until(() => existsSync(jobFiles(jobsFolder(fresh), id).pid));
    track(JSON.parse(readFileSync(jobFiles(jobsFolder(fresh), id).pid, "utf8")).runnerPid, { group: true });
    const done = (await jobUntil(server, id)).structuredContent;
    assert.deepEqual([done.exitCode, done.tail], [0, String(`--api-key=${key}`.length)], "the job got the real words");
    const mode = (path) => statSync(path).mode & 0o777;
    assert.equal(mode(home), 0o700);
    assert.equal(mode(jobsFolder(fresh)), 0o700);
    assert.equal(mode(join(home, "journal.jsonl")), 0o600);
    const files = jobFiles(jobsFolder(fresh), id);
    for (const file of [files.request, files.log, files.pid, files.exit]) assert.equal(mode(file), 0o600, file);
    for (const file of [files.request, join(home, "journal.jsonl")]) assert.equal(readFileSync(file, "utf8").includes(key), false, file);
    assert.equal(JSON.parse(readFileSync(files.request, "utf8")).redacted, true);
    const passed = await server.call("queue_passed", { match: "unit tests", cwd: box.repo });
    assert.equal(passed.structuredContent.stamp, true);
    assert.equal(JSON.stringify(passed).includes(key), false);
    assert.match(passed.structuredContent.command, /"--api-key=\*\*\*"$/);
    const job = await server.call("queue_job", { jobId: id });
    assert.equal(JSON.stringify(job.structuredContent.command).includes(key), false);
    await server.close();
    assert.match(server.stderr(), /made the state folder .* private: mode 0755 -> 0700/);
});

test("queue_run: a failing command finishes with its own exit code, outcome ran, and its output", async () => {
    const box = sandbox();
    const server = startServer(box);
    const id = await runJob(server, box, { label: "shop: lint", command: nodeCommand("console.error('two problems'); process.exit(1)") });
    const failed = await jobUntil(server, id);
    assert.equal(failed.structuredContent.exitCode, 1);
    assert.equal(failed.structuredContent.outcome, "ran");
    assert.equal(failed.structuredContent.ok, false);
    assert.equal(failed.structuredContent.flaky, null);
    assert.match(failed.content[0].text, /^job [0-9a-f]{24} "shop: lint": finished, exit 1, outcome ran\nlast 1 lines of output:\ntwo problems$/);
    const short = await server.call("queue_job", { jobId: id, tailLines: 0 });
    assert.equal(short.content[0].text.includes("two problems"), false);
    await server.close();
});

test("queue_job: the job's output comes back without control characters, with its lines, tabs and text kept", async () => {
    const box = sandbox();
    const server = startServer(box);
    const script = String.raw`console.log("\u001b[31mred\u001b[0m\tcell"); console.log("\u001b]0;title\u0007two\u0007");`
        + String.raw` console.log("three\u009b\u202e")`;
    const id = await runJob(server, box, { label: "shop: lint", command: nodeCommand(script) });
    const done = await jobUntil(server, id);
    const { tail } = done.structuredContent;
    assert.equal(tail, "[31mred[0m\tcell\n]0;titletwo\nthree");
    assert.match(done.content[0].text, /\nlast 3 lines of output:\n\[31mred\[0m\tcell\n\]0;titletwo\nthree$/);
    assert.equal(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202e]/.test(done.content[0].text), false, done.content[0].text);
    await server.close();
});

test("queue_job: a failed job carries the reason from its journal line, a passed one has none", async () => {
    const box = sandbox();
    const server = startServer(box);
    const failedId = await runJob(server, box, {
        label: "shop: fetch", command: nodeCommand("console.error('Error: read ECONNRESET'); process.exit(1)"),
    });
    const failed = await jobUntil(server, failedId);
    assert.deepEqual(failed.structuredContent.reason, { class: "network", sign: "ECONNRESET" });
    const passedId = await runJob(server, box, { label: "shop: fetch", command: nodeCommand("process.exit(0)") });
    const passed = await jobUntil(server, passedId);
    assert.equal(passed.structuredContent.exitCode, 0);
    assert.equal("reason" in passed.structuredContent, false);
    await server.close();
});

test("queue_job: a check that passed and then failed on the same clean commit is flaky; its pass is not", async () => {
    const box = sandbox();
    const server = startServer(box);
    const runs = join(tempDir("mcp-flaky"), "runs");
    const script = `const fs = require("node:fs"); const seen = fs.existsSync(${JSON.stringify(runs)}); `
        + `fs.writeFileSync(${JSON.stringify(runs)}, "x"); process.exit(seen ? 1 : 0)`;
    const args = { label: "shop: unit tests", command: nodeCommand(script), noSkip: true };
    const passed = (await jobUntil(server, await runJob(server, box, args))).structuredContent;
    assert.deepEqual([passed.exitCode, passed.flaky], [0, null]);
    const failed = await jobUntil(server, await runJob(server, box, args));
    const note = "flaky: this check passed and failed on the same commit once in 14 days, last 0 min ago; "
        + "the failure may not come from your change";
    assert.equal(failed.structuredContent.exitCode, 1);
    assert.deepEqual(failed.structuredContent.flaky, {
        mixedCommits: 1, passes: 1, fails: 1, lastEndedAt: failed.structuredContent.flaky.lastEndedAt, note,
    });
    assert.match(failed.structuredContent.flaky.lastEndedAt, /^\d{4}-\d\d-\d\dT/);
    assert.match(failed.content[0].text, new RegExp(`^job [0-9a-f]{24} "shop: unit tests": finished, exit 1, outcome ran; ${note}\n`));
    await server.close();
});

test("queue_run: words that look like flags or shell code reach the command as they are", async () => {
    const box = sandbox();
    const server = startServer(box);
    const words = ["--label", "$(touch hacked)", "a b; rm -rf x", "*", "--"];
    const script = "console.log(JSON.stringify(process.argv.slice(1)))";
    const id = await runJob(server, box, { label: "--odd: build words", command: [NODE, "-e", script, "--", ...words], kind: "build", maxRunMin: 5 });
    const done = await jobUntil(server, id);
    assert.equal(done.structuredContent.exitCode, 0);
    assert.deepEqual(JSON.parse(done.structuredContent.tail), words);
    assert.equal(existsSync(join(box.repo, "hacked")), false);
    await server.close();
});

test("queue_run: a relative DOTIME_HOME is made absolute where the server starts, so the job uses the same state folder", async () => {
    const box = sandbox();
    const env = { ...box.env, DOTIME_HOME: basename(box.home) };
    const server = startServer(box, { cwd: dirname(box.home), env });
    const id = await runJob(server, box, { label: "shop: build pages", command: nodeCommand("console.log('built')") });
    const done = await jobUntil(server, id);
    assert.deepEqual([done.structuredContent.exitCode, done.structuredContent.outcome], [0, "ran"]);
    assert.equal(existsSync(join(box.home, "journal.jsonl")), true);
    assert.equal(existsSync(join(box.repo, basename(box.home))), false, "no second state folder inside the job's folder");
    await server.close();
});

test("queue_run: past mcpMaxJobs jobs that still wait or run, a further one is refused until one has finished", async () => {
    const box = sandbox({ mcpMaxJobs: 1 });
    const server = startServer(box);
    const flag = join(tempDir("mcp-flag"), "go");
    const first = await runJob(server, box, { label: "shop: build site", command: nodeCommand(untilFile(flag)) });
    const filesBefore = jobFilesOf(box).length;
    const refused = await server.call("queue_run", { label: "shop: build docs", command: nodeCommand("1"), cwd: box.repo });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /^queue_run refused: 1 jobs started here are still waiting or running, and mcpMaxJobs in config\.json allows 1;/);
    assert.equal(jobFilesOf(box).length, filesBefore, "nothing was started");
    writeFileSync(flag, "");
    await jobUntil(server, first);
    const later = await runJob(server, box, { label: "shop: build docs", command: nodeCommand("1") });
    assert.equal((await jobUntil(server, later)).structuredContent.exitCode, 0);
    await server.close();
});
