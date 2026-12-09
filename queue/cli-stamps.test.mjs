// Pass stamps and the repeated-failure stop end to end: passed, skipped checks, --after-fix and --no-skip, and the
// history and flaky lists they feed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { REFUSED_EXIT } from "./exit-codes.mjs";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { git as testGit, makeRepo, tempDir } from "./testkit.mjs";
import { CLI, cli, J, journal, NODE, sandbox } from "./cli.testkit.mjs";

test("run: the same check is refused after failing twice, unless --after-fix is given", async () => {
    const box = sandbox(), failing = ["--", NODE, "-e", "process.exit(4)"], label = ["--label", "shop-api: integration suite"];
    for (const attempt of [1, 2]) assert.equal((await cli(box, ["run", ...label, ...failing])).code, 4, `attempt ${attempt}`);
    const refused = await cli(box, ["run", ...label, ...failing]);
    assert.equal(refused.code, REFUSED_EXIT);
    assert.equal(refused.stderr.startsWith(
        `dotime-queue: refused: exit ${REFUSED_EXIT}; same check failed twice on unchanged code: "shop-api: integration suite", exit 4 at `,
    ), true);
    assert.equal(refused.stderr.includes("--after-fix"), true);
    const allowed = await cli(box, ["run", ...label, "--after-fix", "raised the database pool size", ...failing]);
    assert.equal(allowed.code, 4);
    assert.equal(allowed.stderr, 'dotime-queue: --after-fix accepted: note "raised the database pool size", the check had failed twice on unchanged code\n');
    assert.deepEqual(
        journal(box).map((line) => [line.outcome, line.exit, line.afterFix ?? null]),
        [["ran", 4, null], ["ran", 4, null], ["refused", REFUSED_EXIT, null], ["ran", 4, "raised the database pool size"]],
    );
});

test("run: an edit to the script it runs lifts the refusal", async () => {
    const box = sandbox(), script = join(box.work, "check.mjs"), args = ["run", "--label", "docs-site: link check", "--", NODE, script];
    writeFileSync(script, "process.exit(6);\n");
    assert.deepEqual([(await cli(box, args)).code, (await cli(box, args)).code, (await cli(box, args)).code], [6, 6, REFUSED_EXIT]);
    writeFileSync(script, "process.exit(0);\n");
    assert.equal((await cli(box, args)).code, 0);
});

