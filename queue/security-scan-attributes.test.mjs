// Attributes that would hide content from a diff: a .gitattributes that marks files -diff or binary, the private
// tree every scan reads its attributes from, and filters that never run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git as testGit, makeRepo, tempDir } from "./testkit.mjs";
import {
    addCalls, ATTR_BLOB, ATTR_TREE, diffReadingGitleaks, fakeKey, gitleaksOnPath, HIDDEN_WANT, realOnly, realScan, scan,
    scopeOf,
} from "./security-scan.testkit.mjs";

const { configEnv, hidesContent, scanConfigEnv, scanEnv, SUMMARY_FILE } = await import("./security-scan.mjs");

/** A repository whose .gitattributes, committed, marks every .cfg file -diff (or as given), with a key in a committed,
 *  a staged and a new .cfg file. Returns { repo, key }. */
function hiddenKeysRepo(name, attributes = "*.cfg -diff\n") {
    const key = fakeKey();
    const repo = makeRepo(tempDir(name), { ".gitattributes": attributes, "notes.txt": "first\n" });
    writeFileSync(join(repo, "committed.cfg"), `token = "${key}"\n`);
    testGit(repo, "add", "committed.cfg");
    testGit(repo, "commit", "-q", "-m", "add config");
    writeFileSync(join(repo, "staged.cfg"), `token = "${key}"\n`);
    testGit(repo, "add", "staged.cfg");
    writeFileSync(join(repo, "fresh.cfg"), `token = "${key}"\n`);
    return { repo, key };
}

test("scan: a .gitattributes that marks files -diff or binary hides no key from the history, staged, unstaged or new scan", () => {
    for (const attributes of ["*.cfg -diff\n", "*.cfg binary\n", "[attr]quiet -diff\n*.cfg quiet\n"]) {
        const { repo, key } = hiddenKeysRepo("scan-attr", attributes);
        writeFileSync(join(repo, "notes.txt"), `first\nother = "${key}"\n`);
        // The way the bug showed: git itself prints the files as binary.
        assert.match(spawnSync("git", ["log", "-p"], { cwd: repo, encoding: "utf8" }).stdout, /Binary files/);
        const got = realScan(repo, [], diffReadingGitleaks(repo, key));
        assert.equal(got.exit, 1, got.lines.join("\n"));
        const found = got.lines.filter((l) => l.startsWith("secret:"));
        for (const want of HIDDEN_WANT) assert.ok(found.some((l) => want.test(l)), `${attributes} ${want}\n${got.lines.join("\n")}`);
        assert.ok(found.includes("secret: rule github-pat, file notes.txt, line 2, unstaged change"), got.lines.join("\n"));
        assert.equal(found.length, 4, got.lines.join("\n"));
        assert.equal(got.lines.join("\n").includes(key), false);
    }
});

test("scan: the real gitleaks finds committed, staged and new keys in .cfg files under *.cfg -diff", realOnly, () => {
    const { repo, key } = hiddenKeysRepo("scan-real-attr");
    const got = realScan(repo);
    assert.equal(got.exit, 1, got.lines.join("\n"));
    const found = got.lines.filter((l) => l.startsWith("secret:"));
    assert.equal(found.length, 3, got.lines.join("\n"));
    for (const want of HIDDEN_WANT) assert.ok(found.some((l) => want.test(l)), `${want}\n${got.lines.join("\n")}`);
    assert.equal(`${got.lines.join("\n")}${readFileSync(join(got.out, SUMMARY_FILE), "utf8")}`.includes(key), false);
});

