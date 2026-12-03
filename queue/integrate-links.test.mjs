// What a job folder holds or points to: a user's own worktree, ignored files, node_modules and isolateLinks paths,
// and a link in place of the job's folder, which is never followed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { git } from "./testkit.mjs";
import { branches, cli, editLine, isolated, NODE, PASS, sandbox, status, worktreeCount } from "./integrate.testkit.mjs";

/** A node script that writes each file of files (path to text), making folders, then exits 0. */
const writeFiles = (files) => [NODE, "-e", `const fs = require("node:fs"), path = require("node:path"); `
    + `for (const [f, t] of Object.entries(${JSON.stringify(files)})) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); }`];
const commonDir = (repo) => git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir").trim();

test("integrate and discard never forget a user's own worktree whose folder was moved away, nor its staged changes", async () => {
    const box = sandbox();
    const side = join(realpathSync(dirname(box.repo)), "side"), away = join(dirname(box.repo), "side-away");
    git(box.repo, "worktree", "add", "-q", "-b", "side", side);
    writeFileSync(join(side, "staged.txt"), "kept\n");
    git(side, "add", "staged.txt");
    renameSync(side, away);
    const admin = join(commonDir(box.repo), "worktrees", "side");
    const index = readFileSync(join(admin, "index"));
    const a = await isolated(box, "shop-api: edit", editLine(1, "ONE"));
    const b = await isolated(box, "shop-api: other", editLine(2, "TWO"));
    const c = await isolated(box, "shop-api: look", PASS);
    rmSync(c.worktree, { recursive: true, force: true });
    assert.equal((await cli(box, ["integrate", a.id, "--", ...PASS])).code, 0);
    assert.equal((await cli(box, ["discard", b.id, "--force"])).code, 0);
    assert.equal((await cli(box, ["discard", c.id])).code, 0);
    assert.deepEqual([existsSync(admin), readFileSync(join(admin, "index")).equals(index)], [true, true]);
    assert.match(git(box.repo, "worktree", "list", "--porcelain"), new RegExp(`^worktree ${side}$`, "m"));
    assert.equal(worktreeCount(box.repo), 2);
    renameSync(away, side);
    assert.equal(git(side, "status", "--porcelain"), "A  staged.txt\n");
});

test("integrate: ignored files the job made are removed with its folder, and the end line counts them", async () => {
    const box = sandbox({ files: { ".gitignore": ".env\nlogs/\n" } });
    const job = await isolated(box, "shop-api: edit", [...writeFiles({ ".env": "TOKEN=x\n", "logs/a.log": "a\n", "notes.txt": "new\n" })]);
    const out = await cli(box, ["integrate", job.id, "--", ...PASS]);
    assert.equal(out.code, 0, out.stderr);
    assert.match(out.stderr, /; removed the job's worktree and branch; removed 2 ignored files from the job folder\n$/);
    assert.equal(existsSync(job.worktree), false);
});

test("run --isolate: a node_modules folder, also one git does not ignore, and isolateLinks paths are never committed", async () => {
    const box = sandbox({ config: { isolateLinks: ["cache"] } });
    const job = await isolated(box, "shop-api: install", writeFiles({
        "node_modules/pkg/index.js": "x\n", "web/node_modules/b.js": "y\n", "cache/c.bin": "z\n", "notes.txt": "new\n",
    }));
    assert.equal(job.code, 0);
    assert.equal(git(box.repo, "show", "--name-only", "--format=", job.branch), "notes.txt\n");
    assert.equal(git(box.repo, "ls-tree", "-r", "--name-only", job.branch), "notes.txt\n");
    const out = await cli(box, ["integrate", job.id, "--", ...PASS]);
    assert.equal(out.code, 0, out.stderr);
    assert.match(out.stderr, /; removed 3 ignored files from the job folder\n$/);
    assert.deepEqual([readFileSync(join(box.repo, "notes.txt"), "utf8"), status(box.repo), existsSync(job.worktree)], ["new\n", "", false]);
});

test("integrate and discard never touch what an isolateLinks link points to", async () => {
    const box = sandbox({ config: { isolateLinks: ["node_modules"] }, files: { ".gitignore": "node_modules/\n" } });
    const pkg = join(box.repo, "node_modules", "pkg", "index.js");
    mkdirSync(dirname(pkg), { recursive: true });
    writeFileSync(pkg, "module.exports = 1;\n");
    const useIt = [NODE, "-e", "process.exit(require('./node_modules/pkg/index.js') === 1 ? 0 : 7)"];
    const edit = "require('./node_modules/pkg/index.js'); require('node:fs').writeFileSync('notes.txt', 'a\\n')";
    const a = await isolated(box, "shop-api: edit", [NODE, "-e", edit]);
    const b = await isolated(box, "shop-api: other", editLine(2, "TWO"));
    assert.deepEqual([a.code, b.code], [0, 0]);
    const landed = await cli(box, ["integrate", a.id, "--", ...useIt]);
    assert.equal(landed.code, 0, landed.stderr);
    assert.equal((await cli(box, ["discard", b.id, "--force"])).code, 0);
    assert.deepEqual([existsSync(join(box.repo, "node_modules")), readFileSync(pkg, "utf8")], [true, "module.exports = 1;\n"]);
    assert.deepEqual([status(box.repo), existsSync(a.worktree), existsSync(b.worktree)], ["", false, false]);
});

test("discard and integrate refuse a job folder that is a link to another worktree, and remove nothing", async () => {
    const box = sandbox();
    const job = await isolated(box, "shop-api: edit", editLine(1, "ONE"));
    const victim = join(realpathSync(dirname(box.repo)), "victim");
    git(box.repo, "worktree", "add", "-q", "-b", "victim", victim);
    writeFileSync(join(victim, "work.txt"), "not committed\n");
    rmSync(job.worktree, { recursive: true, force: true });
    symlinkSync(victim, job.worktree);
    for (const words of [["discard", job.id, "--force"], ["integrate", job.id, "--", ...PASS]]) {
        const out = await cli(box, words);
        assert.equal(out.code, 2, `${words[0]}: ${out.stderr}`);
        assert.match(out.stderr, /is a link, not a folder the queue made; nothing was removed/);
    }
    assert.equal(readFileSync(join(victim, "work.txt"), "utf8"), "not committed\n");
    assert.ok(branches(box.repo).includes("victim") && branches(box.repo).includes(job.branch));
});

test("integrate: a link put in place of the job's folder while the check runs is not followed when the job is removed", async () => {
    const box = sandbox();
    const job = await isolated(box, "shop-api: edit", editLine(1, "ONE"));
    const victim = join(realpathSync(dirname(box.repo)), "victim");
    git(box.repo, "worktree", "add", "-q", "-b", "victim", victim);
    const swap = [NODE, "-e", `const fs = require("node:fs"); fs.rmSync(${JSON.stringify(job.worktree)}, { recursive: true, force: true }); `
        + `fs.symlinkSync(${JSON.stringify(victim)}, ${JSON.stringify(job.worktree)});`];
    const out = await cli(box, ["integrate", job.id, "--", ...swap]);
    assert.match(out.stderr, /the job was kept: .*is a link/);
    assert.equal(existsSync(join(victim, "notes.txt")), true, "the other worktree is still there");
    assert.match(git(box.repo, "worktree", "list", "--porcelain"), new RegExp(`^worktree ${victim}$`, "m"));
});
