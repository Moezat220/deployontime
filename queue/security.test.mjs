// End-to-end tests of `dotime-queue security` through the real cli.mjs: findings, clean runs, missing tools, bad
// words and --base. The fake tools come from security.testkit.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { git as testGit, tempDir } from "./testkit.mjs";
import { answer, calls, cli, fakeKey, journal, journalText, leak, ownTempFolders, privateTemp, sandbox } from "./security.testkit.mjs";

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
