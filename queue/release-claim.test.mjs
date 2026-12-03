// The release claim: one release of a repository at a time, also from a linked worktree, held while a job or
// step of it lives and freed once none does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { git as testGit, tempDir, track, until } from "./testkit.mjs";
import { calls, cli, head, NODE, releaseLog, sandbox } from "./release.testkit.mjs";

const { repoKey } = await import("./git.mjs");
const {
    dropReleaseLock, holderWords, RELEASE_EXIT, releaseHolderGone, releaseLockHolder, stepEntry, stepGone, takeReleaseLock,
    updateReleaseLock,
} = await import("./release.mjs");
const { OWNER } = await import("./slots.mjs");
const { releasesOf } = await import("./release-log.mjs");

test("release claim: a second release of the same repository is refused while the first holds it; one whose holder is gone is taken", () => {
    const home = tempDir("release-claim");
    const dirs = { releaseLocks: join(home, "release-locks"), lost: join(home, "lost") };
    const first = takeReleaseLock(dirs, "/work/shop");
    assert.ok(first.file);
    const second = takeReleaseLock(dirs, "/work/shop", { owner: { pid: process.pid + 1, born: 1 } });
    assert.equal(second.file, undefined);
    assert.equal(second.held.pid, process.pid);
    assert.ok(takeReleaseLock(dirs, "/work/other").file, "another repository has a claim of its own");
    // A holder that has ended: its claim is freed through the claim of lost.mjs, and taken.
    const dead = spawnSync(NODE, ["-e", ""]).pid;
    writeFileSync(first.file, JSON.stringify({ pid: dead, born: Date.now() - 1000, at: Date.now() - 1000, repo: "/work/shop" }));
    const again = takeReleaseLock(dirs, "/work/shop");
    assert.ok(again.file);
    assert.equal(releaseLockHolder(dirs, "/work/shop").pid, process.pid);
});

// ---- round 2: repository identity, log failures, orphaned steps, redaction, tracked config, stops, time, verify ----

const addWorktree = (box) => {
    const wt = join(tempDir("release-wt"), "shop-wt");
    testGit(box.repo, "worktree", "add", "-q", "-b", "wt", wt);
    return wt;
};

test("release claim: a linked worktree is the same repository, so a claim taken from the main one refuses it", () => {
    const box = sandbox();
    const wt = addWorktree(box);
    assert.equal(repoKey(wt), repoKey(box.repo));
    assert.notEqual(testGit(wt, "rev-parse", "--show-toplevel").trim(), box.top);
    const dirs = { releaseLocks: join(box.home, "release-locks"), lost: join(box.home, "lost") };
    assert.ok(takeReleaseLock(dirs, repoKey(box.repo), { top: box.top }).file);
    const fromWorktree = takeReleaseLock(dirs, repoKey(wt), { owner: { pid: process.pid + 1, born: 1 }, top: wt });
    assert.equal(fromWorktree.file, undefined);
    assert.equal(fromWorktree.held.pid, process.pid);
    // A separate clone is another repository with a claim of its own.
    const clone = join(tempDir("release-clone"), "shop");
    testGit(dirname(clone), "clone", "-q", box.repo, clone);
    assert.notEqual(repoKey(clone), repoKey(box.repo));
});

test("release: from a linked worktree, a second release is refused while the main one runs, and finds its previous release", async () => {
    const box = sandbox();
    const wt = addWorktree(box);
    writeFileSync(join(box.live, "hold"), "");
    const first = cli(box, ["release"]);
    await until(() => calls(box.live).some((c) => c.startsWith("deploy")), 30_000);
    const second = await cli(box, ["release", "--cwd", wt]);
    assert.equal(second.code, RELEASE_EXIT.refused, second.stderr);
    assert.match(second.stderr, /another release of this repository is running/);
    rmSync(join(box.live, "hold"));
    assert.equal((await first).code, 0);
    const third = await cli(box, ["release", "--cwd", wt]);
    assert.equal(third.code, 0, third.stderr);
    const started = releaseLog(box).filter((r) => r.event === "started");
    assert.equal(started.length, 2);
    assert.equal(started[1].previous, head(box), "the release from the main worktree is the previous one");
    assert.equal(started[1].top, testGit(wt, "rev-parse", "--show-toplevel").trim());
    assert.deepEqual(releasesOf(releaseLog(box), box.key).map((r) => r.outcome), ["released", "refused", "released"]);
});

