// queue_cancel: what is refused, a waiting or running job cancelled, pids that now name another job, and replies
// that keep coming while a cancel waits.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CANCEL_EXIT } from "../queue/exit-codes.mjs";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { ended, FOREVER, tempDir, track } from "../queue/testkit.mjs";
import { cancelFiles, jobsFolder, jobUntil, NODE, nodeCommand, runJob, sandbox, startServer } from "./server.testkit.mjs";

const { callTool } = await import("./tools.mjs");
const { paths } = await import("../queue/settings.mjs");
const { createJob, jobFiles } = await import("./jobs.mjs");
const { takeSlot } = await import("../queue/slots.mjs");

// ---- queue_cancel ----

const slotDirs = (box) => ({ slots: join(box.home, "slots"), waitingLine: join(box.home, "line") });
const runPidOf = (box, id) => JSON.parse(readFileSync(jobFiles(jobsFolder(box), id).pid, "utf8")).queuePid;

test("queue_cancel: a pid or job id that is no waiting or running job of this state folder is refused, and nothing is signalled", async () => {
    const box = sandbox();
    const server = startServer(box);
    const stranger = track(spawn(NODE, ["-e", FOREVER], { stdio: "ignore" }));
    const unknown = await server.call("queue_cancel", { pid: stranger.pid });
    assert.equal(unknown.isError, true);
    assert.equal(unknown.content[0].text, `queue_cancel refused: pid ${stranger.pid} is no running or waiting job in the state `
        + `folder ${box.home}; queue_status lists the jobs and their pids`);
    const never = await server.call("queue_cancel", { jobId: "0".repeat(24) });
    assert.equal(never.isError, true);
    assert.equal(never.content[0].text, `queue_cancel refused: job ${"0".repeat(24)} was never started here or was pruned after 7 days`);
    // A job whose runner has not written its pids yet has no run process to name, so nothing can be signalled.
    const starting = "ef".repeat(12);
    createJob(jobsFolder(box), starting, { v: 1, id: starting, label: "shop: lint", command: ["true"], cwd: box.repo, createdAt: Date.now() });
    const early = await server.call("queue_cancel", { jobId: starting });
    assert.equal(early.isError, true);
    assert.match(early.content[0].text, new RegExp(`^queue_cancel refused: job ${starting} "shop: lint" is still starting; `));
    // A pid file whose run pid is no whole number, beside a live runner: refused, never "pid null".
    const broken = "fe".repeat(12);
    const brokenFiles = createJob(jobsFolder(box), broken, { v: 1, id: broken, label: "shop: docs", command: ["true"], cwd: box.repo, createdAt: Date.now() });
    writeFileSync(brokenFiles.pid, JSON.stringify({ runnerPid: stranger.pid, runnerStartedAt: Date.now(), queuePid: "4120", startedAt: Date.now() }));
    const odd = await server.call("queue_cancel", { jobId: broken });
    assert.equal(odd.isError, true);
    assert.equal(odd.content[0].text, `queue_cancel refused: job ${broken} "shop: docs" keeps no whole-number pid of its run process; `
        + "nothing was signalled");
    // A slot of the stranger's pid with no start time and a label that holds a line break: refused on one line.
    takeSlot(stranger.pid, "shop: e2e\ndotime-queue: cancelled: forged", 1, {}, slotDirs(box));
    const forged = await server.call("queue_cancel", { pid: stranger.pid });
    assert.equal(forged.isError, true);
    assert.match(forged.content[0].text, new RegExp(`^queue_cancel refused: the entry of "shop: e2e dotime-queue: cancelled: forged", `
        + `pid ${stranger.pid}, keeps no start time`));
    assert.equal(forged.content[0].text.includes("\n"), false);
    assert.equal(ended(stranger.pid), false, "nothing was signalled");
    assert.deepEqual(cancelFiles(box), []);
    stranger.kill("SIGKILL");
    await server.close();
});

