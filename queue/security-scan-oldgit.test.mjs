// Files a diff could take for binary, and a git older than 2.42: NUL bytes, ignored or info attributes, and what
// is not checked on such a git.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeRepo, tempDir } from "./testkit.mjs";
import { diffReadingGitleaks, fakeKey, FOUR_WANT, fourKeysRepo, gitleaksOnPath, realScan, scan } from "./security-scan.testkit.mjs";

const { ATTR_SOURCE_GIT, gitVersionOf, runScan, scanEnv, SUMMARY_FILE } = await import("./security-scan.mjs");

/** FOUR_WANT for fourKeysRepo with a first line of a NUL byte: every key one line lower. */
const NUL_WANT = FOUR_WANT.map((want) => new RegExp(want.source.replace("line 2", "line 3").replace("line 1", "line 2")));

/** The names of the files under a folder, at any depth. */
const filesUnder = (dir) => readdirSync(dir, { recursive: true }).filter((name) => statSync(join(dir, name)).isFile()).sort();

test("scan: a file with a NUL byte near its start is diffed as text: its key is found in the history, staged, unstaged and new "
    + "scans, and the repository's objects are never written", () => {
    const { repo, key } = fourKeysRepo("scan-nul", "\0\n");
    // The way the bug showed: git itself prints the files as binary.
    assert.match(spawnSync("git", ["log", "-p"], { cwd: repo, encoding: "utf8" }).stdout, /Binary files/);
    const objects = join(repo, ".git", "objects");
    const before = filesUnder(objects);
    const index = readFileSync(join(repo, ".git", "index"));
    const got = realScan(repo, [], gitleaksOnPath ? spawnSync : diffReadingGitleaks(repo, key));
    assert.equal(got.exit, 1, got.lines.join("\n"));
    const found = got.lines.filter((l) => l.startsWith("secret:"));
    for (const want of NUL_WANT) assert.ok(found.some((l) => want.test(l)), `${want}\n${got.lines.join("\n")}`);
    assert.equal(found.length, 4, got.lines.join("\n"));
    assert.equal(got.lines.join("\n").includes(key), false);
    assert.deepEqual(filesUnder(objects), before);
    assert.deepEqual(readFileSync(join(repo, ".git", "index")), index);
    assert.deepEqual(readdirSync(got.out), [SUMMARY_FILE]);
});

test("scan: on a git older than 2.42 every file is diffed as text through the scan's own core.attributesFile", () => {
    const { repo, key } = fourKeysRepo("scan-nul-old", "\0\n");
    const old = (top, args, env = null) => {
        if (args[0] === "version") return "git version 2.41.0\n";
        const ran = spawnSync("git", ["-C", top, ...args], { encoding: "utf8", env: { ...scanEnv(process.env), ...env } });
        return ran.status === 0 ? ran.stdout : null;
    };
    const out = tempDir("scan-nul-old-out");
    const lines = [];
    const run = (program, args, options) => {
        // An old git reads no GIT_ATTR_SOURCE: the scan must not give one.
        if (program === "gitleaks" && args[0] === "git") assert.equal(options.env.GIT_ATTR_SOURCE, undefined);
        return (gitleaksOnPath ? spawnSync : diffReadingGitleaks(repo, key))(program, args, options);
    };
    const exit = runScan([], {
        run, git: old, list: (dir) => readdirSync(dir), env: process.env, out, print: (l) => lines.push(l), cwd: repo, topOf: () => repo,
    });
    assert.equal(exit, 1, lines.join("\n"));
    const found = lines.filter((l) => l.startsWith("secret:"));
    for (const want of NUL_WANT) assert.ok(found.some((l) => want.test(l)), `${want}\n${lines.join("\n")}`);
    assert.equal(found.length, 4, lines.join("\n"));
    assert.deepEqual(readdirSync(out), [SUMMARY_FILE]);
});

test("scan: on a git older than 2.42 an ignored .gitattributes that hides content is not checked too", () => {
    const repo = makeRepo(tempDir("scan-old-ignored"), { ".gitignore": "local/\n", "notes.txt": "first\n" });
    mkdirSync(join(repo, "local"));
    writeFileSync(join(repo, "local", ".gitattributes"), "* -diff\n");
    const old = (top, args, env = null) => {
        if (args[0] === "version") return "git version 2.41.0\n";
        const ran = spawnSync("git", ["-C", top, ...args], { encoding: "utf8", env: { ...process.env, ...env } });
        return ran.status === 0 ? ran.stdout : null;
    };
    const lines = [];
    const exit = runScan([], {
        run: diffReadingGitleaks(repo, fakeKey()), git: old, list: (dir) => readdirSync(dir), env: process.env, out: tempDir("scan-old-ignored-out"),
        print: (l) => lines.push(l), cwd: repo, topOf: () => repo,
    });
    assert.equal(exit, 4, lines.join("\n"));
    assert.match(lines[0], /^security: secrets: not checked; local\/\.gitattributes sets -diff/);
});

