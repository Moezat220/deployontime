// Where a security run is not what it seems: an untouched lockfile, a scanner killed or crashed, an exit 1 its
// summary does not give, and a git that does not answer in time.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { git as testGit, makeRepo, tempDir, track } from "./testkit.mjs";
import { answer, calls, cli, journal, NODE, ownTempFolders, privateTemp, sandbox } from "./security.testkit.mjs";

const { checkFolder, cmdSecurity, scanExit } = await import("./security.mjs");
const { repoTopOrWhy } = await import("./git.mjs");
const { CRASH_LINE, OUT_ENV, SUMMARY_FILE } = await import("./security-scan.mjs");

const SCANNER = fileURLToPath(new URL("./security-scan.mjs", import.meta.url));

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
