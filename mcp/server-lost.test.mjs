// Jobs cut off by a restart: rerunIfLost starts one again once, a label that only looks secret, a request stored
// before redaction, and read-only tools that never start a lost job.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { tempDir, track, until } from "../queue/testkit.mjs";
import {
    jobFilesOf, jobsFolder, journalOf, lostJob, MODERN_META, nodeCommand, sandbox, startServer, startTask, taskUntil,
    trackRunner,
} from "./server.testkit.mjs";

const { createServer } = await import("./server.mjs");
const { callTool, queueArgs, rerunLost } = await import("./tools.mjs");
const { createJob, jobFiles, tailLines } = await import("./jobs.mjs");
const { alive } = await import("../queue/proctree.mjs");

// ---- jobs cut off by a restart ----

/** A command that counts its runs in a file and runs until it is stopped for the first `hang` runs, then ends with
 *  "done". */
const hangFirst = (file, hang) => `const fs = require("node:fs"); const f = ${JSON.stringify(file)}; `
    + `const n = (fs.existsSync(f) ? Number(fs.readFileSync(f, "utf8")) : 0) + 1; fs.writeFileSync(f, String(n)); `
    + `if (n <= ${hang}) setInterval(() => {}, 1000); else console.log("done");`;

/** KILL to a running job's runner, its queue process and the job's own process group, as a restart would. */
async function cutOffJob(box, id) {
    const pids = JSON.parse(readFileSync(jobFiles(jobsFolder(box), id).pid, "utf8"));
    const slots = join(box.home, "slots");
    let slot;
    await until(() => (slot = readdirSync(slots).filter((n) => n.endsWith(".json"))
        .map((n) => JSON.parse(readFileSync(join(slots, n), "utf8"))).find((e) => e.pid === pids.queuePid && e.startedAt)));
    track(slot.pgid, { group: true });
    for (const target of [pids.runnerPid, pids.queuePid, -slot.pgid]) { try { process.kill(target, "SIGKILL"); } catch { /* gone */ } }
    await until(() => ![pids.runnerPid, pids.queuePid].some((pid) => alive(pid)));
}

test("lost jobs: with rerunIfLost a job cut off by a restart is failed with the new job's id, and the new one runs to the end", async () => {
    const box = sandbox();
    const server = startServer(box);
    const counter = join(tempDir("mcp-count"), "runs");
    const created = await startTask(server, box, { label: "shop: unit tests", command: nodeCommand(hangFirst(counter, 1)), rerunIfLost: true });
    await taskUntil(server, created.taskId, (task) => task.statusMessage.startsWith("running"));
    await until(() => existsSync(counter) && readFileSync(counter, "utf8") === "1");
    await cutOffJob(box, created.taskId);
    const lost = await taskUntil(server, created.taskId);
    assert.equal(lost.status, "failed");
    const again = /; journalled as lost at (\S+); started again as job ([0-9a-f]{24})$/.exec(lost.error.message);
    assert.ok(again, lost.error.message);
    assert.match(lost.error.message, /^the run was cut off: the machine restarted or the queue process died; nothing ran to the end; /);
    const [, lostAt, next] = again;
    await trackRunner(box, next);
    const done = await taskUntil(server, next);
    assert.deepEqual([done.status, done.result.structuredContent.outcome, done.result.structuredContent.tail], ["completed", "ran", "done"]);
    assert.equal(done.result.structuredContent.rerunOf, created.taskId);
    const rows = journalOf(box);
    assert.deepEqual(rows.map((r) => [r.outcome, r.rerunOf ?? null]), [["lost", null], ["ran", created.taskId]]);
    assert.equal(rows[0].endedAt, lostAt);
    const old = await server.call("queue_job", { jobId: created.taskId });
    assert.deepEqual([old.structuredContent.state, old.structuredContent.lostAt, old.structuredContent.rerunAs], ["lost", lostAt, next]);
    assert.equal((await taskUntil(server, created.taskId)).error.message, lost.error.message, "asked again, the same job and no other");
    assert.equal(jobFilesOf(box).filter((n) => n.endsWith(".json")).length, 2);
    await server.close();
});

test("lost jobs: a re-run that is cut off as well is not started a third time, and without rerunIfLost nothing is", async () => {
    const box = sandbox();
    const server = startServer(box);
    const counter = join(tempDir("mcp-count"), "runs");
    const created = await startTask(server, box, { label: "shop: unit tests", command: nodeCommand(hangFirst(counter, 2)), rerunIfLost: true });
    await taskUntil(server, created.taskId, (task) => task.statusMessage.startsWith("running"));
    await until(() => existsSync(counter) && readFileSync(counter, "utf8") === "1");
    await cutOffJob(box, created.taskId);
    const next = /started again as job ([0-9a-f]{24})$/.exec((await taskUntil(server, created.taskId)).error.message)[1];
    await trackRunner(box, next);
    await taskUntil(server, next, (task) => task.statusMessage.startsWith("running"));
    await until(() => existsSync(counter) && readFileSync(counter, "utf8") === "2");
    await cutOffJob(box, next);
    const second = await taskUntil(server, next);
    assert.equal(second.status, "failed");
    assert.match(second.error.message, /nothing ran to the end; journalled as lost at \S+$/);
    const plain = await startTask(server, box, { label: "shop: lint", command: nodeCommand(hangFirst(join(tempDir("mcp-count"), "runs"), 1)) });
    await taskUntil(server, plain.taskId, (task) => task.statusMessage.startsWith("running"));
    await cutOffJob(box, plain.taskId);
    assert.doesNotMatch((await taskUntil(server, plain.taskId)).error.message, /started again/);
    await server.call("queue_status", {});
    assert.equal(jobFilesOf(box).filter((n) => n.endsWith(".json")).length, 3, "no third run, and no re-run of the plain job");
    assert.equal(readFileSync(counter, "utf8"), "2");
    assert.deepEqual(journalOf(box).map((r) => r.outcome), ["lost", "lost", "lost"]);
    await server.close();
});