test("scan: an info/attributes file that sets a hiding attribute is not checked, exit 4, on every git", () => {
    const read = (path) => (path === "/work/shop/.git/info/attributes" ? "# local\n*.cfg binary\n" : null);
    for (const version of ["git version 2.50.1\n", "git version 2.39.2\n"]) {
        const got = scan([], { read, files: { version } });
        assert.equal(got.exit, 4, got.lines.join("\n"));
        const why = "security: secrets: not checked; .git/info/attributes sets -diff, !diff, diff=, binary, -text or filter=, which can hide file content";
        assert.ok(got.lines[0].startsWith(why), got.lines[0]);
        assert.equal(got.calls.some((c) => c.program === "gitleaks" && c.args[0] === "git"), false);
    }
    // A real info/attributes file is read where git says it is.
    const repo = makeRepo(tempDir("scan-info-attr"));
    writeFileSync(join(repo, ".git", "info", "attributes"), "*.cfg -diff\n");
    const got = realScan(repo, [], diffReadingGitleaks(repo, fakeKey()));
    assert.equal(got.exit, 4, got.lines.join("\n"));
    assert.match(got.lines[0], /info\/attributes sets -diff/);
});

test("scan: a git older than 2.42 with a .gitattributes that hides content is not checked, exit 4, in one line", () => {
    assert.deepEqual(ATTR_SOURCE_GIT, [2, 42]);
    const texts = { "/work/shop/.gitattributes": "*.txt text eol=lf\n", "/work/shop/conf/.gitattributes": "\"my file.cfg\" -diff\n" };
    const read = (path) => texts[path] ?? null;
    const old = scan([], { read, files: { version: "git version 2.41.0\n", all: [".gitattributes", "conf/.gitattributes", "src/a.js"] } });
    assert.equal(old.exit, 4, old.lines.join("\n"));
    const why = "conf/.gitattributes sets -diff, !diff, diff=, binary, -text or filter=, which can hide file content from the scan, and git "
        + "2.41 cannot read the attributes from a tree (2.42 or newer can)";
    assert.deepEqual(old.lines.filter((l) => l.includes("not checked; ")), [`security: secrets: not checked; ${why}`]);
    assert.equal(old.calls.some((c) => c.program === "gitleaks" && c.args[0] === "git"), false);
    assert.deepEqual(old.gitCalls.find((a) => a[0] === "ls-files" && a.includes("--cached")), ["ls-files", "-z", "--cached", "--others"]);
    // The same files on a git that reads the attributes from a tree are scanned, and so are harmless ones on an old git, without
    // GIT_ATTR_SOURCE, which it would not read, but with no global attributes file.
    const now = scan([], { read, files: { version: "git version 2.42.0\n", all: [".gitattributes", "conf/.gitattributes"] } });
    assert.equal(now.exit, 0, now.lines.join("\n"));
    const plain = scan([], { read, files: { version: "git version 2.39.5\n", all: [".gitattributes"] } });
    assert.equal(plain.exit, 0, plain.lines.join("\n"));
    const env = plain.calls.find((c) => c.program === "gitleaks" && c.args[0] === "git").env;
    assert.equal(env.GIT_ATTR_SOURCE, undefined);
    assert.equal(env.GIT_CONFIG_KEY_0, "core.attributesFile");
    assert.equal(env.GIT_CONFIG_VALUE_0, join(plain.out, "attributes"));
    // An unreadable .gitattributes and a git with no version count as hiding and as old.
    const unread = scan([], { files: { version: "", all: ["x/.gitattributes"] } });
    assert.equal(unread.exit, 4);
    assert.match(unread.lines[0], /x\/\.gitattributes sets .*and git of unknown version cannot read/);
    assert.deepEqual(gitVersionOf("git version 2.50.1 (Apple Git-155)"), [2, 50]);
    assert.equal(gitVersionOf("not git"), null);
});