test("history and passed: a journal label that holds control characters is printed without them", async () => {
    const box = sandbox(), repo = makeRepo(join(box.work, "shop-api"), { "src/cart.js": "export const items = [];\n" });
    assert.equal((await cli(box, ["run", "--label", "shop-api: integration suite", "--", NODE, "-e", "process.exit(0)"], { cwd: repo })).code, 0);
    const rows = journal(box).map((row) => ({ ...row, label: "shop-api: integration\u001b]0;owned\u0007 suite\u001b[2J" }));
    writeFileSync(join(box.home, "journal.jsonl"), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
    const history = await cli(box, ["history"], { cwd: repo });
    const passed = await cli(box, ["passed", "--match", "integration"], { cwd: repo });
    assert.deepEqual([history.code, passed.code], [0, 0], history.stderr + passed.stderr);
    assert.match(passed.stdout, /by "shop-api: integration\]0;owned suite\[2J"/);
    for (const shown of [history.stdout, passed.stdout]) {
        assert.equal(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(shown), false, JSON.stringify(shown));
    }
});

test("history and passed: a journal label that holds a line break is printed on the one line it belongs to", async () => {
    const box = sandbox(), repo = makeRepo(join(box.work, "shop-api"), { "src/cart.js": "export const items = [];\n" });
    assert.equal((await cli(box, ["run", "--label", "shop-api: integration suite", "--", NODE, "-e", "process.exit(0)"], { cwd: repo })).code, 0);
    const forged = "shop-api: integration\ndotime-queue: refused: forged\r\tsuite\u2028end\u2029";
    const rows = journal(box).map((row) => ({ ...row, label: forged }));
    writeFileSync(join(box.home, "journal.jsonl"), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
    const passed = await cli(box, ["passed", "--match", "integration"], { cwd: repo });
    const history = await cli(box, ["history"], { cwd: repo });
    assert.deepEqual([passed.code, history.code], [0, 0], passed.stderr + history.stderr);
    assert.equal(passed.stdout.split("\n").length, 2, JSON.stringify(passed.stdout));
    assert.match(passed.stdout, /by "shop-api: integration dotime-queue: refused: forged  suite end "/);
    for (const shown of [passed.stdout, history.stdout]) {
        assert.equal(/^dotime-queue: refused/m.test(shown), false, JSON.stringify(shown));
        assert.equal(/[\r\t\u2028\u2029]/.test(shown), false, JSON.stringify(shown));
    }
});

test("passed: finds a stamp for a clean commit that passed, and none once the tree changes", async () => {
    const box = sandbox(), repo = makeRepo(join(box.work, "shop-api"), { "src/cart.js": "export const items = [];\n" });
    const none = await cli(box, ["passed", "--cwd", repo]);
    assert.deepEqual([none.code, none.stdout], [1, "no stamp: no finished run on record, project shop-api\n"]);
    assert.equal((await cli(box, ["run", "--label", "shop-api: integration suite", "--", NODE, "-e", "process.exit(0)"], { cwd: repo })).code, 0);
    const found = await cli(box, ["passed", "--match", "integration"], { cwd: repo });
    assert.equal(found.code, 0);
    assert.equal(
        new RegExp('^stamp: commit [0-9a-f]{8}, passed 0 min ago by "shop-api: integration suite", command .+, '
            + "run time 0 min, tree clean at start, finished \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC\\n$").test(found.stdout),
        true,
    );
    assert.deepEqual([(await cli(box, ["passed", "--match", "lint", "--cwd", repo])).code, (await cli(box, ["passed", "--cwd", box.work])).code], [1, 1]);
    writeFileSync(join(repo, "src", "cart.js"), "export const items = [1];\n");
    const dirty = await cli(box, ["passed", "--cwd", repo]);
    assert.deepEqual([dirty.code, dirty.stdout], [1, "no stamp: the working tree has uncommitted changes\n"]);
});

test("passed and run: an edit hidden from git status gives no stamp and no skip, whichever trick hides it", async () => {
    // The committed check fails; the hidden edit makes it pass. Such a pass must never vouch for the commit.
    const check = 'const fs = require("node:fs"); console.log("checked");\n'
        + 'process.exit(fs.existsSync("override.json") || require("./cart.json").ok ? 0 : 1);\n';
    const passCart = (repo) => writeFileSync(join(repo, "cart.json"), '{ "ok": true }\n');
    for (const [trick, hide, edit] of [
        ["skip-worktree", (repo) => testGit(repo, "update-index", "--skip-worktree", "cart.json"), passCart],
        ["assume-unchanged", (repo) => testGit(repo, "update-index", "--assume-unchanged", "cart.json"), passCart],
        ["status.showUntrackedFiles=no", (repo) => testGit(repo, "config", "status.showUntrackedFiles", "no"),
            (repo) => writeFileSync(join(repo, "override.json"), "{}\n")],
    ]) {
        const box = sandbox(), repo = makeRepo(join(box.work, "shop-api"), { "check.js": check, "cart.json": '{ "ok": false }\n' });
        const args = ["run", "--label", "shop-api: unit tests", "--", NODE, "check.js"];
        assert.equal((await cli(box, args, { cwd: repo })).code, 1, `${trick}: the committed check fails`);
        hide(repo);
        edit(repo);
        assert.equal(testGit(repo, "status", "--porcelain"), "", `${trick}: plain git status shows nothing`);
        const first = await cli(box, args, { cwd: repo });
        assert.deepEqual([first.code, first.stdout], [0, "checked\n"], trick);
        const stamp = await cli(box, ["passed", "--cwd", repo]);
        assert.deepEqual([stamp.code, stamp.stdout], [1, "no stamp: the working tree has uncommitted changes\n"], trick);
        const again = await cli(box, args, { cwd: repo });
        assert.deepEqual([again.code, again.stdout, again.stderr], [0, "checked\n", ""], `${trick}: not skipped`);
        assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit, line.clean]), [["ran", 1, true], ["ran", 0, false], ["ran", 0, false]], trick);
    }
});

test("run: a check that passed on this clean commit is skipped, runs again once the tree changes, and history counts the skip", async () => {
    const box = sandbox(), repo = makeRepo(join(box.work, "shop-api"), { "src/cart.js": "export const items = [];\n" });
    const args = ["run", "--label", "shop-api: unit tests", "--", NODE, "-e", "console.log('tested')"];
    const first = await cli(box, args, { cwd: repo });
    assert.deepEqual([first.code, first.stdout, first.stderr], [0, "tested\n", ""]);
    const head = testGit(repo, "rev-parse", "HEAD").trim();
    const again = await cli(box, args, { cwd: repo });
    assert.deepEqual([again.code, again.stdout, again.stderr], [
        0, "", `dotime-queue: skipped: "shop-api: unit tests" already passed on commit ${head.slice(0, 8)} (0 min ago); --no-skip runs it anyway\n`,
    ]);
    const stamp = await cli(box, ["passed", "--match", "unit tests"], { cwd: repo });
    assert.equal(stamp.code, 0, "passed still finds the run that ran");
    writeFileSync(join(repo, "src", "cart.js"), "export const items = [1];\n");
    const changed = await cli(box, args, { cwd: repo });
    assert.deepEqual([changed.code, changed.stdout, changed.stderr], [0, "tested\n", ""]);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit, line.clean]), [["ran", 0, true], ["skipped", 0, true], ["ran", 0, false]]);
    const rows = (await cli(box, ["history", "--days", "1"])).stdout.trimEnd().split("\n");
    assert.deepEqual(rows.slice(1).map((row) => row.split(";")[0]), [
        "all projects: jobs 3, failed 0, stopped 0, timed out 0, refused 0, gave up 0, lost 0, skipped 1 (saved 0 min), flaky 0, scheduled 0",
        "shop-api: jobs 3, failed 0, stopped 0, timed out 0, refused 0, gave up 0, lost 0, skipped 1 (saved 0 min), flaky 0, scheduled 0",
    ]);
});

