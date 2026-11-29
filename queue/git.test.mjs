import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { git as testGit, isolateProcess, makeRepo, tempDir } from "./testkit.mjs";

isolateProcess("git");
const { absolutePath, git, gitState, hiddenFiles, isRepository, porcelainClean, readOnlyGit, repoName, repoTop } = await import("./git.mjs");
const { folderProject } = await import("./project.mjs");

test("git: the output as text or bytes, and null when git fails", () => {
    const repo = makeRepo(join(tempDir("git"), "shop-api"));
    assert.equal(/^[0-9a-f]{40}\n$/.test(git(repo, ["rev-parse", "HEAD"])), true);
    assert.equal(Buffer.isBuffer(git(repo, ["status", "--porcelain"], { encoding: "buffer" })), true);
    assert.equal(git(repo, ["rev-parse", "no-such-revision"]), null);
    assert.equal(git(tempDir("git"), ["rev-parse", "HEAD"]), null);
    // A git alias that sleeps outlasts the timeout on any machine, however fast git itself is.
    assert.equal(git(repo, ["-c", "alias.slow=!sleep 2", "slow"], { timeout: 100 }), null, "a call that runs out of time");
});

test("git: output above 1 MB gives null unless a larger maxBuffer is given", () => {
    const big = "0123456789abcdef\n".repeat(80_000);
    const repo = makeRepo(join(tempDir("git-big"), "media-site"), { "big.txt": big });
    assert.equal(git(repo, ["show", "HEAD:big.txt"]), null, "the default cap of 1 MB, as gitState uses it");
    assert.equal(git(repo, ["show", "HEAD:big.txt"], { maxBuffer: 4 * 1024 * 1024 }), big);
});

test("repoName: the repository folder, the main one for a linked worktree, null outside git", () => {
    const root = tempDir("git"), repo = makeRepo(join(root, "docs-site"), { "pages/intro.md": "# intro\n" });
    assert.equal(repoName(join(repo, "pages")), "docs-site");
    testGit(repo, "worktree", "add", "-q", join(root, "docs-site-preview"), "-b", "preview");
    assert.equal(repoName(join(root, "docs-site-preview")), "docs-site");
    const plain = join(tempDir("git"), "scratch");
    mkdirSync(plain);
    assert.equal(repoName(plain), null);
});

test("repoTop: the top folder from a subfolder of a repository, null outside git", () => {
    const repo = makeRepo(join(tempDir("git-top"), "shop-api"), { "src/main.txt": "x\n" });
    assert.equal(repoTop(join(repo, "src")), realpathSync(repo));
    assert.equal(repoTop(repo), realpathSync(repo));
    assert.equal(repoTop(tempDir("git-top-plain")), null);
});

test("porcelainClean: clean for no output and for untracked node_modules links only", () => {
    for (const status of [
        "?? notes.txt\n", "A  node_modules\n", "?? node_modules.bak\n", " D node_modules\n",
        "?? node_modules\n M lib/price.js\n", " M lib/price.js\n", "?? tools/cache/node_modules/\n",
    ]) {
        assert.equal(porcelainClean(status), false, JSON.stringify(status));
    }
    for (const status of [
        "?? packages/ui/node_modules\n", "?? packages/ui/node_modules\n?? node_modules\n", "?? node_modules\n", "",
    ]) assert.equal(porcelainClean(status), true, JSON.stringify(status));
});

test("gitState: null answers outside a repository", () => {
    assert.deepEqual(gitState(tempDir("journal")), { head: null, clean: null });
});

test("isRepository: true in a repository, also one with no commits yet, and false outside git", () => {
    const empty = tempDir("git-empty");
    testGit(empty, "init", "-q");
    assert.deepEqual([isRepository(makeRepo(tempDir("git-repo"))), isRepository(empty), isRepository(tempDir("git-none"))], [true, true, false]);
});

