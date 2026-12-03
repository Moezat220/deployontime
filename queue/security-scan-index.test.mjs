// The private copy of the index: new files and files marked skip-worktree or assume-unchanged are covered by the
// unstaged scan, in groups, and what git cannot list is not checked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { addCalls, fakeGit, fakeKey, leak, scan, scopeOf } from "./security-scan.testkit.mjs";

const { changedFiles, chunkPaths, clearHiddenArgs, intentToAddArgs, NEW_FILES_CHUNK, SUMMARY_FILE } = await import("./security-scan.mjs");

const unstagedScan = (got) => got.calls.find((c) => c.program === "gitleaks" && scopeOf(c.args) === "unstaged");

test("scan: new files are marked in a private copy of the index and covered by the unstaged scan, never gitleaks dir", () => {
    const key = fakeKey();
    const files = { untracked: ["notes/draft.txt", "-odd.txt", "*.txt", ":(glob)x"] };
    const got = scan([], { files, tools: { gitleaks: { new: [leak(key, { File: "notes/draft.txt", Commit: "" })] } } });
    assert.equal(got.exit, 1);
    const [add] = addCalls(got);
    assert.deepEqual(add.args, ["--literal-pathspecs", "add", "--intent-to-add", "--", ...files.untracked]);
    assert.deepEqual(add.args, intentToAddArgs(files.untracked));
    // git add and the unstaged scan get the same index file, in the private folder; the real index is never named.
    assert.equal(add.env.GIT_INDEX_FILE, join(got.out, "index"));
    const unstaged = unstagedScan(got);
    assert.equal(unstaged.indexFile, add.env.GIT_INDEX_FILE);
    for (const flag of ["--pre-commit", "--redact", "--ignore-gitleaks-allow", "--report-format=json", "--exit-code=0"]) {
        assert.ok(unstaged.args.includes(flag), flag);
    }
    // History and staged scans read the real index.
    for (const c of got.calls.filter((c) => c.program === "gitleaks" && c.args[0] === "git" && scopeOf(c.args) !== "unstaged")) {
        assert.equal(c.indexFile, null, c.args.join(" "));
    }
    assert.equal(got.calls.some((c) => c.program === "gitleaks" && c.args[0] === "dir"), false);
    assert.ok(got.lines.includes("secret: rule github-pat, file notes/draft.txt, line 3, new file"), got.lines.join("\n"));
    // The attribute check asks git first; the new files are listed next.
    assert.deepEqual(got.gitCalls.find((a) => a[0] === "ls-files"), ["ls-files", "--others", "--exclude-standard", "-z"]);
    assert.equal(`${got.lines.join("\n")}${JSON.stringify(got.summary)}`.includes(key), false);
    // The index copy and the reports were removed once read.
    assert.deepEqual(readdirSync(got.out), [SUMMARY_FILE]);
    // No new file: no copy, no git add, and the unstaged scan reads the real index.
    const none = scan([]);
    assert.deepEqual(addCalls(none), []);
    assert.equal(unstagedScan(none).indexFile, null);
    assert.equal(none.gitCalls.some((a) => a[0] === "rev-parse" && a.at(-1) === "index"), false);
});