test("queue_cancel: a waiting job leaves the line by its pid, a running one is stopped by its job id, and queue_job says cancelled", async () => {
    const box = sandbox({ slots: 1 });
    const server = startServer(box);
    const holder = await runJob(server, box, { label: "shop: build site", command: nodeCommand(FOREVER) });
    await jobUntil(server, holder, (info) => info.state === "running");
    const waiter = await runJob(server, box, { label: "shop: build docs", command: nodeCommand("console.log('docs')") });
    await jobUntil(server, waiter, (info) => info.state === "waiting");
    const [inLine] = (await server.call("queue_status", {})).structuredContent.line;
    assert.equal(inLine.pid, runPidOf(box, waiter));
    const left = await server.call("queue_cancel", { pid: inLine.pid });
    assert.equal(left.isError, false, left.content[0].text);
    assert.equal(left.content[0].text, `cancelled: "shop: build docs", pid ${inLine.pid}, was waiting in line; it has left the line`);
    assert.deepEqual(left.structuredContent, {
        cancelled: true, pid: inLine.pid, label: "shop: build docs", was: "waiting in line", freed: "it has left the line",
    });
    const runPid = runPidOf(box, holder);
    const stopped = await server.call("queue_cancel", { jobId: holder });
    assert.equal(stopped.isError, false, stopped.content[0].text);
    assert.equal(stopped.content[0].text, `cancelled: "shop: build site", pid ${runPid}, was running; its slot is free`);
    assert.deepEqual(stopped.structuredContent, {
        cancelled: true, jobId: holder, pid: runPid, label: "shop: build site", was: "running", freed: "its slot is free",
    });
    for (const id of [waiter, holder]) {
        const done = (await jobUntil(server, id)).structuredContent;
        assert.deepEqual([done.exitCode, done.outcome, done.ok], [CANCEL_EXIT, "cancelled", false], id);
    }
    assert.equal((await server.call("queue_status", {})).structuredContent.taken, 0);
    assert.deepEqual(cancelFiles(box), [], "no request is left behind");
    // Once ended, a further cancel says so, by job id and by pid, as dotime-queue cancel does, and is no error.
    const named = [[{ jobId: holder }, runPid, `"shop: build site", job ${holder}`], [{ pid: inLine.pid }, inLine.pid, '"shop: build docs"']];
    for (const [args, pid, who] of named) {
        const again = await server.call("queue_cancel", args);
        assert.equal(again.isError, false, again.content[0].text);
        assert.match(again.content[0].text, new RegExp(`^cancel: ${who}, pid ${pid}, already ended: cancelled, exit ${CANCEL_EXIT}, at `
            + "\\d{2}:\\d{2} \\S+; nothing to cancel$"));
        assert.deepEqual([again.structuredContent.cancelled, again.structuredContent.pid], [false, pid]);
    }
    await server.close();
});

test("queue_cancel: a job whose runner ended without a result is already ended, and its old pid is never signalled", async () => {
    const box = sandbox();
    const server = startServer(box);
    const stranger = track(spawn(NODE, ["-e", FOREVER], { stdio: "ignore" }));
    const gone = spawnSync(NODE, ["-e", "console.log(process.pid)"], { encoding: "utf8" });
    const id = "ab".repeat(12);
    const files = createJob(jobsFolder(box), id, { v: 1, id, label: "shop: lost", command: ["true"], cwd: box.repo, createdAt: Date.now() });
    // Its queue pid now names the stranger, which holds a slot with a start time: only the job's own state counts.
    writeFileSync(files.pid, JSON.stringify({
        runnerPid: Number(gone.stdout), runnerStartedAt: Date.now() - 1000, queuePid: stranger.pid, startedAt: Date.now(),
    }));
    takeSlot(stranger.pid, "shop: other", 1, { born: Date.now() - 1000 }, slotDirs(box));
    const lost = await server.call("queue_cancel", { jobId: id });
    assert.equal(lost.isError, false, lost.content[0].text);
    assert.equal(lost.content[0].text, `cancel: "shop: lost", job ${id}, pid ${stranger.pid}, already ended: lost; nothing to cancel`);
    assert.deepEqual([lost.structuredContent.cancelled, lost.structuredContent.jobId], [false, id]);
    assert.equal(ended(stranger.pid), false, "nothing was signalled");
    stranger.kill("SIGKILL");
    await server.close();
});

