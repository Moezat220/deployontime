// The worktree module on its own, for the parts a command line cannot steer: the label slug, the id that is picked,
// the leftovers kept or dropped, and which saved states are trusted. Isolated runs end to end are in
// worktree-isolate.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, isolateProcess, makeRepo, tempDir } from "./testkit.mjs";

isolateProcess("worktree");
const { checkState, dropLeftovers, labelSlug, listStates, makeWorktree, MARKS, prepareIsolate, readState, worktreesDir } = await import("./worktree.mjs");
const { sameProcess } = await import("./proctree.mjs");
const { startMarks } = await import("./linux.mjs");

test("labelSlug: lowercase letters, digits and dashes, at most 40 characters, job without a label", () => {
    assert.equal(labelSlug("Shop-API: Rename the Price Field!"), "shop-api-rename-the-price-field");
    assert.equal(labelSlug("unnamed"), "job");
    assert.equal(labelSlug(":::"), "job");
    assert.equal(labelSlug(`docs: ${"x".repeat(60)}`).length, 40);
    assert.equal(labelSlug("a: b                                    c"), "a-b-c");
});

test("makeWorktree: a branch, folder or state file that is already there makes it pick a new id", () => {
    const home = tempDir("iso-ids"), repo = makeRepo(join(tempDir("iso-ids-repo"), "docs-site"));
    git(repo, "branch", "dotime/docs-site-build-aaaaaaaa");
    mkdirSync(join(home, "worktrees", "docs-site-bbbbbbbb"), { recursive: true });
    writeFileSync(join(home, "worktrees", "cccccccc.json"), "{}");
    const ids = ["aaaaaaaa", "bbbbbbbb", "cccccccc", "dddddddd"];
    const { checkout } = prepareIsolate(repo);
    const made = makeWorktree({ label: "docs-site: build", checkout, home, links: [], pid: 1, command: "make", now: 0 },
        { id: () => ids.shift() });
    assert.equal(made.state.id, "dddddddd");
    assert.equal(made.state.branch, "dotime/docs-site-build-dddddddd");
    const none = makeWorktree({ label: "docs-site: build", checkout, home, links: [], pid: 1, command: "make", now: 0 },
        { id: () => "aaaaaaaa" });
    assert.deepEqual(none, { error: "no free id for the worktree after 8 tries" });
});

test("dropLeftovers: after a clock step a live integrate's temporary worktree is kept by its ticks and boot; without them the age decides", () => {
    const home = tempDir("iso-leftovers"), dir = join(home, "worktrees"), born = 40_000_000;
    const boot = "4b3a2918-0f7e-4d6c-a5b4-c3d2e1f0a9b8";
    const plant = (suffix, marks) => {
        const name = `0a1b2c3d-integrate-${process.pid}-${suffix}`;
        mkdirSync(join(dir, name), { recursive: true });
        writeFileSync(join(dir, `${name}.owner.json`), JSON.stringify({ pid: process.pid, born, ...marks, top: "/nowhere", job: "0a1b2c3d" }));
        return join(dir, name);
    };
    const kept = plant("11111111", { ticks: 91_000, boot });
    const old = plant("22222222", {});
    const otherBoot = plant("33333333", { ticks: 91_000, boot: "a9b8c7d6-e5f4-4321-8fed-cba987654321" });
    // The integrate runs on, but the wall clock was set an hour ahead, so its age alone says it is gone.
    const stepped = (pid, at, opts) => sameProcess(pid, at, {
        ...opts, isAlive: () => true, ages: () => new Map([[pid, 30]]), now: born + 30_000 + 3_600_000, readTicks: () => 91_000, readBoot: () => boot,
    });
    assert.deepEqual(dropLeftovers(home, {}, { same: stepped }).sort(), [old, otherBoot].sort());
    assert.deepEqual([existsSync(kept), existsSync(`${kept}.owner.json`)], [true, true], "the live integrate's worktree stays mid-merge");
});

test("makeWorktree: the state of this process's job keeps its start in clock ticks and the boot (Linux); another pid's none", () => {
    const home = tempDir("iso-marks"), repo = makeRepo(join(tempDir("iso-marks-repo"), "docs-site"));
    const { checkout } = prepareIsolate(repo);
    assert.deepEqual(MARKS, startMarks(process.pid));
    const job = { label: "docs-site: build", checkout, home, links: [], command: "make", now: 0 };
    const own = makeWorktree({ ...job, pid: process.pid }, { id: () => "aaaaaaaa" }).state;
    assert.deepEqual({ ticks: own.ticks, boot: own.boot }, { ticks: MARKS.ticks, boot: MARKS.boot });
    const other = makeWorktree({ ...job, pid: 4101 }, { id: () => "bbbbbbbb" }).state;
    assert.deepEqual([other.ticks, other.boot], [undefined, undefined]);
});

test("checkState: only a state whose folder, branch, base and links the queue would make; readState and listStates skip the rest", () => {
    const home = tempDir("iso-state");
    mkdirSync(worktreesDir(home), { recursive: true });
    const id = "0a1b2c3d";
    const good = {
        v: 1, id, branch: `dotime/shop-api-edit-${id}`, worktree: join(worktreesDir(home), `shop-api-${id}`), base: "a".repeat(40),
        baseBranch: "main", links: ["node_modules"], linkPaths: ["node_modules", "vendor/cache"], createdAt: 1,
    };
    assert.equal(checkState(home, good), null);
    assert.equal(checkState(home, { ...good, base: "b".repeat(64), baseBranch: null }), null);
    for (const change of [
        { worktree: join(`${worktreesDir(home)}-x`, `shop-api-${id}`) }, { worktree: join(worktreesDir(home), `shop-api-ffffffff`) },
        { worktree: `shop-api-${id}` }, { worktree: join(worktreesDir(home), "deeper", `shop-api-${id}`) },
        { branch: "main" }, { branch: `dotime/x-ffffffff` }, { base: "HEAD" }, { baseBranch: "--force" },
        { links: ["../x"] }, { links: ["/etc"] }, { linkPaths: ["a/../../b"] }, { links: "node_modules" },
    ]) assert.notEqual(checkState(home, { ...good, ...change }), null, JSON.stringify(change));
    // A state folder reached through a link still finds its jobs: paths are compared by their real path.
    const linked = join(tempDir("iso-state-link"), "home");
    symlinkSync(home, linked);
    assert.equal(checkState(linked, good), null);
    // A job folder that is a link, also to a folder in the worktrees folder, is refused.
    const other = join(tempDir("iso-state-other"), "work");
    mkdirSync(other);
    symlinkSync(other, good.worktree);
    assert.match(checkState(home, good), /is a link/);
    // unlinkSync removes the link itself; rmSync refuses a link that points to a folder on newer Node.
    unlinkSync(good.worktree);
    mkdirSync(join(worktreesDir(home), `real-${id}`));
    symlinkSync(join(worktreesDir(home), `real-${id}`), good.worktree);
    assert.match(checkState(home, good), /is a link/);
    unlinkSync(good.worktree);
    writeFileSync(join(worktreesDir(home), `${id}.json`), JSON.stringify({ ...good, branch: "main" }));
    assert.deepEqual([readState(home, id), listStates(home)], [null, []]);
    writeFileSync(join(worktreesDir(home), `${id}.json`), JSON.stringify(good));
    assert.deepEqual([readState(home, id), listStates(home).length], [good, 1]);
});