test("run: a pass in one folder of a repository is no stamp for the same check in another folder of it", async () => {
    // The same script in both folders, so the code fingerprint is the same; each folder's own settings file decides.
    const script = 'process.exit(require("./expected.json").exit)\n';
    const repo = makeRepo(join(tempDir("cli-mono"), "mono"), {
        "packages/cart/check.js": script, "packages/cart/expected.json": '{ "exit": 0 }\n',
        "packages/billing/check.js": script, "packages/billing/expected.json": '{ "exit": 1 }\n',
    });
    const box = sandbox(), args = ["run", "--label", "mono: unit tests", "--", NODE, "check.js"];
    const cart = join(repo, "packages", "cart"), billing = join(repo, "packages", "billing");
    assert.equal((await cli(box, args, { cwd: cart })).code, 0);
    const other = await cli(box, args, { cwd: billing });
    assert.deepEqual([other.code, other.stderr], [1, ""], "the other folder's check ran and failed");
    assert.equal((await cli(box, args, { cwd: cart })).stderr.startsWith('dotime-queue: skipped: "mono: unit tests"'), true,
        "a failure in another folder leaves the first folder's stamp alone");
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit]), [["ran", 0], ["ran", 1], ["skipped", 0]]);
    assert.equal(journal(box)[0].fp, journal(box)[1].fp, "only the folder tells the two checks apart");
});

test("run: --no-skip on an outer job makes the checks it runs through the queue run, which would otherwise be skipped", async () => {
    const box = sandbox(), repo = makeRepo(join(box.work, "shop-api"));
    const check = ["--label", "shop-api: unit tests", "--", NODE, "-e", "console.log('inner ran')"];
    assert.equal((await cli(box, ["run", ...check], { cwd: repo })).code, 0);
    // Each outer job has a label of its own, so it has no stamp and runs; only the inner check can be skipped.
    const outer = (label, ...flags) => ["run", "--label", label, "--kind", "test", ...flags, "--", NODE, CLI, "run", ...check];
    const forced = await cli(box, outer("shop-api: test suite", "--no-skip"), { cwd: repo });
    assert.deepEqual([forced.code, forced.stdout, forced.stderr.includes("skipped:")], [0, "inner ran\n", false], forced.stderr);
    const plain = await cli(box, outer("shop-api: test suite again"), { cwd: repo });
    assert.deepEqual([plain.code, plain.stdout], [0, ""]);
    assert.equal(plain.stderr.includes('skipped: "shop-api: unit tests"'), true, plain.stderr);
    assert.deepEqual(journal(box).map((line) => [line.label, line.outcome, line.nested ?? false]), [
        ["shop-api: unit tests", "ran", false],
        ["shop-api: unit tests", "ran", true], ["shop-api: test suite", "ran", false],
        ["shop-api: unit tests", "skipped", true], ["shop-api: test suite again", "ran", false],
    ]);
});

test("run: a step nested in a build or deploy job is never skipped, so the job gets the output it needs", async () => {
    const box = sandbox(), repo = makeRepo(join(box.work, "lib"), { ".gitignore": "out/\n", "src.ts": "export {};\n" });
    // The step makes out/src.js, which git ignores; the outer job removes it first and then needs it.
    const step = ["--label", "lib: tsc", "--kind", "lint", "--", NODE, "-e",
        "const fs = require('node:fs'); fs.mkdirSync('out', { recursive: true }); fs.copyFileSync('src.ts', 'out/src.js')"];
    const needsOutput = "const fs = require('node:fs'); fs.rmSync('out', { recursive: true, force: true }); "
        + `const r = require('node:child_process').spawnSync(process.execPath, ${J([CLI, "run", ...step])}, { stdio: 'inherit' }); `
        + "process.exit(r.status || (fs.existsSync('out/src.js') ? 0 : 9))";
    for (const label of ["lib: build", "lib: deploy preview", "lib: refresh docs"]) {
        const ran = await cli(box, ["run", "--label", label, "--", NODE, "-e", needsOutput], { cwd: repo });
        assert.deepEqual([ran.code, ran.stderr.includes("skipped:")], [0, false], `${label}: ${ran.stderr}`);
    }
    assert.deepEqual(journal(box).filter((line) => line.label === "lib: tsc").map((line) => line.outcome), ["ran", "ran", "ran"]);
    // Run by itself, the same step is skipped on its pass.
    assert.equal((await cli(box, ["run", ...step], { cwd: repo })).stderr.startsWith('dotime-queue: skipped: "lib: tsc"'), true);
});

