// End to end: start the real cli.mjs, kill the run, its wrapper and the job with KILL as a restart would, and
// read the journal that status leaves.
import { cleanEnv, tempDir, track, until } from "./testkit.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { iso, NODE, rowsOf } from "./lost.testkit.mjs";

const { parseGroupUsers } = await import("./slots.mjs");
const { probeGroupUsers } = await import("./probes.mjs");
const { paths } = await import("./settings.mjs");

const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url));
const WIDE_OPEN = { loadPerCore: 1000, minFreeMemPct: 0, minFreeDiskGB: 0, minBatteryPct: 0 };

// ---- the real command, cut off as a restart would ----

function realHome(slots) {
    const dir = tempDir("lost-real-home");
    writeFileSync(join(dir, "config.json"), JSON.stringify({ pollMs: 60, slots, health: WIDE_OPEN, limits: { killGraceMs: 250 } }));
    return { dir, env: cleanEnv(dir), files: paths({ DOTIME_HOME: dir }) };
}

// The process table as `status` reads it before it records a run as lost: this user's processes, a zombie left out.
// While a member of a run's group is there, status stops it and holds the slot, and the lost line comes from a later look.
const groupTable = () => parseGroupUsers(probeGroupUsers()).filter((row) => row.uid === process.getuid());
const groupMembers = (pgid, table = groupTable()) => table.filter((row) => row.pgid === pgid).map((row) => row.pid);

/** Starts a run of a job that sleeps for a minute and gives its slot file once the job has started: the slot names
 *  the wrapper's group as soon as the wrapper is spawned, so the wait goes on until the job is in that group too. */
async function startSleeper(box, name) {
    const words = [CLI, "run", "--label", `shop-api: ${name}`, "--", NODE, "-e", "setTimeout(() => {}, 60000)"];
    const child = track(spawn(NODE, words, { env: box.env, cwd: box.dir, stdio: "ignore" }));
    let slot = null;
    await until(() => {
        const names = existsSync(box.files.slots) ? readdirSync(box.files.slots).filter((n) => n.endsWith(".json")) : [];
        for (const n of names) {
            const entry = JSON.parse(readFileSync(join(box.files.slots, n), "utf8"));
            if (entry.pid === child.pid && entry.startedAt && entry.run) slot = entry;
        }
        return slot;
    }, 20_000);
    track(slot.pgid, { group: true });
    await until(() => groupMembers(slot.pgid).length >= 2, 20_000);
    return { child, slot };
}
/** KILL to the run, and to the wrapper and the job in their process group, as a restart would. Each of them is gone
 *  only once the system has ended it, which on a busy computer comes a while after the KILL: see cutOffDone. */
function cutOff({ child, slot }) {
    process.kill(child.pid, "SIGKILL");
    try { process.kill(-slot.pgid, "SIGKILL"); } catch { /* already gone */ }
}
/** Waits until a restart that cut the runs off would be over: each run's queue process is gone, and its group has no
 *  member left that status would still stop. */
const cutOffDone = (...runs) => until(() => {
    const table = groupTable();
    return runs.every((run) => spawnSync("kill", ["-0", String(run.child.pid)]).status !== 0
        && groupMembers(run.slot.pgid, table).length === 0);
}, 20_000);
const runStatus = (box) => new Promise((done) => {
    const child = track(spawn(NODE, [CLI, "status"], { env: box.env, stdio: "ignore" }));
    child.on("exit", done);
});

test("acceptance: a run killed with its wrapper and job gets one lost line from the next status, and a slot free again", async () => {
    const box = realHome(1);
    const run = await startSleeper(box, "unit tests");
    cutOff(run);
    await cutOffDone(run);
    await runStatus(box);
    const rows = rowsOf(box.files.journal);
    assert.deepEqual(rows.map((r) => [r.outcome, r.label, r.pid, r.reason?.class]), [["lost", "shop-api: unit tests", run.child.pid, "lost"]]);
    assert.equal(rows[0].startedAt, iso(run.slot.startedAt));
    assert.match(rows[0].cmd, /setTimeout/);
    const history = spawnSync(NODE, [CLI, "history", "--days", "1"], { env: box.env, encoding: "utf8" });
    assert.match(history.stdout, /all projects: jobs 1, failed 0, stopped 0, timed out 0, refused 0, gave up 0, lost 1,/);
    const reasons = spawnSync(NODE, [CLI, "reasons"], { env: box.env, encoding: "utf8" });
    assert.match(reasons.stdout, /^lost: 1 run cut off by a restart or a dead queue process$/m);
    const next = spawnSync(NODE, [CLI, "run", "--label", "shop-api: unit tests", "--", NODE, "-e", "0"], { env: box.env, encoding: "utf8" });
    assert.equal(next.status, 0, next.stderr);
});

test("acceptance: four runs cut off at once and three status calls at the same moment give exactly four lost lines", async () => {
    const box = realHome(4);
    const runs = [];
    for (const n of [1, 2, 3, 4]) runs.push(await startSleeper(box, `shard ${n}`));
    for (const run of runs) cutOff(run);
    await cutOffDone(...runs);
    await Promise.all([runStatus(box), runStatus(box), runStatus(box)]);
    const rows = rowsOf(box.files.journal);
    assert.deepEqual(rows.map((r) => r.pid).sort(), runs.map((r) => r.child.pid).sort());
    assert.equal(rows.every((r) => r.outcome === "lost"), true);
});

test("acceptance: status during a live run writes no line and moves no file", async () => {
    const box = realHome(2);
    const run = await startSleeper(box, "unit tests");
    const look = () => readdirSync(box.files.slots).map((n) => {
        const file = join(box.files.slots, n);
        return [n, statSync(file).ino, readFileSync(file, "utf8")];
    });
    const before = look();
    await runStatus(box);
    await runStatus(box);
    assert.deepEqual(look(), before);
    assert.deepEqual(rowsOf(box.files.journal), []);
    assert.deepEqual(existsSync(box.files.lost) ? readdirSync(box.files.lost) : [], []);
    cutOff(run);
});
