// What cancel refuses: bad words, a pid that is no job of this state folder or whose start changed, and a job
// that already ended. Nothing is signalled.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CANCEL_EXIT } from "./exit-codes.mjs";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { ended, FOREVER, pidIn, savePid, track, until } from "./testkit.mjs";
import { cli, dirs, files, journal, NODE, sandbox, start, statusOf } from "./cancel.testkit.mjs";

const { takeSlot } = await import("./slots.mjs");

test("cancel: a missing pid, extra words, a word that is not a pid or an option is a usage error, exit 2", async () => {
    const box = sandbox();
    for (const [args, said] of [
        [["cancel"], "cancel: needs the pid of a running or waiting job, as dotime-queue status shows it"],
        [["cancel", "4120", "4121"], "cancel: takes one pid, not 2 words"],
        [["cancel", "abc"], 'cancel: "abc" is not a pid; give the pid of a running or waiting job, as dotime-queue status shows it'],
        [["cancel", "1"], 'cancel: "1" is not a pid; give the pid of a running or waiting job, as dotime-queue status shows it'],
        [["cancel", "--force", "4120"], "cancel: takes no options, not --force"],
    ]) {
        const result = await cli(box, args);
        assert.deepEqual([result.code, result.stdout, result.stderr], [2, "", `dotime-queue: ${said}\n`], args.join(" "));
    }
    assert.deepEqual(journal(box), []);
});

test("cancel: a pid that is no job of this state folder is refused with exit 2 and nothing is signalled", async () => {
    const box = sandbox(), other = sandbox(), pidFile = join(other.work, "job.pid");
    const stranger = track(spawn(NODE, ["-e", FOREVER], { stdio: "ignore" }));
    const elsewhere = start(other, ["run", "--label", "shop-api: e2e", "--", NODE, "-e", savePid(pidFile)]);
    await until(() => existsSync(pidFile));
    for (const pid of [stranger.pid, elsewhere.child.pid]) {
        const result = await cli(box, ["cancel", String(pid)]);
        assert.equal(result.code, 2);
        assert.equal(result.stderr, `dotime-queue: refused: cancel: pid ${pid} is no running or waiting job in the state folder `
            + `${box.home}; dotime-queue status lists the jobs and their pids\n`);
    }
    assert.equal(ended(stranger.pid), false, "a process the queue does not know is never signalled");
    assert.equal(ended(pidIn(pidFile)), false, "a job of another state folder is never signalled");
    assert.equal((await cli(other, ["cancel", String(elsewhere.child.pid)])).code, 0);
    assert.equal((await elsewhere.done).code, CANCEL_EXIT);
    stranger.kill("SIGKILL");
});

test("cancel: a slot whose pid now names another start is never signalled, even while the job's group lives on", async () => {
    const box = sandbox();
    // Its own group keeps the slot looking held to the readers of the slots, as a job group left by a killed run does.
    const stranger = track(spawn(NODE, ["-e", FOREVER], { stdio: "ignore", detached: true }), { group: true });
    const hourAgo = Date.now() - 3_600_000;
    takeSlot(stranger.pid, "shop-api: e2e", 1, { born: hourAgo, pgid: stranger.pid, startedAt: hourAgo }, dirs(box));
    assert.match(await statusOf(box), new RegExp(`running "shop-api: e2e": pid ${stranger.pid}, `));
    const result = await cli(box, ["cancel", String(stranger.pid)]);
    assert.deepEqual([result.code, result.stderr], [0, ""]);
    assert.equal(result.stdout, `cancel: "shop-api: e2e", pid ${stranger.pid}, already ended: its run process is gone and pid `
        + `${stranger.pid} belongs to another process now; nothing was signalled, and its entry in the queue is freed once what `
        + "it left in its process group has ended\n");
    assert.equal(ended(stranger.pid), false, "nothing was signalled");
    assert.deepEqual(files(box, "cancel"), []);
    stranger.kill("SIGKILL");
});

test("cancel: an entry that keeps no start time is refused with exit 2 and nothing is signalled", async () => {
    const box = sandbox();
    const stranger = track(spawn(NODE, ["-e", FOREVER], { stdio: "ignore" }));
    takeSlot(stranger.pid, "shop-api: e2e", 1, {}, dirs(box));
    const result = await cli(box, ["cancel", String(stranger.pid)]);
    assert.equal(result.code, 2);
    const said = `dotime-queue: refused: cancel: the entry of "shop-api: e2e", pid ${stranger.pid}, keeps no start time`;
    assert.equal(result.stderr.startsWith(said), true, result.stderr);
    assert.equal(ended(stranger.pid), false, "nothing was signalled");
    stranger.kill("SIGKILL");
});

test("cancel: a job that already ended is said so, with how it ended, and exits 0", async () => {
    const box = sandbox();
    assert.equal((await cli(box, ["run", "--label", "docs-site: build", "--", NODE, "-e", "process.exit(4)"])).code, 4);
    const [line] = journal(box);
    const result = await cli(box, ["cancel", String(line.pid)]);
    assert.equal(result.code, 0, result.stderr);
    const said = `^cancel: "docs-site: build", pid ${line.pid}, already ended: ran, exit 4, at \\d{2}:\\d{2} UTC; nothing to cancel\\n$`;
    assert.match(result.stdout, new RegExp(said));
    assert.equal(journal(box).length, 1);
});
