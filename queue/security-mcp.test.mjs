// The MCP tool queue_security through the real runner: the same command and redacted result as the CLI, and the
// review count, nested repositories and hidden passwords in both.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git as testGit, pause, tempDir } from "./testkit.mjs";
import { cli, fakeKey, journal, journalText, leak, sandbox } from "./security.testkit.mjs";

const { loadSettings, paths, timeZone } = await import("./settings.mjs");
const { callTool, realToolDeps } = await import("../mcp/tools.mjs");
const { jobFiles } = await import("../mcp/jobs.mjs");

/** The context the MCP server builds for a tool call, with the box's environment. */
function mcpContext(box) {
    return { settings: loadSettings(box.env), files: paths(box.env), tz: timeZone(box.env), ...realToolDeps(box.env) };
}
async function finished(box, id) {
    const exitFile = jobFiles(join(box.home, "mcp-jobs"), id).exit;
    for (const end = Date.now() + 30_000; Date.now() < end && !existsSync(exitFile);) await pause(100);
    return callTool("queue_job", { jobId: id }, mcpContext(box));
}

test("queue_security: starts the same command as the CLI and gives the same redacted result and exit code", async () => {
    const key = fakeKey();
    const box = sandbox({ answers: { gitleaks: { version: "8.30.1", history: [leak(key)] } } });
    const fromCli = await cli(box, ["security"]);
    const started = callTool("queue_security", { cwd: box.repo, wait: 5 }, mcpContext(box));
    assert.equal(started.isError, false, started.content[0].text);
    const id = started.structuredContent.jobId;
    const request = JSON.parse(readFileSync(jobFiles(join(box.home, "mcp-jobs"), id).request, "utf8"));
    assert.deepEqual(request.queueArgs, ["security", "--label=shop: security", "--max-wait=5"]);
    const job = await finished(box, id);
    const info = job.structuredContent;
    assert.equal(info.exitCode, fromCli.code);
    assert.equal(info.exitCode, 1);
    assert.equal(info.outcome, "ran");
    assert.equal(info.ok, false);
    assert.deepEqual(info.reason, { class: "security" });
    const [cliRow, mcpRow] = journal(box);
    assert.deepEqual(info.security, cliRow.security);
    assert.deepEqual(mcpRow.security, cliRow.security);
    assert.equal(mcpRow.label, cliRow.label);
    assert.equal(mcpRow.cmd, cliRow.cmd);
    assert.match(job.content[0].text, /; security: secrets 1, advisories critical 0, high 0, moderate 0, low 0\n/);
    assert.ok(info.tail.includes("secret: rule github-pat, file config.txt, line 1, commit 0a1b2c3d"), info.tail);
    assert.equal(JSON.stringify(job).includes(key), false);
    assert.equal(readFileSync(jobFiles(join(box.home, "mcp-jobs"), id).log, "utf8").includes(key), false);
});

test("queue_security: a bad base or a folder outside git is an argument error, and nothing is started", () => {
    const box = sandbox();
    const ctx = mcpContext(box);
    const bad = callTool("queue_security", { cwd: box.repo, base: "no-such-branch" }, ctx);
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /^invalid arguments for queue_security: --base: "no-such-branch" names no commit/);
    const plain = tempDir("security-mcp-plain");
    mkdirSync(join(plain, "sub"));
    const outside = callTool("queue_security", { cwd: join(plain, "sub") }, ctx);
    assert.match(outside.content[0].text, /this folder is not in a git repository/);
    assert.match(callTool("queue_security", { cwd: box.repo, failOn: "severe" }, ctx).content[0].text, /failOn must be one of low, moderate/);
    assert.equal(existsSync(join(box.home, "mcp-jobs")), false);
});