test("gitState: reports the commit, and clean until a file changes or appears", () => {
    const repo = makeRepo(join(tempDir("journal"), "shop-api"), { "lib/price.js": "export const vat = 0.2;\n" });
    const before = gitState(repo);
    assert.equal(/^[0-9a-f]{40}$/.test(before.head), true);
    assert.equal(before.clean, true);
    writeFileSync(join(repo, "lib", "tax.js"), "export const rate = 0.1;\n");
    assert.deepEqual(gitState(repo), { head: before.head, clean: false });
});

/** The three ways a repository's own git settings hide an edit from git status, each applied to a fresh repository:
 *  the edit it hides is made after the trick. */
const editPrice = (repo) => writeFileSync(join(repo, "lib", "price.js"), "export const vat = 0;\n");
const HIDING_TRICKS = [
    ["skip-worktree", (repo) => testGit(repo, "update-index", "--skip-worktree", "lib/price.js"), editPrice],
    ["assume-unchanged", (repo) => testGit(repo, "update-index", "--assume-unchanged", "lib/price.js"), editPrice],
    ["status.showUntrackedFiles=no", (repo) => testGit(repo, "config", "status.showUntrackedFiles", "no"),
        (repo) => writeFileSync(join(repo, "lib", "tax.js"), "export const rate = 0;\n")],
];

test("gitState: an edit hidden by skip-worktree, assume-unchanged or status.showUntrackedFiles=no is a change", () => {
    for (const [trick, hide, edit] of HIDING_TRICKS) {
        const repo = makeRepo(join(tempDir("git-hide"), "shop-api"), { "lib/price.js": "export const vat = 0.2;\n" });
        hide(repo);
        edit(repo);
        assert.equal(testGit(repo, "status", "--porcelain"), "", `${trick}: plain git status shows nothing`);
        assert.equal(gitState(repo).clean, false, trick);
        assert.equal(gitState(join(repo, "lib")).clean, false, `${trick}, from a subfolder`);
    }
});

test("gitState: a file flagged skip-worktree or assume-unchanged counts as a change even before it is edited", () => {
    for (const flag of ["--skip-worktree", "--assume-unchanged"]) {
        const repo = makeRepo(join(tempDir("git-flag"), "shop-api"), { "lib/price.js": "export const vat = 0.2;\n", "readme.md": "# shop\n" });
        testGit(repo, "update-index", flag, "lib/price.js");
        assert.equal(gitState(repo).clean, false, flag);
        assert.deepEqual(hiddenFiles(join(repo, "lib")), ["lib/price.js"], `${flag}: named from the top folder`);
        testGit(repo, "update-index", flag.replace("--", "--no-"), "lib/price.js");
        assert.deepEqual([gitState(repo).clean, hiddenFiles(repo)], [true, []], `${flag} cleared`);
    }
    assert.equal(hiddenFiles(tempDir("git-none")), null);
});

test("gitState: a node_modules symlink escapes the `node_modules/` ignore rule, and the tree still counts as clean", () => {
    const repo = makeRepo(join(tempDir("journal"), "docs-site"), { ".gitignore": "node_modules/\n", "index.md": "# docs\n" });
    symlinkSync(tempDir("shared-modules"), join(repo, "node_modules"));
    assert.equal(gitState(repo).clean, true);
    writeFileSync(join(repo, "index.md"), "# docs, edited\n");
    assert.equal(gitState(repo).clean, false);
});

