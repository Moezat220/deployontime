// Keys a merge brought in are counted once, and a nested repository git does not track is named and counted.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git as testGit, makeRepo, tempDir } from "./testkit.mjs";
import { addCalls, diffReadingGitleaks, fakeKey, gitleaksOnPath, leak, realOnly, realScan, scan } from "./security-scan.testkit.mjs";

const { main, NESTED_CAP, parseGitleaks, SUMMARY_FILE } = await import("./security-scan.mjs");

test("scan: a key a merged branch brought in is counted once; different keys at the same place are each counted", () => {
    const key = fakeKey();
    const commits = ["1".repeat(40), "2".repeat(40)];
    const rows = commits.map((Commit) => leak(key, { Commit, File: "k.txt", StartLine: 2, EndLine: 2 }));
    const same = { [`${commits[0]}:k.txt`]: `x\ntoken = "${key}"\n`, [`${commits[1]}:k.txt`]: `y\ntoken = "${key}"\n` };
    const got = scan([], { files: { blobs: same }, tools: { gitleaks: { history: rows } } });
    assert.equal(got.exit, 1);
    assert.equal(got.summary.security.secrets, 1);
    assert.equal(got.lines.filter((l) => l.startsWith("secret:")).length, 1);
    assert.deepEqual(got.gitCalls.filter((a) => a[0] === "cat-file").map((a) => a.slice(0, 2)), [["cat-file", "blob"], ["cat-file", "blob"]]);
    assert.equal(JSON.stringify(got.summary).includes(key), false);
    const other = { ...same, [`${commits[1]}:k.txt`]: `y\ntoken = "${key.replace("Ab1", "Zz9")}"\n` };
    assert.equal(scan([], { files: { blobs: other }, tools: { gitleaks: { history: rows } } }).summary.security.secrets, 2);
    // A blob git cannot give keeps every finding, and one finding at a place never asks git.
    assert.equal(scan([], { tools: { gitleaks: { history: rows } } }).summary.security.secrets, 2);
    const single = scan([], { tools: { gitleaks: { history: [rows[0]] } } });
    assert.equal(single.gitCalls.some((a) => a[0] === "cat-file"), false);
    // Without identify, as for the staged and unstaged reports, nothing is merged.
    assert.equal(parseGitleaks(JSON.stringify(rows), "history").length, 2);
});

test("scan: the real gitleaks counts once a key that a merged branch added, which the first-parent merge shows again", realOnly, () => {
    const key = fakeKey();
    const repo = makeRepo(tempDir("scan-real-merge-once"), { "app.txt": "first\n" });
    const main = testGit(repo, "rev-parse", "--abbrev-ref", "HEAD").trim();
    testGit(repo, "checkout", "-q", "-b", "side");
    writeFileSync(join(repo, "k.txt"), `token = "${key}"\n`);
    testGit(repo, "add", "k.txt");
    testGit(repo, "commit", "-q", "-m", "side");
    const side = testGit(repo, "rev-parse", "HEAD").trim().slice(0, 8);
    testGit(repo, "checkout", "-q", main);
    writeFileSync(join(repo, "app.txt"), "main\n");
    testGit(repo, "commit", "-q", "-am", "main");
    testGit(repo, "merge", "-q", "--no-edit", "side");
    const merge = testGit(repo, "rev-parse", "HEAD").trim().slice(0, 8);
    const got = realScan(repo);
    assert.equal(got.exit, 1, got.lines.join("\n"));
    const found = got.lines.filter((l) => l.startsWith("secret:"));
    assert.equal(found.length, 1, got.lines.join("\n"));
    assert.match(found[0], new RegExp(`^secret: rule github-pat, file k\\.txt, line 1, commit (${side}|${merge})$`));
    assert.match(got.lines[0], /; 1 secret found$/);
});

test("scan: a nested repository git does not track is named, never added, and counted; the exit code stays", () => {
    const repo = makeRepo(tempDir("scan-nested"));
    for (const name of ["libs/one", "two"]) {
        mkdirSync(join(repo, name), { recursive: true });
        testGit(join(repo, name), "init", "-q");
        writeFileSync(join(repo, name, "a.txt"), `token = "${fakeKey()}"\n`);
    }
    writeFileSync(join(repo, "fresh.txt"), "new\n");
    const got = realScan(repo, [], gitleaksOnPath ? spawnSync : diffReadingGitleaks(repo, fakeKey()));
    assert.equal(got.exit, 0, got.lines.join("\n"));
    assert.deepEqual(got.lines.filter((l) => l.includes("nested")), [
        "secrets: not scanned: nested repository libs/one", "secrets: not scanned: nested repository two",
    ]);
    assert.equal(JSON.parse(readFileSync(join(got.out, SUMMARY_FILE), "utf8")).security.nestedRepos, 2);
    assert.equal(testGit(repo, "status", "--porcelain"), "?? fresh.txt\n?? libs/\n?? two/\n");
    // Only the files go to git add; many repositories are named up to NESTED_CAP, then counted.
    const many = Array.from({ length: NESTED_CAP + 2 }, (_, i) => `r${String(i).padStart(2, "0")}/`);
    const capped = scan([], { files: { untracked: ["a.txt", ...many] }, tools: { gitleaks: { history: [leak(fakeKey())] } } });
    assert.deepEqual(addCalls(capped).flatMap((c) => c.args.slice(c.args.indexOf("--") + 1)), ["a.txt"]);
    const named = capped.lines.filter((l) => l.startsWith("secrets: not scanned:"));
    assert.equal(named.length, NESTED_CAP + 1);
    assert.equal(named.at(-1), "secrets: not scanned: and 2 more nested repositories");
    assert.equal(capped.summary.security.nestedRepos, NESTED_CAP + 2);
    assert.equal(capped.exit, 1);
    assert.equal(scan([]).summary.security.nestedRepos, undefined);
});