test("security: the review count goes to the journal and the MCP result, and the exit code stays", async () => {
    const box = sandbox({ files: { "notes.txt": "x\n" } });
    writeFileSync(join(box.repo, "checkout.js"), "new\n");
    const ran = await cli(box, ["security"]);
    assert.equal(ran.code, 0, ran.stdout);
    assert.match(ran.stdout, /^review: 1 changed file touches sign-in, payment, upload or secrets code: checkout\.js$/m);
    assert.equal(journal(box)[0].security.review, 1);
    const started = callTool("queue_security", { cwd: box.repo, base: "HEAD", full: true, wait: 5 }, mcpContext(box));
    assert.equal(started.isError, false, started.content[0].text);
    const request = JSON.parse(readFileSync(jobFiles(join(box.home, "mcp-jobs"), started.structuredContent.jobId).request, "utf8"));
    assert.deepEqual(request.queueArgs, ["security", "--label=shop: security", "--base=HEAD", "--full", "--max-wait=5"]);
    const job = await finished(box, started.structuredContent.jobId);
    assert.equal(job.structuredContent.exitCode, 0);
    assert.equal(job.structuredContent.security.review, 1);
    assert.match(job.content[0].text, /; security: secrets 0, advisories critical 0, high 0, moderate 0, low 0, review 1\n/);
});

test("security: a nested repository is named, counted in the journal and the MCP result, and the exit code stays", async () => {
    const box = sandbox({ files: { "notes.txt": "x\n" } });
    mkdirSync(join(box.repo, "vendor", "lib"), { recursive: true });
    testGit(join(box.repo, "vendor", "lib"), "init", "-q");
    writeFileSync(join(box.repo, "vendor", "lib", "a.txt"), "inside\n");
    const ran = await cli(box, ["security"]);
    assert.equal(ran.code, 0, ran.stdout);
    assert.match(ran.stdout, /^secrets: not scanned: nested repository vendor\/lib$/m);
    assert.equal(journal(box)[0].security.nestedRepos, 1);
    const started = callTool("queue_security", { cwd: box.repo, wait: 5 }, mcpContext(box));
    const job = await finished(box, started.structuredContent.jobId);
    assert.equal(job.structuredContent.exitCode, 0);
    assert.equal(job.structuredContent.security.nestedRepos, 1);
    assert.match(job.content[0].text, /, nested repositories not scanned 1\n/);
});

test("security: a password in the registry address reaches no output, journal line, summary or MCP result", async () => {
    const password = ["E", "HUNTER", "2", "PASS", "99"].join("");
    const url = `http://${["user", password].join(":")}@127.0.0.1:9/`;
    const files = { "package-lock.json": "{\"lockfileVersion\":3,\"packages\":{}}\n", ".npmrc": `registry=${url}\n` };
    const stdout = JSON.stringify({ message: `request to ${url}-/npm/v1/security/advisories/bulk failed, reason: ${password} ECONNREFUSED`, error: {} });
    const box = sandbox({ files, answers: { npm: { stdout, stderr: `npm warn audit request to ${url} failed\n`, status: 1 } } });
    const ran = await cli(box, ["security"]);
    assert.equal(ran.code, 4, ran.stdout + ran.stderr);
    assert.match(ran.stdout, /^security: dependencies: not checked; npm audit: the registry could not be reached \(ECONNREFUSED\)$/m);
    assert.match(ran.stdout, /^security: dependencies: rules from the repository are used: \.npmrc registry setting$/m);
    assert.equal(`${ran.stdout}${ran.stderr}${journalText(box)}`.includes(password), false);
    assert.equal(journal(box)[0].security.repoRules, true);
    const started = callTool("queue_security", { cwd: box.repo, wait: 5 }, mcpContext(box));
    const job = await finished(box, started.structuredContent.jobId);
    assert.equal(job.structuredContent.exitCode, 4);
    assert.equal(JSON.stringify(job).includes(password), false);
    assert.equal(readFileSync(jobFiles(join(box.home, "mcp-jobs"), started.structuredContent.jobId).log, "utf8").includes(password), false);
    assert.equal(journalText(box).includes(password), false);
});