test("scan: files marked skip-worktree or assume-unchanged are cleared in the private index copy the unstaged scan reads", () => {
    const key = fakeKey();
    const files = { flagged: ["S config/app.env", "h -odd.env"], unstaged: [] };
    const got = scan([], { files, tools: { gitleaks: { new: [leak(key, { File: "config/app.env", Commit: "" })] } } });
    assert.equal(got.exit, 1, got.lines.join("\n"));
    const calls = got.gitCalls.map((args, i) => ({ args, env: got.gitEnvs[i] }));
    const cleared = calls.filter((c) => c.args[0] === "update-index" && c.args[1].startsWith("--no-"));
    assert.deepEqual(cleared.map((c) => c.args), [
        ["update-index", "--no-skip-worktree", "--", "config/app.env", "-odd.env"],
        ["update-index", "--no-assume-unchanged", "--", "config/app.env", "-odd.env"],
    ]);
    assert.deepEqual(clearHiddenArgs("--no-skip-worktree", ["a"]), ["update-index", "--no-skip-worktree", "--", "a"]);
    // Only the copy is changed, and the unstaged scan reads that copy; the staged scan reads the real index.
    assert.deepEqual(cleared.map((c) => c.env.GIT_INDEX_FILE), [join(got.out, "index"), join(got.out, "index")]);
    assert.equal(unstagedScan(got).indexFile, cleared[0].env.GIT_INDEX_FILE);
    assert.equal(got.calls.find((c) => c.program === "gitleaks" && scopeOf(c.args) === "staged").indexFile, null);
    assert.ok(got.lines.includes("secret: rule github-pat, file config/app.env, line 3, unstaged change"), got.lines.join("\n"));
    // A hidden file is a changed file, so a lockfile hidden that way never lets --base skip the dependency check.
    assert.deepEqual(changedFiles("/w", null, { git: fakeGit({ unstaged: ["b.txt"] }) }, ["c.txt"], ["package-lock.json"]).files,
        ["b.txt", "c.txt", "package-lock.json"]);
    assert.deepEqual(readdirSync(got.out), [SUMMARY_FILE]);
    // A list git cannot give, or marks it cannot clear, is not checked.
    const unlisted = scan([], { files: { flagged: null } });
    assert.equal(unlisted.exit, 4);
    const unlistedLine = "security: secrets: not checked; git could not list the files marked skip-worktree or assume-unchanged";
    assert.ok(unlisted.lines.includes(unlistedLine), unlisted.lines.join("\n"));
    const stuck = scan([], { files: { flagged: ["S config/app.env"], updateIndex: false } });
    assert.equal(stuck.exit, 4);
    assert.ok(stuck.lines.some((l) => l.includes("git could not")), stuck.lines.join("\n"));
});

test("scan: a long list of new files goes to git add in groups, each name exactly once, all into the same copy", () => {
    const untracked = Array.from({ length: NEW_FILES_CHUNK.count * 2 + 7 }, (_, i) => `gen/file-${i}.txt`);
    const got = scan([], { files: { untracked } });
    const adds = addCalls(got);
    assert.equal(adds.length, 3);
    assert.deepEqual(adds.flatMap((c) => c.args.slice(c.args.indexOf("--") + 1)), untracked);
    assert.equal(new Set(adds.map((c) => c.env.GIT_INDEX_FILE)).size, 1);
    assert.equal(got.calls.filter((c) => c.program === "gitleaks" && scopeOf(c.args) === "unstaged").length, 1);
    assert.equal(got.exit, 0);
    const long = "d/".repeat(100);
    const byBytes = chunkPaths(["a", long, "b"], { count: 100, bytes: 150 });
    assert.deepEqual(byBytes, [["a"], [long], ["b"]]);
    for (const group of chunkPaths(untracked)) assert.ok(group.join(" ").length <= NEW_FILES_CHUNK.bytes);
});

test("scan: new files git cannot list, mark or name an index for are not checked, exit 4; a gitleaks failure too", () => {
    const unlisted = scan([], { files: { untracked: null } });
    assert.equal(unlisted.exit, 4);
    assert.ok(unlisted.lines.includes("security: secrets: not checked; git could not list the new files"));
    const unmarked = scan([], { files: { untracked: ["a.txt"], add: false } });
    assert.equal(unmarked.exit, 4);
    assert.ok(unmarked.lines.includes("security: secrets: not checked; git could not mark the new files for the scan"), unmarked.lines.join("\n"));
    assert.deepEqual(readdirSync(unmarked.out), [SUMMARY_FILE]);
    const unnamed = scan([], { files: { untracked: ["a.txt"], index: null } });
    assert.equal(unnamed.exit, 4);
    assert.ok(unnamed.lines.includes("security: secrets: not checked; git could not name its index for the new files scan"));
    const crashed = scan([], { files: { untracked: ["a.txt"] }, tools: { gitleaks: { unreadable: "unstaged" } } });
    assert.equal(crashed.exit, 4);
    assert.ok(crashed.lines.includes("security: secrets: not checked; gitleaks gave no readable report on the unstaged scan"));
    assert.deepEqual(readdirSync(crashed.out), [SUMMARY_FILE]);
});