test("release claim: held while the release job or the group of its step lives, after the release process is gone", async () => {
    const home = tempDir("release-orphan-claim");
    const dirs = { releaseLocks: join(home, "release-locks"), lost: join(home, "lost") };
    const dead = { pid: spawnSync(NODE, ["-e", ""]).pid, born: Date.now() - 1000 };
    const lockAs = (fields) => {
        const outer = { ...dead, at: Date.now() - 1000 };
        rmSync(dirs.releaseLocks, { recursive: true, force: true });
        assert.ok(takeReleaseLock(dirs, "/work/shop/.git", { owner: outer, gone: () => true }).file);
        assert.ok(updateReleaseLock(dirs, "/work/shop/.git", outer, fields));
    };
    lockAs({ job: OWNER });
    assert.equal(releaseHolderGone(releaseLockHolder(dirs, "/work/shop/.git")), false);
    assert.equal(takeReleaseLock(dirs, "/work/shop/.git").file, undefined, "the release job still lives");
    const step = track(spawn(NODE, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" }));
    lockAs({ job: dead, step: stepEntry(step, "deploy", [NODE]) });
    assert.equal(takeReleaseLock(dirs, "/work/shop/.git").file, undefined, "the deploy it left still runs");
    process.kill(-step.pid, "SIGKILL");
    await until(() => releaseHolderGone(releaseLockHolder(dirs, "/work/shop/.git")), 10_000);
    assert.ok(takeReleaseLock(dirs, "/work/shop/.git").file, "every holder is gone");
    // The update only touches a claim that is still the one of the given release process.
    assert.equal(updateReleaseLock(dirs, "/work/shop/.git", dead, { job: OWNER }), false);
});

test("release claim: let go of by a release process whose job or step still lives, removed once none does", () => {
    const home = tempDir("release-drop");
    const dirs = { releaseLocks: join(home, "release-locks"), lost: join(home, "lost") };
    const key = "/work/shop/.git";
    const take = (fields) => {
        rmSync(dirs.releaseLocks, { recursive: true, force: true });
        const { file } = takeReleaseLock(dirs, key);
        assert.ok(updateReleaseLock(dirs, key, OWNER, fields));
        return file;
    };
    const step = { pid: 4242, pgid: 4242, born: 1, name: "deploy", command: "node" };
    let file = take({ job: { pid: 4241, born: 1 }, step });
    dropReleaseLock(file, process.pid, { gone: () => true, groupGone: () => false });
    assert.equal(releaseLockHolder(dirs, key).left, true, "a step that runs keeps the file");
    assert.equal(releaseHolderGone(releaseLockHolder(dirs, key), { gone: () => false, groupGone: () => false }), false);
    const left = releaseLockHolder(dirs, key);
    // The release process itself still lives here (gone is false for it alone): it holds nothing once it has let go.
    assert.equal(releaseHolderGone(left, { gone: (e) => e !== left, groupGone: () => true }), true);
    assert.equal(releaseHolderGone({ ...left, left: undefined }, { gone: (e) => e !== left && !e.pid, groupGone: () => true }), false);
    file = take({ job: { pid: 4241, born: 1 } });
    dropReleaseLock(file, process.pid, { gone: () => false, groupGone: () => true });
    assert.equal(releaseLockHolder(dirs, key).left, true, "a release job that lives keeps the file");
    file = take({ job: { pid: 4241, born: 1 }, step });
    dropReleaseLock(file, process.pid, { gone: () => true, groupGone: () => true });
    assert.equal(releaseLockHolder(dirs, key), null, "nothing left running: the file is removed");
    file = take({ step });
    dropReleaseLock(file, process.pid + 1, { gone: () => true, groupGone: () => false });
    assert.equal(releaseLockHolder(dirs, key).left, undefined, "another process's claim is never touched");
});

// ---- round 3: the step's own identity in the claim, an orphaned deploy left to finish, wider redaction ----

test("release claim: a step is held by its leader's start marks; a group number given to another process frees the claim", async () => {
    const home = tempDir("release-step-marks");
    const dirs = { releaseLocks: join(home, "release-locks"), lost: join(home, "lost") };
    const dead = { pid: spawnSync(NODE, ["-e", ""]).pid, born: Date.now() - 1000 };
    const forever = () => track(spawn(NODE, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" }));
    const lockAs = (step) => {
        rmSync(dirs.releaseLocks, { recursive: true, force: true });
        assert.ok(takeReleaseLock(dirs, "/work/shop/.git", { owner: dead, gone: () => true }).file);
        assert.ok(updateReleaseLock(dirs, "/work/shop/.git", dead, { job: dead, step }));
    };
    const real = forever();
    await until(() => real.pid > 0, 5000);
    const entry = stepEntry(real, "deploy", [NODE, "deploy.cjs", "--token", "abc"]);
    assert.equal(entry.command, "node", "the name of the program, never its words");
    lockAs(entry);
    assert.equal(stepGone(entry), false);
    const held = takeReleaseLock(dirs, "/work/shop/.git");
    assert.equal(held.file, undefined, "the real step still runs");
    assert.match(holderWords(held.held, held.claim), new RegExp(`^its deploy step pid ${real.pid} \\(node\\); the claim is .+\\.json$`));
    // A process of its own group that started long before the step was kept: the number now names someone else.
    const stranger = forever();
    await until(() => stranger.pid > 0, 5000);
    const reused = { ...stepEntry(stranger, "deploy", [NODE]), born: Date.now() - 3_600_000 };
    if (Number.isInteger(reused.ticks)) reused.ticks += 1;
    lockAs(reused);
    assert.equal(stepGone(reused), true);
    assert.ok(takeReleaseLock(dirs, "/work/shop/.git").file, "a reused group number does not hold the claim");
    // Without a start time nothing tells a step from a stranger.
    assert.equal(stepGone({ pgid: real.pid, name: "deploy" }), true);
    // The leader gone but its group still has a member: still the step's own group.
    assert.equal(stepGone(entry, { isAlive: () => false, hasGroup: () => true }), false);
    assert.equal(stepGone(entry, { isAlive: () => false, hasGroup: () => false }), true);
});
