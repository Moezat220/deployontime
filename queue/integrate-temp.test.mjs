// The temporary worktree of a running integrate: removed once its process is gone, kept while it lives, and never
// taken from a folder or link that only looks like one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { git } from "./testkit.mjs";
import { cli, editLine, isolated, MY_BORN, NODE, PASS, sandbox, worktreeCount } from "./integrate.testkit.mjs";

const { cmdIntegrate } = await import("./integrate.mjs");
const { worktreesDir } = await import("./worktree.mjs");

/** The pid of a process that has ended. */
async function deadPid() {
    const child = spawn(NODE, ["-e", ""], { stdio: "ignore" });
    await new Promise((resolve) => child.on("close", resolve));
    return child.pid;
}

test("worktrees, integrate and discard remove a temporary integrate worktree whose process is gone, and keep a live one", async () => {
    const box = sandbox();
    const dir = join(box.home, "worktrees");
    mkdirSync(dir, { recursive: true });
    const plant = (pid, born) => {
        const name = `0a1b2c3d-integrate-${pid}-${born === MY_BORN ? "11111111" : "22222222"}`;
        git(box.repo, "worktree", "add", "-q", "--detach", join(dir, name), "HEAD");
        writeFileSync(join(dir, `${name}.owner.json`), JSON.stringify({ pid, born, top: box.repo, job: "0a1b2c3d" }));
        return join(dir, name);
    };
    const dead = plant(await deadPid(), MY_BORN - 1000);
    const live = plant(process.pid, MY_BORN);
    const reused = join(dir, `0a1b2c3d-integrate-${process.pid}-33333333`);
    git(box.repo, "worktree", "add", "-q", "--detach", reused, "HEAD");
    writeFileSync(`${reused}.owner.json`, JSON.stringify({ pid: process.pid, born: MY_BORN - 3_600_000, top: box.repo, job: "0a1b2c3d" }));
    assert.equal(worktreeCount(box.repo), 4);
    assert.deepEqual(await cli(box, ["worktrees"]), { code: 0, stdout: "worktrees: none\n", stderr: "" });
    assert.deepEqual([existsSync(dead), existsSync(`${dead}.owner.json`), existsSync(reused), existsSync(live)], [false, false, false, true]);
    assert.equal(worktreeCount(box.repo), 2);
    const job = await isolated(box, "shop-api: look", PASS);
    const again = plant(await deadPid(), MY_BORN);
    assert.equal((await cli(box, ["discard", job.id])).code, 0);
    assert.deepEqual([existsSync(again), existsSync(live), worktreeCount(box.repo)], [false, true, 2]);
});

test("a folder named like a temporary integrate worktree stays when it has no owner file or one that names another job", async () => {
    const box = sandbox();
    const dir = join(box.home, "worktrees");
    mkdirSync(dir, { recursive: true });
    const dead = await deadPid();
    const bare = join(dir, `abcdef12-integrate-${dead}-0a1b2c3d`);
    const other = join(dir, `abcdef12-integrate-${dead}-4e5f6a7b`);
    for (const folder of [bare, other]) git(box.repo, "worktree", "add", "-q", "--detach", folder, "HEAD");
    writeFileSync(join(bare, "work.txt"), "not committed\n");
    writeFileSync(`${other}.owner.json`, JSON.stringify({ pid: dead, born: MY_BORN - 1000, top: box.repo, job: "99999999" }));
    assert.equal((await cli(box, ["worktrees"])).code, 0);
    assert.deepEqual([existsSync(join(bare, "work.txt")), existsSync(other), worktreeCount(box.repo)], [true, true, 3]);
});

test("integrate: the owner file of its temporary worktree keeps the start marks of the process, ticks and boot", async () => {
    const box = sandbox();
    const job = await isolated(box, "shop-api: edit", editLine(2, "TWO"));
    const marks = { ticks: 41_000, boot: "1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4a5b" };
    const owners = [];
    const run = async () => {
        const dir = worktreesDir(box.home);
        for (const name of readdirSync(dir).filter((n) => n.endsWith(".owner.json"))) owners.push(JSON.parse(readFileSync(join(dir, name), "utf8")));
        return 0;
    };
    const said = [];
    const code = await cmdIntegrate(["integrate", job.id, "--", ...PASS], { settings: {}, files: { home: box.home }, cwd: box.repo },
        { say: (text) => said.push(text), run, env: box.env, marks });
    assert.equal(code, 0, said.join("\n"));
    assert.equal(owners.length, 1);
    assert.deepEqual([owners[0].pid, owners[0].ticks, owners[0].boot], [process.pid, marks.ticks, marks.boot]);
});

test("a link named like a temporary integrate worktree, with an owner file, never gets the worktree it points to removed", async () => {
    const box = sandbox();
    const dir = join(box.home, "worktrees");
    mkdirSync(dir, { recursive: true });
    const victim = join(realpathSync(dirname(box.repo)), "victim");
    git(box.repo, "worktree", "add", "-q", "-b", "victim", victim);
    writeFileSync(join(victim, "work.txt"), "not committed\n");
    const dead = await deadPid();
    const name = `0a1b2c3d-integrate-${dead}-11111111`;
    symlinkSync(victim, join(dir, name));
    writeFileSync(join(dir, `${name}.owner.json`), JSON.stringify({ pid: dead, born: MY_BORN - 1000, top: box.repo, job: "0a1b2c3d" }));
    const job = await isolated(box, "shop-api: look", PASS);
    assert.equal((await cli(box, ["worktrees"])).code, 0);
    assert.equal((await cli(box, ["discard", job.id])).code, 0);
    assert.equal(readFileSync(join(victim, "work.txt"), "utf8"), "not committed\n");
    assert.match(git(box.repo, "worktree", "list", "--porcelain"), new RegExp(`^worktree ${victim}$`, "m"));
});