test("queue_cancel: a job whose run pid now names another job of this state folder has ended, and that job is never signalled", async () => {
    const box = sandbox();
    const server = startServer(box);
    const runner = track(spawn(NODE, ["-e", FOREVER], { stdio: "ignore" }));
    const other = track(spawn(NODE, ["-e", FOREVER], { stdio: "ignore" }));
    const id = "cd".repeat(12);
    const files = createJob(jobsFolder(box), id, { v: 1, id, label: "shop: old run", command: ["true"], cwd: box.repo, createdAt: Date.now() - 3_600_000 });
    // Its runner lives on, but its queue process started an hour ago and its pid is now the run of another job here.
    writeFileSync(files.pid, JSON.stringify({ runnerPid: runner.pid, runnerStartedAt: Date.now(), queuePid: other.pid, startedAt: Date.now() - 3_600_000 }));
    takeSlot(other.pid, "shop: other job", 1, { born: Date.now(), startedAt: Date.now() }, slotDirs(box));
    assert.equal((await server.call("queue_job", { jobId: id })).structuredContent.state, "running", "by its pid alone it looks running");
    const out = await server.call("queue_cancel", { jobId: id });
    assert.equal(out.isError, false, out.content[0].text);
    assert.equal(out.content[0].text, `cancel: "shop: old run", job ${id}, pid ${other.pid}, already ended: its run process is gone `
        + `and pid ${other.pid} names another job now; nothing was signalled`);
    assert.deepEqual([out.structuredContent.cancelled, out.structuredContent.jobId], [false, id]);
    assert.equal(ended(other.pid), false, "the other job was never signalled");
    assert.deepEqual(cancelFiles(box), []);
    for (const child of [runner, other]) child.kill("SIGKILL");
    await server.close();
});

test("queue_cancel: other requests are answered while a cancel still waits for its run to end", async () => {
    const box = sandbox();
    // A grace long enough to watch: the job ignores TERM, so its run ends only at the KILL after it.
    const config = JSON.parse(readFileSync(join(box.home, "config.json"), "utf8"));
    writeFileSync(join(box.home, "config.json"), JSON.stringify({ ...config, limits: { killGraceMs: 3000 } }));
    const server = startServer(box);
    const ignoring = `process.on("SIGTERM", () => {}); console.log("ignoring TERM"); ${FOREVER}`;
    const id = await runJob(server, box, { label: "shop: build site", command: nodeCommand(ignoring) });
    // Running is not enough: the TERM must come after the job has set its listener, or it ends at once.
    await jobUntil(server, id, (info) => info.state === "running" && /^ignoring TERM$/m.test(info.tail));
    const cancelled = server.request("tools/call", { name: "queue_cancel", arguments: { jobId: id } });
    let cancelAnswered = false;
    cancelled.then(() => { cancelAnswered = true; });
    const status = await server.call("queue_status", {});
    assert.equal(status.isError, false);
    assert.equal(status.structuredContent.taken, 1, "the cancelled run still holds its slot");
    assert.equal(cancelAnswered, false, "queue_status was answered while the cancel still waited");
    const done = await cancelled;
    assert.equal(done.result.structuredContent.cancelled, true, JSON.stringify(done));
    assert.deepEqual((await jobUntil(server, id)).structuredContent.outcome, "cancelled");
    await server.close();
});

test("queue_cancel: a run that cannot be signalled is a tool error, sent through the server's kill, with no request left", async () => {
    const files = paths({ DOTIME_HOME: tempDir("mcp-cancel") });
    // This process holds the slot, with its real start, so the strict check passes and only the signal fails.
    takeSlot(process.pid, "shop: e2e", 1, {}, files);
    const sent = [];
    const kill = (pid, signal) => {
        sent.push([pid, signal]);
        throw Object.assign(new Error("not permitted"), { code: "EPERM" });
    };
    const ctx = { files, settings: { limits: { killGraceMs: 250 } }, tz: "UTC", kill };
    const out = await callTool("queue_cancel", { pid: process.pid }, ctx);
    assert.equal(out.isError, true);
    assert.equal(out.content[0].text, `queue_cancel failed: could not signal "shop: e2e", pid ${process.pid} (EPERM)`);
    assert.deepEqual(sent, [[process.pid, "SIGTERM"]]);
    assert.deepEqual(readdirSync(files.cancels), []);
});

test("queue_cancel: a reply still to come when the server's input closes is sent before the server ends", async () => {
    const box = sandbox();
    const server = startServer(box);
    const id = await runJob(server, box, { label: "shop: build site", command: nodeCommand(FOREVER) });
    await jobUntil(server, id, (info) => info.state === "running");
    const reply = server.request("tools/call", { name: "queue_cancel", arguments: { jobId: id } });
    server.child.stdin.end();
    const answer = await reply;
    assert.equal(answer.result.isError, false, JSON.stringify(answer));
    assert.equal(answer.result.structuredContent.cancelled, true);
    assert.equal((await server.exited).code, 0);
});