test("scan: every gitleaks scan and git add read the attributes from a private tree that diffs every file as text", () => {
    const inherited = {
        GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "core.attributesFile", GIT_CONFIG_VALUE_0: "/elsewhere", GIT_CONFIG_KEY_1: "diff.x",
        GIT_CONFIG_VALUE_1: "y", GIT_CONFIG_PARAMETERS: "'core.attributesfile'='/elsewhere'", GIT_EXTERNAL_DIFF: "true",
        GIT_DIFF_OPTS: "--unified=0", GIT_ATTR_SOURCE: "HEAD", GIT_ALTERNATE_OBJECT_DIRECTORIES: "/shared/objects", KEEP_ME: "1",
    };
    const got = scan([], { files: { untracked: ["a.txt"] }, env: inherited });
    const [blob] = got.gitCalls.filter((a) => a[0] === "hash-object");
    assert.deepEqual(blob.slice(0, 3), ["hash-object", "-w", "--no-filters"]);
    assert.ok(blob[3].startsWith(got.out), blob[3]);
    assert.deepEqual(got.gitCalls.find((a) => a[0] === "update-index"), ["update-index", "--add", "--cacheinfo", `100644,${ATTR_BLOB},.gitattributes`]);
    const objects = join(got.out, "objects");
    const writes = got.gitEnvs.filter((e, i) => ["hash-object", "update-index", "write-tree"].includes(got.gitCalls[i][0]));
    for (const e of writes) assert.equal(e.GIT_OBJECT_DIRECTORY, objects);
    const want = {
        GIT_ATTR_SOURCE: ATTR_TREE, ...scanConfigEnv("/dev/null"),
        GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: "/work/shop/.git/objects:/shared/objects", KEEP_ME: "1",
    };
    const scans = got.calls.filter((c) => c.program === "gitleaks" && c.args[0] === "git");
    assert.equal(scans.length, 3);
    for (const c of scans) {
        for (const [name, value] of Object.entries(want)) assert.equal(c.env[name], value, `${scopeOf(c.args)} ${name}`);
        for (const name of ["GIT_CONFIG_PARAMETERS", "GIT_EXTERNAL_DIFF", "GIT_DIFF_OPTS"]) {
            assert.equal(name in c.env, false, `${scopeOf(c.args)} ${name}`);
        }
        // The only GIT_CONFIG_* pairs are the scan's own: none inherited is passed on.
        const pairs = Object.keys(c.env).filter((name) => name.startsWith("GIT_CONFIG_"));
        assert.deepEqual(pairs.sort(), Object.keys(scanConfigEnv("/dev/null")).sort(), scopeOf(c.args));
        assert.equal(pairs.some((name) => ["diff.x", "y", "/elsewhere"].includes(c.env[name])), false, scopeOf(c.args));
    }
    const [add] = addCalls(got);
    for (const [name, value] of Object.entries(want)) if (name !== "KEEP_ME") assert.equal(add.env[name], value, name);
    assert.equal(got.exit, 0);
    // What the scan wrote to its folder is gone once it ends.
    assert.deepEqual(readdirSync(got.out), [SUMMARY_FILE]);
    // A tree or a blob git cannot write is not checked, and so is an object folder it cannot name.
    for (const files of [{ attrTree: null }, { attrBlob: "" }, { updateIndex: false }, { objects: "" }]) {
        const none = scan([], { files });
        assert.equal(none.exit, 4, JSON.stringify(files));
        assert.match(none.lines[0], /^security: secrets: not checked; git could not (write the attributes of the scan|name its object folder)/);
        assert.equal(none.calls.some((c) => c.program === "gitleaks" && c.args[0] === "git"), false);
    }
    // A git that reads another core.attributesFile than the one the scan set is not checked.
    for (const attributesFile of ["/elsewhere\n", null]) {
        const other = scan([], { files: { attributesFile } });
        assert.equal(other.exit, 4);
        assert.ok(other.lines.includes("security: secrets: not checked; git reads another core.attributesFile than the scan sets, which can hide "
            + "file content from the scan"), other.lines.join("\n"));
    }
    assert.deepEqual(configEnv({}, "a.b", "c"), { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "a.b", GIT_CONFIG_VALUE_0: "c" });
    assert.deepEqual(scanEnv({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "k", GIT_CONFIG_VALUE_0: "v", PATH: "/bin" }), { PATH: "/bin" });
    assert.deepEqual(scanEnv({ GIT_DIR: "/r/.git", GIT_WORK_TREE: "/r", GIT_COMMON_DIR: "/r/.git", GIT_INDEX_FILE: "/r/i", PATH: "/bin" }),
        { GIT_INDEX_FILE: "/r/i", PATH: "/bin" }, "the repository a hook names is dropped; the scan sets its own index");
});

test("hidesContent: -diff, !diff, diff=, binary, -text and filter= hide, in patterns and macros; other attributes and comments do not", () => {
    for (const text of ["*.cfg -diff", "x !diff", "*.cfg diff=word", "a binary", "*.bin -text", "*.dat filter=lfs diff=lfs merge=lfs -text",
        "[attr]q binary", "\"a b.cfg\" -diff", "x text\n*.p  -diff  "]) assert.equal(hidesContent(text), true, text);
    for (const text of ["", "# *.cfg -diff", "*.txt text eol=lf", "*.sh diff", "*.c whitespace=trailing", "-diff", "\"-diff\" text"]) {
        assert.equal(hidesContent(text), false, text);
    }
});

test("scan: a clean filter set in .git/config never runs, on git add of the new files or on a gitleaks diff", () => {
    const marker = join(tempDir("scan-filter-mark"), "ran");
    const repo = makeRepo(tempDir("scan-filter"), { ".gitattributes": "*.cfg filter=spy\n", "a.cfg": "first\n" });
    testGit(repo, "config", "filter.spy.clean", `touch '${marker}'; cat`);
    testGit(repo, "config", "filter.spy.smudge", "cat");
    writeFileSync(join(repo, "a.cfg"), "changed\n");
    writeFileSync(join(repo, "fresh.cfg"), "new\n");
    const run = gitleaksOnPath ? spawnSync : diffReadingGitleaks(repo, fakeKey());
    const got = realScan(repo, [], run);
    assert.equal(got.exit, 0, got.lines.join("\n"));
    assert.equal(existsSync(marker), false);
    // The filter is real: git's own diff runs it.
    spawnSync("git", ["diff"], { cwd: repo, encoding: "utf8" });
    assert.equal(existsSync(marker), true);
});
