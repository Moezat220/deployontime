// The job files: isolate runs, pruning, tail lines, and the runner pid file with its ticks and boot, which cancel and
// rerunLost go by.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { tempDir } from "../queue/testkit.mjs";
import { jobUntil, lostJob, nodeCommand, runJob, sandbox, startServer } from "./server.testkit.mjs";

const { queueArgs, rerunLost } = await import("./tools.mjs");
const { createJob, jobFiles, pruneJobs, tailLines } = await import("./jobs.mjs");

test("queue_run: isolate true runs the job in a worktree of its own, and the checkout keeps its files", async () => {
    const box = sandbox();
    const server = startServer(box);
    const script = "require('node:fs').writeFileSync('notes.txt', 'edited\\n')";
    const id = await runJob(server, box, { label: "shop: edit notes", command: nodeCommand(script), isolate: true });
    const done = await jobUntil(server, id);
    assert.equal(done.structuredContent.exitCode, 0);
    assert.match(done.content[0].text, /dotime-queue: isolated in .*shop-[0-9a-f]{8} on branch dotime\/shop-edit-notes-[0-9a-f]{8}; integrate with/);
    const row = readFileSync(join(box.home, "journal.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)).at(-1);
    assert.equal(readFileSync(join(row.isolate.worktree, "notes.txt"), "utf8"), "edited\n");
    assert.equal(readFileSync(join(box.repo, "notes.txt"), "utf8"), "first\n");
    await server.close();
});

test("pruneJobs: old finished jobs go, an active one stays, and the newest are kept up to the limit", () => {
    const dir = join(tempDir("mcp-prune"), "mcp-jobs");
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const make = (id, createdAt, { exit = true, pid = null } = {}) => {
        const files = createJob(dir, id, { id, createdAt });
        writeFileSync(files.log, "output\n");
        if (exit) writeFileSync(files.exit, JSON.stringify({ exit: 0, endedAt: createdAt }));
        if (pid) writeFileSync(files.pid, JSON.stringify(pid));
        return files;
    };
    make("a".repeat(24), now - 8 * day);
    make("b".repeat(24), now - 8 * day, { exit: false, pid: { runnerPid: process.pid, runnerStartedAt: now } });
    make("c".repeat(24), now - 2 * day);
    make("d".repeat(24), now - day);
    make("e".repeat(24), now - 1000);
    writeFileSync(join(dir, "unrelated.txt"), "kept");
    const removed = pruneJobs(dir, { now, keepJobs: 2, check: (pid) => pid === process.pid });
    assert.deepEqual(removed.sort(), ["a".repeat(24), "c".repeat(24)]);
    assert.deepEqual(readdirSync(dir).sort(), [
        ..."bde".split("").flatMap((c) => [`${c.repeat(24)}.json`, `${c.repeat(24)}.log`, ...(c === "b" ? [`${c.repeat(24)}.pid`] : [`${c.repeat(24)}.exit`])]),
        "unrelated.txt",
    ].sort());
    assert.throws(() => jobFiles(dir, "../x"), /not a job id/);
});

test("tailLines: the last lines only, cut when very long, and never through a symlink or from a FIFO", () => {
    const dir = tempDir("mcp-tail");
    const log = join(dir, "job.log");
    writeFileSync(log, `${Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n")}\n${"z".repeat(3000)}\n`);
    const tail = tailLines(log, 3);
    assert.deepEqual(tail.slice(0, 2), ["line 98", "line 99"]);
    assert.equal(tail[2], `${"z".repeat(2000)} [cut]`);
    assert.deepEqual(tailLines(log, 0), []);
    assert.deepEqual(tailLines(join(dir, "missing.log"), 5), []);
    const secret = join(dir, "secret.txt");
    writeFileSync(secret, "do not show\n");
    symlinkSync(secret, join(dir, "link.log"));
    assert.deepEqual(tailLines(join(dir, "link.log"), 5), []);
    mkdirSync(join(dir, "folder.log"));
    assert.deepEqual(tailLines(join(dir, "folder.log"), 5), []);
    assert.equal(spawnSync("mkfifo", [join(dir, "pipe.log")]).status, 0);
    assert.deepEqual(tailLines(join(dir, "pipe.log"), 5), [], "a FIFO is refused without waiting for a writer");
});

test("sameProcess: strict answers false when the start time or the age cannot be read, so cancel never stops a stranger", async () => {
    const { sameProcess } = await import("./jobs.mjs");
    const isAlive = () => true, noAge = () => new Map();
    assert.equal(sameProcess(4242, Date.now(), { isAlive, ages: noAge }), true);
    assert.equal(sameProcess(4242, Date.now(), { isAlive, ages: noAge, strict: true }), false);
    assert.equal(sameProcess(4242, undefined, { isAlive, ages: noAge, strict: true }), false);
    assert.equal(sameProcess(4242, Date.now() - 2000, { isAlive, ages: () => new Map([[4242, 2]]), strict: true }), true);
});

const BOOT = "6f5e4d3c-2b1a-4098-8f7e-6d5c4b3a2918";
test("runnerActive: after a clock step a live runner with equal ticks is active; other ticks are a dead runner", async () => {
    const { runnerActive, sameProcess: same } = await import("./jobs.mjs");
    const now = Date.now();
    const job = { request: { createdAt: now - 60_000 }, pid: { runnerPid: 4321, runnerStartedAt: now - 60_000, runnerTicks: 61_000, boot: BOOT } };
    for (const step of [3_600_000, -3_600_000]) {
        const shifted = (ticks, boot = BOOT) => (pid, at, opts) => same(pid, at, {
            ...opts, isAlive: () => true, ages: () => new Map([[4321, 60]]), now: now + step, readTicks: () => ticks, readBoot: () => boot,
        });
        assert.equal(runnerActive(job, now, shifted(61_000)), true, `step ${step}`);
        assert.equal(runnerActive(job, now, shifted(61_999)), false, `step ${step}`);
        assert.equal(runnerActive({ ...job, pid: { ...job.pid, runnerTicks: undefined } }, now, shifted(61_000)), false, "no ticks: the age decides");
        assert.equal(runnerActive(job, now, shifted(61_000, "1e2d3c4b-5a69-4788-9a6b-5c4d3e2f1a0b")), false, "another boot: the age decides");
    }
});

test("runner pid file: it keeps runnerTicks, queueTicks and the boot, and cancel and rerunLost go by them", async () => {
    const { pidFields } = await import("./runner.mjs");
    const { cancelTask } = await import("./tasks.mjs");
    const { sameProcess } = await import("../queue/proctree.mjs");
    const ticksOf = new Map([[7001, 61_000], [7002, 61_050]]);
    const readers = { readTicks: (pid) => ticksOf.get(pid) ?? null, readBoot: () => BOOT };
    assert.deepEqual(pidFields(7001, 7002, 9_000, { ...readers, born: 8_000 }), {
        runnerPid: 7001, runnerStartedAt: 8_000, runnerTicks: 61_000, queuePid: 7002, startedAt: 9_000, queueTicks: 61_050, boot: BOOT,
    });
    assert.deepEqual(pidFields(7001, 7002, 9_000, { readTicks: () => null, readBoot: () => null, born: 8_000 }),
        { runnerPid: 7001, runnerStartedAt: 8_000, queuePid: 7002, startedAt: 9_000 }, "macOS: no ticks, no boot");
    // Both processes are alive, but the clock was set an hour ahead, so their ages alone say gone.
    const box = lostJob();
    const pidFile = jobFiles(box.dir, box.id).pid;
    writeFileSync(pidFile, JSON.stringify(pidFields(7001, 7002, box.now - 59_000, { ...readers, born: box.now - 59_000 })));
    const live = (ticks) => (pid, at, opts) => sameProcess(pid, at, {
        ...opts, isAlive: () => true, ages: (pids) => new Map(pids.map((p) => [p, 59])), now: box.now + 3_600_000,
        readTicks: (p) => ticks.get(p) ?? null, readBoot: () => BOOT, hasGroup: () => false,
    });
    const sent = [];
    const cancelCtx = (ticks) => ({ ...box.ctx, sameProcess: live(ticks), kill: (pid, signal) => sent.push([pid, signal]) });
    assert.deepEqual(cancelTask({ taskId: box.id }, cancelCtx(ticksOf)), { result: {} });
    assert.deepEqual(sent, [[7001, "SIGTERM"]], "equal ticks: the runner counts as alive and is stopped");
    box.ctx.sameProcess = live(ticksOf);
    assert.deepEqual(rerunLost(box.ctx, box.now), [], "equal ticks: not lost, so not started again");
    box.ctx.sameProcess = live(new Map([[7001, 62_000], [7002, 61_050]]));
    assert.deepEqual(rerunLost(box.ctx, box.now), [], "the runner gone, its queue process alive by its ticks: not started again");
    const others = new Map([[7001, 62_000], [7002, 62_050]]);
    sent.length = 0;
    cancelTask({ taskId: box.id }, cancelCtx(others));
    assert.deepEqual(sent, [], "other ticks: the runner is gone and nothing is signalled");
    box.ctx.sameProcess = live(others);
    assert.equal(rerunLost(box.ctx, box.now).length, 1, "other ticks: lost, so started again");
});

test("runnerActive: a dead runner whose pid now leads some other process group is not brought back to life", async () => {
    const { runnerActive } = await import("./jobs.mjs");
    const groupOnly = (pid, born, opts) => Boolean(opts?.group);
    assert.equal(runnerActive({ request: { createdAt: 0 }, pid: { runnerPid: 4321, runnerStartedAt: 1 } }, Date.now(), groupOnly), false);
    assert.equal(runnerActive({ request: { createdAt: 0 }, pid: { runnerPid: 4321, runnerStartedAt: 1 } }, Date.now(), () => true), true);
});

test("runner: a request stored redacted is never run from its stored words, only from the words it was handed", async () => {
    const { runJobFromRequest } = await import("./runner.mjs");
    const home = tempDir("mcp-runner"), dir = join(home, "mcp-jobs"), id = "00112233445566778899aabb";
    const words = ["deploy", "--token=***"];
    createJob(dir, id, { v: 1, id, label: "shop: deploy", command: words, cwd: home, queueArgs: ["run", "--", ...words], redacted: true });
    assert.equal(await runJobFromRequest(dir, id), 0);
    const exit = JSON.parse(readFileSync(jobFiles(dir, id).exit, "utf8"));
    assert.deepEqual([exit.exit, exit.error], [null, "the command words were not passed to the runner, and the request keeps them redacted"]);
    assert.equal(existsSync(jobFiles(dir, id).log), false, "nothing was started");
});
