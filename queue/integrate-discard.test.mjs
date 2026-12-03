// discard and worktrees end to end: what is refused without --force, a state file the queue would not have made,
// and a job still marked running whose process is gone or is another one now.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { git } from "./testkit.mjs";
import { bootId, startTicks } from "./linux.mjs";
import { branches, cli, editLine, isolated, MY_BORN, PASS, sandbox, status, worktreeCount } from "./integrate.testkit.mjs";

const { cmdDiscard, worktreeLines } = await import("./integrate.mjs");
const { worktreesDir } = await import("./worktree.mjs");

test("discard: refuses unmerged commits and uncommitted changes without --force, and removes them with it", async () => {
    const box = sandbox();
    const passed = await isolated(box, "shop-api: edit", editLine(1, "ONE"));
    const refused = await cli(box, ["discard", passed.id]);
    assert.deepEqual([refused.code, refused.stderr], [2, `dotime-queue: discard: branch ${passed.branch} has 1 commit not in master; `
        + "nothing was removed; add --force to remove them anyway\n"]);
    assert.equal(existsSync(passed.worktree), true);
    const failed = await isolated(box, "shop-api: other", editLine(2, "TWO", 1));
    const dirty = await cli(box, ["discard", failed.id]);
    assert.deepEqual([dirty.code, dirty.stderr], [2, `dotime-queue: discard: ${failed.worktree} has 1 uncommitted change; `
        + "nothing was removed; add --force to remove them anyway\n"]);
    for (const job of [passed, failed]) {
        const out = await cli(box, ["discard", job.id, "--force"]);
        assert.deepEqual([out.code, out.stderr], [0, `dotime-queue: discarded: job ${job.id}; removed ${job.worktree} and branch ${job.branch}\n`]);
        assert.equal(existsSync(job.worktree), false);
    }
    assert.deepEqual([branches(box.repo), worktreeCount(box.repo), status(box.repo)], [["master"], 1, ""]);
    assert.equal((await cli(box, ["discard", "--force"])).code, 2);
});

test("discard and integrate refuse a state file whose folder, branch, base or links the queue would not have made", async () => {
    const box = sandbox();
    const job = await isolated(box, "shop-api: edit", editLine(1, "ONE"));
    const other = await isolated(box, "shop-api: other", editLine(2, "TWO"));
    const file = join(worktreesDir(box.home), `${job.id}.json`);
    const kept = JSON.parse(readFileSync(file, "utf8"));
    const sibling = join(dirname(worktreesDir(box.home)), `worktrees-x`, `victim-${job.id}`);
    mkdirSync(sibling, { recursive: true });
    writeFileSync(join(sibling, "keep.txt"), "mine\n");
    git(box.repo, "branch", "keep-me");
    const tampered = [
        { worktree: sibling },
        { worktree: join(worktreesDir(box.home), "..", "worktrees-x", `victim-${job.id}`) },
        { worktree: other.worktree },
        { branch: "keep-me" },
        { branch: other.branch },
        { base: "--all" },
        { baseBranch: "--orphan" },
        { links: ["../../keep.txt"] },
        { linkPaths: [sibling] },
    ];
    for (const change of tampered) {
        const text = JSON.stringify({ ...kept, ...change });
        writeFileSync(file, text);
        for (const words of [["discard", job.id, "--force"], ["integrate", job.id, "--", ...PASS]]) {
            const out = await cli(box, words);
            assert.equal(out.code, 2, `${JSON.stringify(change)} ${words[0]}: ${out.stderr}`);
            assert.match(out.stderr, new RegExp(`the state file of job ${job.id} is not one the queue wrote: .*; nothing was removed`));
            assert.equal(readFileSync(file, "utf8"), text, "the state file is kept as it was");
        }
    }
    assert.equal(readFileSync(join(sibling, "keep.txt"), "utf8"), "mine\n");
    assert.deepEqual([existsSync(job.worktree), existsSync(other.worktree)], [true, true]);
    assert.ok(branches(box.repo).includes("keep-me") && branches(box.repo).includes(other.branch) && branches(box.repo).includes(job.branch));
    assert.equal((await cli(box, ["worktrees"])).stdout.includes(other.id), true, "the other job is still listed");
    writeFileSync(file, JSON.stringify(kept));
    const out = await cli(box, ["discard", job.id, "--force"]);
    assert.deepEqual([out.code, out.stderr], [0, `dotime-queue: discarded: job ${job.id}; removed ${job.worktree} and branch ${job.branch}\n`]);
});

test("discard: a worktree folder that was deleted by hand is forgotten by git, and its branch removed", async () => {
    const box = sandbox();
    const job = await isolated(box, "shop-api: look", PASS);
    rmSync(job.worktree, { recursive: true, force: true });
    const out = await cli(box, ["discard", job.id]);
    assert.equal(out.code, 0, out.stderr);
    assert.deepEqual([branches(box.repo), worktreeCount(box.repo)], [["master"], 1]);
});

