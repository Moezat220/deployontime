// End-to-end tests of `dotime-queue security`: the real cli.mjs, and the MCP tool queue_security through the real
// runner, with gitleaks, npm and osv-scanner replaced by small node scripts written here and put first on PATH. What
// each fake tool answers comes from a JSON file named in FAKE_TOOLS, and each call is logged to it, so a test can see
// which tools ran with which words. Nothing touches the network. Fake keys are built from parts at run time.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cleanEnv, git as testGit, isolateProcess, makeRepo, pause, tempDir, track, until } from "./testkit.mjs";

isolateProcess("security");
const { DEFAULTS, loadSettings, paths, timeZone } = await import("./settings.mjs");
const { kindOf } = await import("./kinds.mjs");
const { callTool, realToolDeps } = await import("../mcp/tools.mjs");
const { jobFiles } = await import("../mcp/jobs.mjs");
const { checkFolder, cmdSecurity, journalFields, parseSecurityArgs, scanExit, securityWords } = await import("./security.mjs");
const { repoTopOrWhy } = await import("./git.mjs");
const { CRASH_LINE, OUT_ENV, SUMMARY_FILE } = await import("./security-scan.mjs");

const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url)), NODE = process.execPath;
const SCANNER = fileURLToPath(new URL("./security-scan.mjs", import.meta.url));
const WIDE_OPEN = { loadPerCore: 1000, minFreeMemPct: 0, minFreeDiskGB: 0, minBatteryPct: 0 };
const fakeKey = () => ["gh", "p_", "Zy9Xw8Vu7Ts6", "Rq5Po4Nm3Lk2", "Ji1Hg0FeDcBa"].join("");

// The fake tools. Each reads FAKE_TOOLS for its answers and appends { tool, args } to the calls file beside it.
const FAKE = (tool) => `#!${NODE}
const fs = require("node:fs");
const config = JSON.parse(fs.readFileSync(process.env.FAKE_TOOLS, "utf8"));
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_TOOLS + ".calls", JSON.stringify({ tool: ${JSON.stringify(tool)}, args }) + "\\n");
const own = config[${JSON.stringify(tool)}] || {};
if (args[0] === "version" || args[0] === "--version") { console.log(own.version || "1.2.3"); process.exit(0); }
if (own.killParent) {
    // Wait like a working scanner, but never outlive the parent it stopped: exit once it is gone, or after 30 s.
    const parent = process.ppid;
    process.kill(parent, own.killParent);
    const started = Date.now();
    setInterval(() => { if (process.ppid !== parent || Date.now() - started > 30000) process.exit(0); }, 100);
    return;
}
if (${JSON.stringify(tool)} === "gitleaks") {
    const scope = args.includes("--staged") ? "staged" : args.includes("--pre-commit") ? "unstaged" : "history";
    const report = args.find((a) => a.startsWith("--report-path=")).slice(14);
    fs.writeFileSync(report, JSON.stringify(own[scope] || []));
    process.exit(own.exit || 0);
}
process.stdout.write(own.stdout || "");
process.stderr.write(own.stderr || "");
process.exit(own.status || 0);
`;

// Every fake tool must end with its test: one still running from this file's bin folders fails the file.
const bins = [];
const fakesLeft = () => {
    const ps = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" }).stdout ?? "";
    return ps.split("\n").filter((l) => bins.some((b) => l.includes(`${b}/`)));
};
after(async () => {
    try { await until(() => fakesLeft().length === 0, 5_000); } catch {
        const left = fakesLeft();
        for (const l of left) { try { process.kill(Number(l.trim().split(/\s+/)[0]), "SIGKILL"); } catch { /* already gone */ } }
        assert.fail(`fake tools still running after the tests (now stopped):\n${left.join("\n")}`);
    }
});

/** A state folder, a repository and a bin folder with the fake tools named in tools (gitleaks, npm, osv-scanner),
 *  first on PATH; answers: what they say. */