test("queue_run: a label like \"oauth: unit tests\" with a plain command is not stored redacted, and is started again when lost", () => {
    // The lost job of lostJob() has no pid file here, so only the job started below can be found lost.
    const box = lostJob({ pid: false });
    const handed = [];
    box.ctx.startRunner = (_dir, id, _cwd, _home, words) => { handed.push({ id, words: words ?? null }); };
    const out = callTool("queue_run", { label: "oauth: unit tests", command: ["npm", "test"], cwd: box.files.home, rerunIfLost: true }, box.ctx);
    assert.equal(out.isError, false, out.content[0].text);
    const id = out.structuredContent.jobId;
    assert.deepEqual(handed, [{ id, words: null }], "the runner reads its words from the request");
    const files = jobFiles(box.dir, id);
    const request = JSON.parse(readFileSync(files.request, "utf8"));
    assert.equal(request.redacted, undefined);
    assert.deepEqual(request.command, ["npm", "test"]);
    assert.equal(request.queueArgs.includes("--label=oauth: unit tests"), true, "the queue's own words are stored as given");
    // Cut off: its runner and queue process are gone, and its journal line says lost.
    const now = Date.now();
    writeFileSync(files.pid, JSON.stringify({ runnerPid: 7101, runnerStartedAt: now - 59_000, queuePid: 7102, startedAt: now - 59_000 }));
    const lostLine = { pid: 7102, label: "oauth: unit tests", queuedAt: new Date(request.createdAt).toISOString(), outcome: "lost" };
    writeFileSync(box.files.journal, `${JSON.stringify(lostLine)}\n`);
    const again = rerunLost(box.ctx, now + 60_000);
    assert.equal(again.length, 1, "started again");
    assert.deepEqual(handed[1], { id: again[0], words: null });
    assert.equal(JSON.parse(readFileSync(jobFiles(box.dir, again[0]).request, "utf8")).rerunOf, id);
});

test("queue_job: a request stored before commands were redacted is shown with its secret values hidden", () => {
    const box = lostJob();
    const key = `fake${randomBytes(9).toString("hex")}`;
    const id = "89abcdef0123456789abcdef";
    // A request file as an older server wrote it: the raw words, and no redacted field.
    const old = { v: 1, id, label: "shop: deploy", command: ["deploy", `--token=${key}`], cwd: box.files.home, createdAt: Date.now() };
    createJob(box.dir, id, { ...old, queueArgs: [] });
    const out = callTool("queue_job", { jobId: id }, box.ctx);
    assert.equal(out.isError, false, out.content[0].text);
    assert.deepEqual(out.structuredContent.command, ["deploy", "--token=***"]);
    assert.equal(JSON.stringify(out).includes(key), false);
});

test("lost jobs: a read-only tool never starts a lost job again; the next queue_run starts it once", () => {
    const box = lostJob();
    writeFileSync(box.files.journal, box.row("lost"));
    const server = createServer({ context: () => box.ctx });
    let next = 0;
    const call = (name, args) => server.handleLine(JSON.stringify({
        jsonrpc: "2.0", id: ++next, method: "tools/call", params: { name, arguments: args, _meta: MODERN_META },
    }));
    const looked = call("queue_job", { jobId: box.id, tailLines: 0 });
    assert.equal(looked.result.isError, false, JSON.stringify(looked));
    assert.equal(looked.result.structuredContent.state, "lost");
    assert.deepEqual(box.started, [], "queue_job started nothing");
    assert.equal(existsSync(jobFiles(box.dir, box.id).rerun), false);
    const ran = call("queue_run", { label: "shop: lint", command: ["npm", "run", "lint"], cwd: box.files.home });
    assert.equal(ran.result.isError, false, JSON.stringify(ran));
    const rerunOf = (id) => JSON.parse(readFileSync(jobFiles(box.dir, id).request, "utf8")).rerunOf ?? null;
    assert.deepEqual(box.started.map(rerunOf).sort(), [box.id, null].sort(), "the lost job once, and the new one");
    call("queue_run", { label: "shop: lint", command: ["npm", "run", "lint"], cwd: box.files.home });
    assert.equal(box.started.filter((id) => rerunOf(id) === box.id).length, 1, "never twice");
});
