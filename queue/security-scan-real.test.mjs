// The scan with the real git and the real gitleaks, which run only when gitleaks is on PATH: committed, staged, new
// and merge keys are found, and the real index never changes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git as testGit, makeRepo, tempDir } from "./testkit.mjs";
import {
    diffReadingGitleaks, fakeKey, fakeRun, gitleaksOnPath, gitleaksRequired, leak, missingGitleaks, realOnly, realScan,
} from "./security-scan.testkit.mjs";

const { main, runScan, SUMMARY_FILE } = await import("./security-scan.mjs");

if (gitleaksRequired) test("scan: gitleaks is on PATH, as REQUIRE_GITLEAKS=1 asks", () => assert.ok(gitleaksOnPath, missingGitleaks));
test("scan: the real gitleaks finds a committed key and one marked gitleaks:allow, and prints neither", realOnly, () => {
    const key = fakeKey();
    const repo = makeRepo(tempDir("scan-real"), { "notes.txt": "first\n" });
    writeFileSync(join(repo, "config.txt"), `token = "${key}"\n`);
    testGit(repo, "add", "config.txt");
    testGit(repo, "commit", "-q", "-m", "add config");
    writeFileSync(join(repo, "allowed.txt"), `other = "${key}" // gitleaks:allow\n`);
    testGit(repo, "add", "allowed.txt");
    const out = tempDir("scan-real-out");
    const lines = [];
    const exit = runScan([], {
        run: spawnSync, list: (dir) => readdirSync(dir), env: process.env, out, print: (l) => lines.push(l), cwd: repo, topOf: () => repo,
    });
    assert.equal(exit, 1, lines.join("\n"));
    assert.ok(lines.some((l) => /^secret: rule github-pat, file config\.txt, line 1, commit [0-9a-f]{8}$/.test(l)), lines.join("\n"));
    assert.ok(lines.includes("secret: rule github-pat, file allowed.txt, line 1, staged change"), lines.join("\n"));
    assert.equal(`${lines.join("\n")}${readFileSync(join(out, SUMMARY_FILE), "utf8")}`.includes(key), false);
});

test("scan: with the real git, new files are marked in a copy of the index and the real index never changes", () => {
    const repo = makeRepo(tempDir("scan-new"), { ".gitignore": "local/\n", "notes.txt": "first\n" });
    mkdirSync(join(repo, "local"));
    writeFileSync(join(repo, "local", "env.txt"), "ignored\n");
    writeFileSync(join(repo, "fresh.txt"), "new\n");
    writeFileSync(join(repo, "-odd [1].txt"), "new\n");
    const index = join(repo, ".git", "index");
    const before = readFileSync(index);
    // The fake gitleaks looks at the index it is given, as the real one's git diff does.
    const seen = [];
    const fake = fakeRun({ gitleaks: { new: [leak(fakeKey(), { File: "fresh.txt", Commit: "" })] } });
    const run = (program, args, options) => {
        if (program === "gitleaks" && args.includes("--pre-commit")) {
            const diff = spawnSync("git", ["diff", "--name-only", "-z"], { cwd: repo, env: options.env, encoding: "utf8" });
            seen.push(...diff.stdout.split("\0").filter(Boolean));
        }
        return fake.run(program, args, options);
    };
    const got = realScan(repo, [], run);
    assert.deepEqual(seen.sort(), ["-odd [1].txt", "fresh.txt"]);
    assert.equal(got.exit, 1);
    assert.ok(got.lines.includes("secret: rule github-pat, file fresh.txt, line 3, new file"), got.lines.join("\n"));
    assert.deepEqual(readFileSync(index), before);
    assert.equal(testGit(repo, "status", "--porcelain", "-z"), "?? -odd [1].txt\0?? fresh.txt\0");
    assert.deepEqual(readdirSync(got.out), [SUMMARY_FILE]);
});