function sandbox({ tools = ["gitleaks", "npm"], answers = {}, files } = {}) {
    const home = tempDir("security-home");
    writeFileSync(join(home, "config.json"), JSON.stringify({ pollMs: 60, slots: DEFAULTS.slots, health: WIDE_OPEN, limits: { killGraceMs: 250 } }));
    const repo = makeRepo(join(tempDir("security-repo"), "shop"), files);
    const bin = tempDir("security-bin");
    bins.push(bin);
    for (const tool of tools) {
        writeFileSync(join(bin, tool), FAKE(tool));
        chmodSync(join(bin, tool), 0o755);
    }
    const config = join(tempDir("security-fake"), "tools.json");
    writeFileSync(config, JSON.stringify(answers));
    // git and node stay reachable; a real gitleaks, npm or osv-scanner on this computer does not.
    const PATH = [bin, dirname(NODE), "/usr/bin", "/bin"].join(":");
    return { home, repo, bin, config, env: cleanEnv(home, { PATH, FAKE_TOOLS: config }) };
}
const answer = (box, answers) => writeFileSync(box.config, JSON.stringify(answers));
const calls = (box) => {
    try { return readFileSync(`${box.config}.calls`, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
};
function cli(box, args, { cwd = box.repo } = {}) {
    const child = track(spawn(NODE, [CLI, ...args], { cwd, env: box.env, stdio: ["ignore", "pipe", "pipe"] }));
    const seen = { stdout: "", stderr: "" };
    child.stdout.on("data", (t) => { seen.stdout += t; });
    child.stderr.on("data", (t) => { seen.stderr += t; });
    return new Promise((resolve) => child.on("close", (code) => resolve({ code, ...seen })));
}
const journalText = (box) => { try { return readFileSync(join(box.home, "journal.jsonl"), "utf8"); } catch { return ""; } };
const journal = (box) => journalText(box).split("\n").filter(Boolean).map((l) => JSON.parse(l));
const leak = (key, file = "config.txt", commit = "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567") => ({
    RuleID: "github-pat", StartLine: 1, File: file, Commit: commit, Secret: key, Match: `token = "${key}"`, Line: key,
    Author: "tester", Email: "tester@example.com", Message: key, Fingerprint: `${commit}:${file}:github-pat:1`,
});
/** Gives the box's commands a temp folder of their own, so a test file running at the same time cannot add to it. */
const privateTemp = (box) => { const dir = tempDir("tmp"); box.env = { ...box.env, TMPDIR: dir }; return dir; };
const ownTempFolders = (dir = tmpdir()) => readdirSync(dir).filter((n) => n.startsWith("dotime-security-"));

test("security: a leaked key gives exit 1, class security, and the key is in no output and no journal line", async () => {
    const key = fakeKey();
    const box = sandbox({ answers: { gitleaks: { version: "8.30.1", history: [leak(key)], staged: [leak(key, "new.txt", "")] } } });
    const temp = privateTemp(box);
    const ran = await cli(box, ["security"]);
    assert.equal(ran.code, 1, ran.stderr);
    assert.match(ran.stdout, /^security: secrets: gitleaks 8\.30\.1, the whole history, staged and unstaged changes and new files; 2 secrets found$/m);
    assert.match(ran.stdout, /^secret: rule github-pat, file config\.txt, line 1, commit 0a1b2c3d$/m);
    assert.match(ran.stdout, /^security: dependencies: nothing to check, no lockfile at the top folder$/m);
    const [row] = journal(box);
    assert.equal(row.label, "shop: security");
    assert.equal(row.kind, "security");
    assert.equal(row.exit, 1);
    assert.deepEqual(row.reason, { class: "security" });
    assert.deepEqual(row.security, {
        secrets: 2, dependencies: { critical: 0, high: 0, moderate: 0, low: 0 }, notChecked: [], tools: { gitleaks: "8.30.1" },
        repoRules: false, failOn: "high",
    });
    for (const text of [ran.stdout, ran.stderr, journalText(box)]) {
        assert.equal(text.includes(key), false);
        assert.equal(text.includes("tester@example.com"), false);
    }
    // The private folder for the reports is gone again.
    assert.deepEqual(ownTempFolders(temp), []);
});

test("security: no lockfile and clean secrets exit 0; it is never skipped and never gives a pass stamp", async () => {
    const box = sandbox();
    const first = await cli(box, ["security"]);
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /^security: dependencies: nothing to check, no lockfile at the top folder$/m);
    assert.match(first.stdout, /^security: result: exit 0; nothing found$/m);
    const second = await cli(box, ["security"]);
    assert.equal(second.code, 0);
    assert.doesNotMatch(second.stderr, /skipped/);
    assert.deepEqual(journal(box).map((r) => r.outcome), ["ran", "ran"]);
    assert.equal(calls(box).filter((c) => c.tool === "gitleaks" && c.args[0] === "git").length, 6);
    const passed = await cli(box, ["passed"]);
    assert.equal(passed.code, 1);
    assert.match(passed.stdout, /^no stamp: no finished run on record/);
});

test("security: gitleaks missing is exit 4, class not-checked, and reasons lists it apart from test failures", async () => {
    const box = sandbox({ tools: [] });
    const ran = await cli(box, ["security"]);
    assert.equal(ran.code, 4, ran.stderr);
    assert.match(ran.stdout, /^security: secrets: not checked; gitleaks was not found on PATH$/m);
    const [row] = journal(box);
    assert.deepEqual(row.reason, { class: "not-checked" });
    assert.deepEqual(row.security.notChecked, ["secrets"]);
    const reasons = await cli(box, ["reasons", "--json"]);
    assert.deepEqual(JSON.parse(reasons.stdout).classes.map((c) => c.class), ["not-checked"]);
});

test("security: a repeated finding is never refused and never flaky, whatever passed on the same commit", async () => {
    const key = fakeKey();
    const box = sandbox();
    assert.equal((await cli(box, ["security"])).code, 0);
    answer(box, { gitleaks: { history: [leak(key)] } });
    for (let i = 0; i < 3; i++) assert.equal((await cli(box, ["security"])).code, 1);
    assert.deepEqual(journal(box).map((r) => r.exit), [0, 1, 1, 1]);
    const flaky = await cli(box, ["flaky"]);
    assert.match(flaky.stdout, /^flaky: none/);
    assert.deepEqual(JSON.parse((await cli(box, ["reasons", "--json"])).stdout).classes.map((c) => [c.class, c.failures]), [["security", 3]]);
});

test("security: npm audit runs on the lockfile only; --offline starts no dependency tool and leaves the check unchecked", async () => {
    const files = { "package.json": "{}\n", "package-lock.json": "{\"lockfileVersion\":3,\"packages\":{}}\n" };
    const report = JSON.stringify({ auditReportVersion: 2, vulnerabilities: {}, metadata: { vulnerabilities: { total: 0 } } });
    const box = sandbox({ files, answers: { npm: { version: "10.9.0", stdout: report } } });
    const ran = await cli(box, ["security"]);
    assert.equal(ran.code, 0, ran.stdout + ran.stderr);
    assert.deepEqual(calls(box).filter((c) => c.tool === "npm").map((c) => c.args), [
        ["--version"], ["audit", "--json", "--package-lock-only", "--ignore-scripts", "--no-update-notifier", "--offline=false",
            "--include=dev", "--include=optional", "--include=peer"],
    ]);
    const offline = await cli(box, ["security", "--offline"]);
    assert.equal(offline.code, 4);
    assert.match(offline.stdout, /^security: dependencies: not checked; --offline was given$/m);
    assert.equal(calls(box).filter((c) => c.tool === "npm").length, 2);
    answer(box, { npm: { stdout: JSON.stringify({ message: "request failed, reason: getaddrinfo ENOTFOUND registry.example.com", error: {} }), status: 1 } });
    const unreachable = await cli(box, ["security"]);
    assert.equal(unreachable.code, 4);
    assert.match(unreachable.stdout, /^security: dependencies: not checked; npm audit: the registry could not be reached \(ENOTFOUND\)$/m);
});

test("security: findings and a check that could not run give exit 1, and both are printed", async () => {
    const box = sandbox({ tools: ["gitleaks"], files: { "notes.txt": "x\n", "Cargo.lock": "# empty\n" } });
    answer(box, { gitleaks: { history: [leak(fakeKey())] } });
    const ran = await cli(box, ["security"]);
    assert.equal(ran.code, 1);
    assert.match(ran.stdout, /^security: dependencies: not checked; osv-scanner was not found on PATH, needed for Cargo\.lock$/m);
    assert.match(ran.stdout, /^security: result: exit 1; 1 secret, 0 advisories at or above high; not checked: dependencies$/m);
    assert.deepEqual(journal(box)[0].reason, { class: "security" });
});

test("security: a bad --fail-on, a bad --base or a folder outside git exit 2 before anything is journalled", async () => {
    const box = sandbox();
    const bad = [
        [["security", "--fail-on", "severe"], /^dotime-queue: --fail-on wants one of low, moderate, high, critical$/m],
        [["security", "--base", "no-such-branch"], /^dotime-queue: --base: "no-such-branch" names no commit in this repository$/m],
        [["security", "--base=--all"], /names no commit/],
        [["security", "--max-wait", "soon"], /--max-wait wants a number/],
        [["security", "--deep"], /^dotime-queue: unknown option --deep$/m],
    ];
    for (const [args, message] of bad) {
        const ran = await cli(box, args);
        assert.equal(ran.code, 2, args.join(" "));
        assert.match(ran.stderr, message);
    }
    const outside = await cli(box, ["security"], { cwd: tempDir("security-plain") });
    assert.equal(outside.code, 2);
    assert.match(outside.stderr, /not in a git repository/);
    assert.equal(journalText(box), "");
    assert.deepEqual(calls(box), []);
});

test("security: --base scans <base>..HEAD and the label given is kept, kind security", async () => {
    const box = sandbox();
    const base = testGit(box.repo, "rev-parse", "HEAD").trim();
    writeFileSync(join(box.repo, "more.txt"), "more\n");
    testGit(box.repo, "add", "more.txt");
    testGit(box.repo, "commit", "-q", "-m", "more");
    const ran = await cli(box, ["security", "--base", "HEAD~1", "--label", "shop: release security check"]);
    assert.equal(ran.code, 0, ran.stderr);
    const history = calls(box).find((c) => c.tool === "gitleaks" && c.args[0] === "git" && !c.args.includes("--staged") && !c.args.includes("--pre-commit"));
    assert.ok(history.args.includes(`--log-opts=--no-notes --diff-merges=first-parent ${base}..HEAD`), history.args.join(" "));
    const [row] = journal(box);
    assert.equal(row.label, "shop: release security check");
    assert.equal(row.kind, "security");
});

test("kindOf: a free-form run label keeps the old order, deploy first; no word makes a security job, only a given kind", () => {
    assert.equal(kindOf("shop: release security check", "make all"), "deploy");
    assert.equal(kindOf("shop: secret scan", "make all"), "other");
    assert.equal(kindOf("shop: nightly", "npm audit --json"), "other");
    assert.equal(kindOf("shop: nightly", "osv-scanner scan source ."), "other");
    assert.equal(kindOf("shop: unit tests", "gitleaks git ."), "test");
    assert.equal(kindOf("shop: nightly", "make all", "security"), "security");
});

test("kindOf: security tests and a command with audit in a path stay kind test", () => {
    assert.equal(kindOf("shop: security tests", "npm test"), "test");
    assert.equal(kindOf("shop: nightly", "node --test tools/audit/log.test.mjs"), "test");
    assert.equal(kindOf("shop: nightly", "npx vitest run src/audit"), "test");
});

test("journalFields: the reason is given only for a run that ended with the scanner's own code", () => {
    const summary = { exit: 1, security: { secrets: 1 } };
    assert.deepEqual(journalFields(summary, { exit: 1, outcome: "ran" }), { security: { secrets: 1 }, reason: { class: "security" } });
    assert.deepEqual(journalFields(summary, { exit: 143, outcome: "stopped" }), { security: { secrets: 1 } });
    assert.deepEqual(journalFields({ exit: 4, security: {} }, { exit: 4, outcome: "ran" }), { security: {}, reason: { class: "not-checked" } });
    assert.deepEqual(journalFields(null, { exit: 1, outcome: "ran" }), {});
    assert.deepEqual(parseSecurityArgs(["security", "--offline"], { maxWaitMin: 60 }), {
        label: null, base: null, failOn: "high", offline: true, full: false, maxWait: 60,
    });
    assert.equal(parseSecurityArgs(["security", "--base", "main", "--full"], { maxWaitMin: 60 }).full, true);
    assert.deepEqual(securityWords({ base: "main", full: true }), ["security", "--base=main", "--full"]);
    assert.deepEqual(securityWords({ base: "main", failOn: "low", offline: true, maxWait: 0 }), [
        "security", "--base=main", "--fail-on=low", "--offline", "--max-wait=0",
    ]);
});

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

test("security --base: an untouched lockfile is skipped with one line and recorded apart from not checked; --full runs it", async () => {
    const box = sandbox({ files: { "package.json": "{}\n", "package-lock.json": "{}\n", "src/app.js": "x\n" } });
    const clean = { auditReportVersion: 2, vulnerabilities: {}, metadata: { vulnerabilities: { total: 0 } } };
    answer(box, { npm: { version: "10.9.0", stdout: JSON.stringify(clean) } });
    writeFileSync(join(box.repo, "src", "app.js"), "y\n");
    const day = await cli(box, ["security", "--base", "HEAD"]);
    assert.equal(day.code, 0, day.stdout + day.stderr);
    assert.match(day.stdout, /^dependencies: skipped, no lockfile or manifest change since [0-9a-f]{8}; run without --base for the full check$/m);
    assert.match(day.stdout, /^security: result: exit 0; nothing found; skipped: dependencies$/m);
    assert.equal(calls(box).some((c) => c.tool === "npm" && c.args[0] === "audit"), false);
    const full = await cli(box, ["security", "--base", "HEAD", "--full"]);
    assert.equal(full.code, 0, full.stdout);
    assert.doesNotMatch(full.stdout, /skipped/);
    assert.match(full.stdout, /the whole history, staged and unstaged changes and new files/);
    assert.equal(calls(box).filter((c) => c.tool === "npm" && c.args[0] === "audit").length, 1);
    const [dayRow, fullRow] = journal(box);
    assert.deepEqual(dayRow.security.skipped, ["dependencies"]);
    assert.deepEqual(dayRow.security.notChecked, []);
    assert.equal(dayRow.reason, undefined);
    assert.equal(fullRow.security.skipped, undefined);
    // A manifest changed in the working tree runs the check with --base too.
    writeFileSync(join(box.repo, "package.json"), '{ "name": "shop" }\n');
    await cli(box, ["security", "--base", "HEAD"]);
    assert.equal(calls(box).filter((c) => c.tool === "npm" && c.args[0] === "audit").length, 2);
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

test("security: a scanner killed by a signal is exit 4, not checked, and the journal says stopped", async () => {
    const box = sandbox({ answers: { gitleaks: { killParent: "SIGTERM" } } });
    const temp = privateTemp(box);
    const ran = await cli(box, ["security"]);
    assert.equal(ran.code, 4, ran.stdout + ran.stderr);
    assert.match(ran.stderr + ran.stdout, /security: result: exit 4; not checked: the scan did not finish/);
    const [row] = journal(box);
    assert.equal(row.outcome, "stopped");
    assert.equal(row.signal, "SIGTERM");
    assert.deepEqual(ownTempFolders(temp), []);
});

test("security scan: with its folder unset or gone it makes its own and is not exit 1; a crash is exit 4", async () => {
    const box = sandbox();
    const scanner = (env) => new Promise((resolve) => {
        const child = track(spawn(NODE, [SCANNER], { cwd: box.repo, env, stdio: ["ignore", "pipe", "pipe"] }));
        let out = "";
        child.stdout.on("data", (t) => { out += t; });
        child.on("close", (code) => resolve({ code, out }));
    });
    const unset = await scanner(box.env);
    assert.equal(unset.code, 0, unset.out);
    const gone = await scanner({ ...box.env, [OUT_ENV]: join(tempDir("security-gone"), "removed") });
    assert.equal(gone.code, 0, gone.out);
    // A folder removed while the scan runs: the scanner's own error is not printed and the code is 4.
    const file = join(tempDir("security-file"), "plain.txt");
    writeFileSync(file, "x\n");
    const crash = await scanner({ ...box.env, [OUT_ENV]: file });
    assert.equal(crash.code, 4, crash.out);
    assert.equal(crash.out.trim(), CRASH_LINE);
});

test("security: an exit 1 that the scanner's summary does not give is exit 4; its own exit 1 stays 1", async () => {
    const repo = makeRepo(join(tempDir("security-exit"), "shop"));
    const ctx = { cwd: repo, settings: { maxWaitMin: 60 } };
    const said = [];
    const withSummary = (summary, exit) => async (args, more) => {
        if (summary) writeFileSync(join(more.jobEnv[OUT_ENV], SUMMARY_FILE), JSON.stringify(summary));
        return exit;
    };
    const security = { secrets: 1, dependencies: {}, notChecked: [], tools: {} };
    assert.equal(await cmdSecurity([], ctx, { say: (l) => said.push(l), run: withSummary(null, 1) }), 4);
    assert.ok(said.includes("security: result: exit 4; not checked: the scan did not finish"));
    assert.equal(await cmdSecurity([], ctx, { say: () => {}, run: withSummary({ exit: 4, security }, 1) }), 4);
    assert.equal(await cmdSecurity([], ctx, { say: () => {}, run: withSummary({ exit: 1, security }, 1) }), 1);
    assert.equal(await cmdSecurity([], ctx, { say: () => {}, run: withSummary(null, 75) }), 75);
    assert.equal(scanExit(0, null), 0);
    assert.equal(scanExit(124, null), 124);
});

test("security: a git that does not answer in time is not checked, never taken for a folder outside git", () => {
    const timedOut = () => ({ status: null, signal: "SIGTERM", error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }) });
    assert.deepEqual(repoTopOrWhy("/somewhere", { run: timedOut }), { slow: true });
    assert.deepEqual(repoTopOrWhy("/somewhere", { run: () => ({ status: 128, stdout: "", signal: null }) }), { outside: true });
    assert.deepEqual(repoTopOrWhy("/somewhere", { run: () => ({ status: 0, stdout: "/work/shop\n", signal: null }) }), { top: "/work/shop" });
    const box = sandbox();
    assert.equal(repoTopOrWhy(box.repo).top, testGit(box.repo, "rev-parse", "--show-toplevel").trim());
    const slow = checkFolder(box.repo, null, { top: () => ({ slow: true }) });
    assert.equal(slow.slow, true);
    assert.match(slow.error, /^security: not checked: git did not answer within 10 s/);
    assert.doesNotMatch(slow.error, /not in a git repository/);
    assert.match(checkFolder(box.repo, null, { top: () => ({ outside: true }) }).error, /not in a git repository/);
});