test("readOnlyGit: no index lock, no watcher program, and the caller's own settings kept", () => {
    assert.deepEqual(readOnlyGit({ KEEP: "1" }), {
        KEEP: "1", GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.fsmonitor",
        GIT_CONFIG_VALUE_0: "false",
    });
    const added = readOnlyGit({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.pager", GIT_CONFIG_VALUE_0: "cat" });
    assert.deepEqual(
        [added.GIT_CONFIG_COUNT, added.GIT_CONFIG_KEY_0, added.GIT_CONFIG_KEY_1, added.GIT_CONFIG_VALUE_1],
        ["2", "core.pager", "core.fsmonitor", "false"],
    );
});

test("readOnlyGit: leaves out the variables that name another repository, work tree, index or objects", () => {
    const named = {
        GIT_DIR: "/elsewhere/.git", GIT_WORK_TREE: "/elsewhere", GIT_INDEX_FILE: "/elsewhere/.git/index",
        GIT_COMMON_DIR: "/elsewhere/.git", GIT_OBJECT_DIRECTORY: "/elsewhere/.git/objects",
        GIT_ALTERNATE_OBJECT_DIRECTORIES: "/elsewhere/.git/objects", KEEP: "1",
    };
    const env = readOnlyGit(named);
    for (const name of Object.keys(named).filter((n) => n !== "KEEP")) assert.equal(name in env, false, name);
    assert.equal(env.KEEP, "1");
});

test("the queue's git calls read the folder they name, also when GIT_DIR and GIT_WORK_TREE point at another repository", () => {
    const repo = makeRepo(join(tempDir("named"), "shop-api"), { "a.txt": "a\n" });
    const other = makeRepo(join(tempDir("other"), "docs-site"), { "b.txt": "b\n" });
    writeFileSync(join(other, "b.txt"), "changed\n");
    const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
    process.env.GIT_DIR = join(other, ".git");
    process.env.GIT_WORK_TREE = other;
    try {
        assert.equal(git(repo, ["rev-parse", "--show-toplevel"]).trim(), realpathSync(repo));
        assert.equal(gitState(repo).clean, true);
    } finally {
        for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
});

test("the queue's git calls do not start a watcher program named in the repository's settings", async () => {
    const repo = makeRepo(tempDir("project")), marker = join(tempDir("project-marker"), "watcher-ran");
    testGit(repo, "config", "core.fsmonitor", `touch '${marker}'; false`);
    assert.equal(testGit(repo, "config", "core.fsmonitor").trim(), `touch '${marker}'; false`);
    folderProject(repo);
    gitState(repo);
    assert.equal(existsSync(marker), false);
});

/** Runs code (an ES module body) in a child node whose folder holds an executable named git that writes a file when
 *  run, with "." first on PATH; gives { ran, out }: whether the planted program ran, and what the code printed. */
function withPlantedGit(code, folder = tempDir("planted")) {
    const marker = join(folder, "planted-ran.txt");
    writeFileSync(join(folder, "git"), `#!/bin/sh\necho ran > "${marker}"\nexit 0\n`);
    chmodSync(join(folder, "git"), 0o755);
    const ran = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
        cwd: folder, encoding: "utf8", env: { ...process.env, PATH: `.${delimiter}${process.env.PATH}` },
    });
    assert.equal(ran.status, 0, ran.stderr);
    return { ran: existsSync(marker), out: ran.stdout.trim() };
}

test("absolutePath and readOnlyGit keep only the absolute entries of PATH, and nothing else changes", () => {
    const path = ["/usr/bin", ".", "", "node_modules/.bin", "/bin"].join(delimiter);
    assert.deepEqual(absolutePath({ PATH: path, KEEP: "1" }), { PATH: ["/usr/bin", "/bin"].join(delimiter), KEEP: "1" });
    assert.deepEqual(absolutePath({ KEEP: "1" }), { KEEP: "1" });
    assert.deepEqual(absolutePath({ PATH: [".", "bin"].join(delimiter) }), { PATH: ["/usr/bin", "/bin"].join(delimiter) });
    assert.equal(readOnlyGit({ PATH: path }).PATH, ["/usr/bin", "/bin"].join(delimiter));
});

test("the queue's git calls never run a program named git in the folder when PATH starts with a relative entry", () => {
    const repo = makeRepo(join(tempDir("planted-git"), "docs-site"), { "index.md": "# docs\n" });
    const gitModule = JSON.stringify(new URL("./git.mjs", import.meta.url).href);
    const seen = withPlantedGit(`import { gitState } from ${gitModule}; console.log(gitState(process.cwd()).clean);`, repo);
    assert.deepEqual(seen, { ran: false, out: "false" }, "the repository has the planted file, so it is not clean");
    // A PATH of "." alone: an empty PATH would be searched as the current folder too.
    const alone = withPlantedGit(`process.env.PATH = "."; const { gitState } = await import(${JSON.stringify(new URL("./git.mjs", import.meta.url).href)}); `
        + `console.log(gitState(process.cwd()).clean);`, repo);
    assert.equal(alone.ran, false);
});