test("worktrees: one line per kept job with its outcome and age, or none", async () => {
    const box = sandbox();
    assert.deepEqual(await cli(box, ["worktrees"]), { code: 0, stdout: "worktrees: none\n", stderr: "" });
    const job = await isolated(box, "shop-api: edit", editLine(1, "x", 3));
    const out = await cli(box, ["worktrees"]);
    assert.equal(out.stdout, `worktree ${job.id}: "shop-api: edit", branch ${job.branch}, folder ${job.worktree}, failed, exit 3, 0 min old\n`);
    assert.equal((await cli(box, ["worktrees", "--all"])).code, 2);
});

test("worktreeLines: a job still marked running whose process is gone ended without a result", () => {
    const state = { id: "0a1b2c3d", label: "docs: build", branch: "dotime/docs-build-0a1b2c3d", worktree: "/nowhere/docs-0a1b2c3d" };
    const lines = worktreeLines([{ ...state, outcome: "running", pid: 99, createdAt: 0, exit: null }], 12 * 60_000, () => false);
    assert.deepEqual(lines, ['worktree 0a1b2c3d: "docs: build", branch dotime/docs-build-0a1b2c3d, folder /nowhere/docs-0a1b2c3d, '
        + "folder missing, ended without a result, 12 min old"]);
    const asked = [];
    worktreeLines([{ ...state, outcome: "running", pid: 99, born: 5, ticks: 91_000, boot: "b", createdAt: 0 }], 0, (...args) => asked.push(args));
    assert.deepEqual(asked, [[99, 5, { ticks: 91_000, boot: "b" }]], "the ticks and boot of the job are passed on");
});

const stateOf = (box, id) => join(box.home, "worktrees", `${id}.json`);
const editState = (box, id, change) => writeFileSync(stateOf(box, id), JSON.stringify({ ...JSON.parse(readFileSync(stateOf(box, id), "utf8")), ...change }));

test("discard: commits that git cannot count are an issue, not 0 commits ahead; --force still removes the job", async () => {
    const box = sandbox();
    const job = await isolated(box, "shop-api: edit", editLine(1, "ONE"));
    editState(box, job.id, { baseBranch: "gone-away", base: "f".repeat(40) });
    const out = await cli(box, ["discard", job.id]);
    assert.equal(out.code, 2);
    assert.match(out.stderr, new RegExp(`^dotime-queue: discard: the commits of branch ${job.branch} not in gone-away could not be counted: `
        + ".+; nothing was removed; add --force to remove them anyway\n$"));
    assert.equal(existsSync(job.worktree), true);
    assert.equal((await cli(box, ["discard", job.id, "--force"])).code, 0);
    assert.deepEqual([existsSync(job.worktree), branches(box.repo)], [false, ["master"]]);
});

test("discard: a job still marked running whose pid now names a process that started later is not running", async () => {
    const box = sandbox();
    const job = await isolated(box, "shop-api: look", PASS);
    // The state names this test process, with its own start in clock ticks and boot on Linux (both null elsewhere).
    const ticks = startTicks(process.pid);
    editState(box, job.id, { outcome: "running", exit: null, pid: process.pid, born: MY_BORN, ticks, boot: bootId() });
    const busy = await cli(box, ["discard", job.id, "--force"]);
    assert.deepEqual([busy.code, busy.stderr], [2, `dotime-queue: discard: job ${job.id} is still running, pid ${process.pid}\n`]);
    editState(box, job.id, { born: MY_BORN - 3_600_000, ticks: ticks === null ? null : ticks - 1 });
    const out = await cli(box, ["discard", job.id]);
    assert.equal(out.code, 0, out.stderr);
    assert.equal(existsSync(job.worktree), false);
});

test("discard: the running check is given the ticks and boot the job state keeps", async () => {
    const box = sandbox();
    const job = await isolated(box, "shop-api: look", PASS);
    const kept = { ticks: 63_000, boot: "6a5b4c3d-2e1f-4a0b-9c8d-7e6f5a4b3c2d" };
    editState(box, job.id, { outcome: "running", exit: null, pid: 4300, born: MY_BORN, ...kept });
    const asked = [], said = [];
    const same = (pid, born, marks) => { asked.push([pid, born, marks]); return true; };
    const code = cmdDiscard(["discard", job.id, "--force"], { files: { home: box.home } }, { say: (text) => said.push(text), env: box.env, same });
    assert.deepEqual([code, said], [2, [`discard: job ${job.id} is still running, pid 4300`]]);
    assert.deepEqual(asked, [[4300, MY_BORN, kept]]);
});