test("passed: a failing run on the commit gives no stamp", async () => {
    const box = sandbox(), repo = makeRepo(join(box.work, "docs-site"));
    assert.equal((await cli(box, ["run", "--label", "docs-site: link check", "--", NODE, "-e", "process.exit(2)"], { cwd: repo })).code, 2);
    const result = await cli(box, ["passed"], { cwd: repo });
    assert.equal(result.code, 1);
    assert.equal(result.stdout.startsWith('no stamp: newest clean run failed, "docs-site: link check", exit 2, commit '), true);
});

test("history: one row for all projects and one per project", async () => {
    const box = sandbox();
    assert.equal((await cli(box, ["history"])).stdout.endsWith(", jobs 0\n"), true);
    await cli(box, ["run", "--label", "docs-site: build", "--", NODE, "-e", "process.exit(0)"]);
    await cli(box, ["run", "--label", "shop-api: lint", "--", NODE, "-e", "process.exit(1)"]);
    const today = await cli(box, ["history", "--days", "1"]);
    const rows = today.stdout.trimEnd().split("\n");
    assert.equal(today.code, 0);
    assert.equal(/^history: \d{4}-\d\d-\d\d so far, zone UTC, jobs 2$/.test(rows[0]), true);
    assert.deepEqual(rows.slice(1).map((row) => row.split(";")[0]).sort(), [
        "all projects: jobs 2, failed 1, stopped 0, timed out 0, refused 0, gave up 0, lost 0, flaky 0, scheduled 0",
        "docs-site: jobs 1, failed 0, stopped 0, timed out 0, refused 0, gave up 0, lost 0, flaky 0, scheduled 0",
        "shop-api: jobs 1, failed 1, stopped 0, timed out 0, refused 0, gave up 0, lost 0, flaky 0, scheduled 0",
    ]);
    assert.equal((await cli(box, ["history", "--day", "2040-01-01"])).stdout, "history: 2040-01-01, zone UTC, jobs 0\n");
});

test("flaky and history: a check that passed and failed on one clean commit is listed, and counted per project", async () => {
    const box = sandbox(), repo = makeRepo(join(box.work, "shop-api"));
    const none = await cli(box, ["flaky"], { cwd: repo });
    assert.deepEqual([none.code, none.stdout, none.stderr], [0, "flaky: none in 14 days\n", ""]);
    const runs = join(tempDir("cli-flaky"), "runs");
    const script = `const fs = require("node:fs"); const seen = fs.existsSync(${JSON.stringify(runs)}); `
        + `fs.writeFileSync(${JSON.stringify(runs)}, "x"); process.exit(seen ? 1 : 0)`;
    const args = ["run", "--label", "shop-api: unit tests", "--no-skip", "--", NODE, "-e", script];
    assert.deepEqual(await cli(box, args, { cwd: repo }).then((r) => [r.code, r.stderr]), [0, ""]);
    const failed = await cli(box, args, { cwd: repo });
    assert.deepEqual([failed.code, failed.stderr], [1, "dotime-queue: flaky: this check passed and failed on the same commit once in 14 days, "
        + "last 0 min ago; the failure may not come from your change\n"]);
    await cli(box, ["run", "--label", "docs-site: build", "--", NODE, "-e", "process.exit(0)"], { cwd: repo });
    const listed = await cli(box, ["flaky", "--days", "3"], { cwd: tempDir("cli-elsewhere") });
    assert.deepEqual([listed.code, listed.stderr], [0, ""]);
    const command = journal(box)[0].cmd;
    assert.equal(listed.stdout, `shop-api: unit tests; mixed on 1 commit, 1 pass and 1 failure, last 0 min ago; command ${command}\n`);
    const rows = (await cli(box, ["history", "--days", "1"])).stdout.trimEnd().split("\n");
    assert.deepEqual(rows.slice(1).map((row) => row.split(";")[0]).sort(), [
        "all projects: jobs 3, failed 1, stopped 0, timed out 0, refused 0, gave up 0, lost 0, flaky 1, scheduled 0",
        "docs-site: jobs 1, failed 0, stopped 0, timed out 0, refused 0, gave up 0, lost 0, flaky 0, scheduled 0",
        "shop-api: jobs 2, failed 1, stopped 0, timed out 0, refused 0, gave up 0, lost 0, flaky 1, scheduled 0",
    ]);
});
