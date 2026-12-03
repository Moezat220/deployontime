// Cut-off runs: what a run killed with its wrapper left in its process group holds the slot until the group is
// empty, gets KILL after the grace, and is shown by status. These tests start real processes.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./testkit.mjs";
import { read } from "./slots.testkit.mjs";

const { snapshot } = await import("./slots.mjs");

// A run whose queue process and wrapper were both killed with KILL, as `pkill -9 node` does, with its command left in
// the group. Returns { files, job, pgid }; the command ignores TERM with ignoreTerm.
async function cutOffRun(name, { ignoreTerm = false } = {}) {
    const { spawn } = await import("node:child_process");
    const { paths } = await import("./settings.mjs");
    const { cleanEnv, pidIn, track, until } = await import("./testkit.mjs");
    const home = tempDir(name), pidFile = join(home, "job.pid");
    writeFileSync(join(home, "config.json"), JSON.stringify({ health: { loadPerCore: 1000, minFreeMemPct: 0, minFreeDiskGB: 0, minBatteryPct: 0 } }));
    const files = paths({ DOTIME_HOME: home });
    const cli = new URL("./cli.mjs", import.meta.url).pathname;
    const job = `echo $$ > ${JSON.stringify(pidFile)}; ${ignoreTerm ? "trap '' TERM; " : ""}exec sleep 40`;
    const run = track(spawn(process.execPath, [cli, "run", "--label", "shop-api: e2e", "--", "sh", "-c", job], { env: cleanEnv(home), stdio: "ignore" }));
    const slotFile = join(files.slots, "slot-0.json");
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "" && Number.isInteger(readJson(slotFile)?.pgid));
    const { pgid } = read(slotFile);
    track(pgid, { group: true });
    process.kill(run.pid, "SIGKILL");
    process.kill(pgid, "SIGKILL");
    const pid = pidIn(pidFile);
    await until(() => { try { process.kill(run.pid, 0); return false; } catch { return true; } });
    return { files, job: pid, pgid, slotFile };
}
const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
const lostLines = (files) => (existsSync(files.journal) ? readFileSync(files.journal, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [])
    .filter((r) => r.outcome === "lost");

test("snapshot: a run killed with its wrapper leaves nothing in its group; the slot is held until the group is empty", async () => {
    const { ended, until } = await import("./testkit.mjs");
    const { files, job, pgid, slotFile } = await cutOffRun("slots-cut");
    assert.equal(ended(job), false, "the command still runs after the queue process and the wrapper were killed");
    const first = snapshot({ dirs: files, graceMs: 5000 });
    assert.deepEqual(first.holders.map((h) => [h.pgid, h.stopping]), [[pgid, true]], "the slot stays held while its group has a member");
    assert.deepEqual(lostLines(files), []);
    const { statSync } = await import("node:fs");
    const notes = readdirSync(files.lost).filter((name) => name.endsWith(".group"));
    assert.deepEqual(notes.map((name) => statSync(join(files.lost, name)).mode & 0o777), [0o600], "the group note is private");
    assert.equal(statSync(files.lost).mode & 0o777, 0o700, "and so is its folder");
    await until(() => ended(job), 5000);
    const second = snapshot({ dirs: files, graceMs: 5000 });
    assert.deepEqual([second.holders, existsSync(slotFile)], [[], false]);
    assert.deepEqual(lostLines(files).map((r) => [r.label, r.leftInGroup]), [["shop-api: e2e", { stoppedBy: "SIGTERM" }]]);
    assert.deepEqual(readdirSync(files.lost), [], "no note is left behind");
});

test("snapshot: what a cut-off run left that ignores TERM gets KILL after the grace, and only then is the slot freed", async () => {
    const { ended, pause, until } = await import("./testkit.mjs");
    const { files, job } = await cutOffRun("slots-cut-term", { ignoreTerm: true });
    assert.equal(snapshot({ dirs: files, graceMs: 300 }).holders.length, 1);
    await pause(100);
    assert.equal(snapshot({ dirs: files, graceMs: 300 }).holders.length, 1, "TERM was ignored and the grace has not passed");
    assert.equal(ended(job), false);
    await pause(300);
    assert.equal(snapshot({ dirs: files, graceMs: 300 }).holders.length, 1, "KILL is sent, the slot is still held at that look");
    await until(() => ended(job), 5000);
    assert.equal(snapshot({ dirs: files, graceMs: 300 }).holders.length, 0);
    assert.deepEqual(lostLines(files).map((r) => r.leftInGroup), [{ stoppedBy: "SIGKILL" }]);
});

test("status and queue_status say a slot is stopping what a cut-off run left, with when TERM went and KILL is due", async () => {
    const { ended, until } = await import("./testkit.mjs");
    const { loadSettings } = await import("./settings.mjs");
    const { statusView } = await import("./cli.mjs");
    const { callTool } = await import("../mcp/tools.mjs");
    const { clockTime } = await import("./clock.mjs");
    const { files, job, pgid } = await cutOffRun("slots-cut-status", { ignoreTerm: true });
    const env = { DOTIME_HOME: files.home };
    const settings = loadSettings(env);
    const ctx = { settings, files, tz: "America/New_York", readHealth: () => ({}) };
    const view = statusView(ctx, () => ({}));
    const note = JSON.parse(readFileSync(join(files.lost, readdirSync(files.lost).find((n) => n.endsWith(".group"))), "utf8"));
    const due = note.termAt + settings.limits.killGraceMs;
    assert.equal(view.holders[0].stopping, true);
    assert.deepEqual(view.holders[0].stop, { termAt: note.termAt, killDue: due });
    assert.equal(view.lines[1], `stopping what "shop-api: e2e" left in group ${pgid}: TERM at ${clockTime(note.termAt, "America/New_York")}, `
        + `KILL due ${clockTime(due, "America/New_York")}`);
    assert.ok(!view.lines.some((l) => l.startsWith("running ")), "no running line names the dead pid");
    const status = callTool("queue_status", {}, ctx).structuredContent;
    const iso = (ms) => new Date(ms).toISOString();
    assert.deepEqual(status.running.map((r) => r.stopping), [{ group: pgid, termAt: iso(note.termAt), killDue: iso(due) }]);
    assert.equal(status.lines[1], view.lines[1]);
    process.kill(job, "SIGKILL");
    await until(() => ended(job), 5000);
});

test("snapshot: a group whose id now names a new live leader is never signalled, and the cut-off run is journalled at once", () => {
    const home = tempDir("slots-new-leader");
    const dirs = { slots: join(home, "slots"), waitingLine: join(home, "line"), lost: join(home, "lost"), journal: join(home, "journal.jsonl") };
    fs.mkdirSync(dirs.slots, { recursive: true });
    const now = 90_000_000, dead = 4101, leader = 4200;
    const entry = {
        pid: dead, born: now - 600_000, at: now - 600_000, startedAt: now - 590_000, pgid: leader, leader: { born: now - 590_000 }, label: "shop-api: e2e",
    };
    writeFileSync(join(dirs.slots, "slot-0.json"), JSON.stringify(entry));
    const sent = [];
    const look = (more = {}) => snapshot({
        dirs, now, isAlive: (pid) => pid === leader, ages: (pids) => new Map(pids.map((p) => [p, 3])), readTicks: () => null,
        readGroup: () => [{ pid: leader, pgid: leader, uid: 501 }, { pid: 4201, pgid: leader, uid: 501 }], uid: 501,
        kill: (pid, signal) => sent.push([pid, signal]), graceMs: 0, ...more,
    });
    const seen = look();
    assert.deepEqual([seen.holders, sent], [[], []], "the leader started 3 s ago, not when the run's wrapper did: a new group");
    assert.deepEqual(readFileSync(dirs.journal, "utf8").trim().split("\n").map((l) => JSON.parse(l)).map((r) => [r.outcome, r.leftInGroup]),
        [["lost", undefined]]);
    // The same entry with its leader provably the old one (the same start ticks) is stopped instead; another user's
    // process in the group is never signalled.
    const again = { ...entry, startedAt: now - 580_000, leader: { born: now - 590_000, ticks: 77, boot: "b1" } };
    writeFileSync(join(dirs.slots, "slot-0.json"), JSON.stringify(again));
    const members = () => [{ pid: leader, pgid: leader, uid: 501 }, { pid: 4202, pgid: leader, uid: 0 }];
    const old = look({ readTicks: () => 77, readBoot: () => "b1", readGroup: members });
    assert.deepEqual([old.holders.length, sent], [1, [[leader, "SIGTERM"]]]);
});