test("scan: with the real git, a key in a skip-worktree file and in an assume-unchanged file is found; the real index stays", () => {
    const key = fakeKey();
    const repo = makeRepo(tempDir("scan-hidden"), { "skipped.cfg": "token = none\n", "assumed.cfg": "token = none\n", "notes.txt": "first\n" });
    testGit(repo, "update-index", "--skip-worktree", "skipped.cfg");
    testGit(repo, "update-index", "--assume-unchanged", "assumed.cfg");
    for (const name of ["skipped.cfg", "assumed.cfg"]) writeFileSync(join(repo, name), `token = "${key}"\n`);
    assert.equal(testGit(repo, "diff"), "", "plain git diff shows neither edit");
    const index = join(repo, ".git", "index");
    const before = readFileSync(index), flags = testGit(repo, "ls-files", "-v");
    const got = realScan(repo, [], diffReadingGitleaks(repo, key));
    assert.equal(got.exit, 1, got.lines.join("\n"));
    const found = got.lines.filter((l) => l.startsWith("secret:")).sort();
    assert.deepEqual(found, [
        "secret: rule github-pat, file assumed.cfg, line 1, unstaged change", "secret: rule github-pat, file skipped.cfg, line 1, unstaged change",
    ]);
    assert.equal(got.lines.join("\n").includes(key), false);
    assert.deepEqual([readFileSync(index), testGit(repo, "ls-files", "-v")], [before, flags], "the real index and its marks never change");
    assert.equal(flags, "h assumed.cfg\nH notes.txt\nS skipped.cfg\n");
    assert.deepEqual(readdirSync(got.out), [SUMMARY_FILE]);
});

test("scan: the real gitleaks finds the key in a new file, not the one in an ignored file, and the index stays", realOnly, () => {
    const key = fakeKey();
    const repo = makeRepo(tempDir("scan-real-new"), { ".gitignore": "local/\n.env\n", "notes.txt": "first\n" });
    mkdirSync(join(repo, "local"));
    writeFileSync(join(repo, "local", "env.txt"), `token = "${key}"\n`);
    writeFileSync(join(repo, ".env"), `token = "${key}"\n`);
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src", "fresh.txt"), `token = "${key}"\n`);
    writeFileSync(join(repo, "plain.txt"), "nothing here\n");
    const index = join(repo, ".git", "index");
    const before = readFileSync(index);
    const got = realScan(repo);
    assert.equal(got.exit, 1, got.lines.join("\n"));
    assert.deepEqual(got.lines.filter((l) => l.startsWith("secret:")), ["secret: rule github-pat, file src/fresh.txt, line 1, new file"]);
    assert.equal(`${got.lines.join("\n")}${readFileSync(join(got.out, SUMMARY_FILE), "utf8")}`.includes(key), false);
    assert.deepEqual(readFileSync(index), before);
    assert.equal(testGit(repo, "status", "--porcelain"), "?? plain.txt\n?? src/\n");
});

test("scan: the real gitleaks finds a key added only while resolving a merge, in the full check and with --base", realOnly, () => {
    const key = fakeKey();
    const repo = makeRepo(tempDir("scan-real-merge"), { "app.txt": "first\n" });
    const base = testGit(repo, "rev-parse", "HEAD").trim();
    const main = testGit(repo, "rev-parse", "--abbrev-ref", "HEAD").trim();
    testGit(repo, "checkout", "-q", "-b", "side");
    writeFileSync(join(repo, "app.txt"), "side\n");
    testGit(repo, "commit", "-q", "-am", "side");
    testGit(repo, "checkout", "-q", main);
    writeFileSync(join(repo, "app.txt"), "main\n");
    testGit(repo, "commit", "-q", "-am", "main");
    spawnSync("git", ["merge", "-q", "side"], { cwd: repo, encoding: "utf8" });
    writeFileSync(join(repo, "app.txt"), `merged\ntoken = "${key}"\n`);
    testGit(repo, "add", "app.txt");
    testGit(repo, "commit", "-q", "-m", "merge side");
    const merge = testGit(repo, "rev-parse", "HEAD").trim().slice(0, 8);
    const want = [`secret: rule github-pat, file app.txt, line 2, commit ${merge}`];
    for (const args of [[], [`--base=${base}`]]) {
        const got = realScan(repo, args);
        assert.equal(got.exit, 1, `${args} ${got.lines.join("\n")}`);
        assert.deepEqual(got.lines.filter((l) => l.startsWith("secret:")), want, args.join(" "));
        assert.equal(got.lines.join("\n").includes(key), false);
    }
});
