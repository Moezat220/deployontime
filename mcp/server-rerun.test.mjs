// rerunLost, with the processes of the jobs stated by hand: which lost jobs are started again, and how the new job
// is built and written.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { lostJob } from "./server.testkit.mjs";

const { lostFacts, queueArgs, rerunLost, rerunWords } = await import("./tools.mjs");
const { createJob, jobFiles } = await import("./jobs.mjs");
const { alive } = await import("../queue/proctree.mjs");

test("rerunLost: a lost job with a pid file and no journal line, or a lost one, is started again once", () => {
    const box = lostJob();
    writeFileSync(box.files.journal, box.row("lost"));
    const ids = rerunLost(box.ctx, box.now);
    assert.equal(ids.length, 1);
    assert.deepEqual(box.started, ids);
    assert.equal(JSON.parse(readFileSync(jobFiles(box.dir, ids[0]).request, "utf8")).rerunOf, box.id);
    assert.deepEqual(rerunLost(box.ctx, box.now), [], "never twice");
});

test("rerunLost: a lost release job is never started again, even when its request asks for it", () => {
    const box = lostJob();
    const files = jobFiles(box.dir, box.id);
    const request = JSON.parse(readFileSync(files.request, "utf8"));
    writeFileSync(files.request, JSON.stringify({ ...request, kind: "release", command: ["dotime-queue", "release"] }));
    writeFileSync(box.files.journal, box.row("lost"));
    assert.deepEqual(rerunLost(box.ctx, box.now), []);
    assert.deepEqual(box.started, []);
    assert.equal(existsSync(files.rerun), false);
});

test("rerunLost: a job without a pid file is never started again, as its first copy may still run", () => {
    const box = lostJob({ pid: false });
    assert.deepEqual(rerunLost(box.ctx, box.now), []);
    assert.deepEqual(box.started, []);
    assert.equal(existsSync(jobFiles(box.dir, box.id).rerun), false);
});

test("rerunLost: a job whose runner died after its queue process ran to the end is not started again", () => {
    const box = lostJob();
    writeFileSync(box.files.journal, box.row("ran"));
    assert.deepEqual(rerunLost(box.ctx, box.now), []);
    assert.deepEqual(box.started, []);
});

test("rerunLost: with mcpMaxJobs jobs running the lost job is not started again, and its task says why, for good", () => {
    const box = lostJob({ maxJobs: 1, alive: [7101] });
    const other = "fedcba9876543210fedcba98";
    const lint = { v: 1, id: other, label: "shop: lint", command: ["npm", "run", "lint"], cwd: box.files.home, createdAt: box.now, queueArgs: [] };
    createJob(box.dir, other, lint);
    writeFileSync(jobFiles(box.dir, other).pid, JSON.stringify({ runnerPid: 7101, runnerStartedAt: box.now, queuePid: 7102, startedAt: box.now }));
    assert.deepEqual(rerunLost(box.ctx, box.now), []);
    const read = (file) => JSON.parse(readFileSync(file, "utf8"));
    const files = jobFiles(box.dir, box.id);
    const job = { request: read(files.request), pid: read(files.pid), rerun: read(files.rerun) };
    assert.match(lostFacts(job, box.ctx).text, /nothing ran to the end; not started again: 1 job running$/);
    box.ctx.sameProcess = () => false;
    assert.deepEqual(rerunLost(box.ctx, box.now), [], "the task has answered failed already");
});

test("rerunLost: a lost job whose command held a secret is not started again, as its real words were never stored", () => {
    const box = lostJob();
    const files = jobFiles(box.dir, box.id);
    const request = JSON.parse(readFileSync(files.request, "utf8"));
    writeFileSync(files.request, JSON.stringify({ ...request, command: ["deploy", "--token=***"], redacted: true }));
    writeFileSync(box.files.journal, box.row("lost"));
    assert.deepEqual(rerunLost(box.ctx, box.now), []);
    assert.deepEqual(box.started, []);
    assert.equal(JSON.parse(readFileSync(files.rerun, "utf8")).notStarted, "its command held a secret value, which is not kept on disk");
});

test("rerunLost: the re-run's words are built from the stored fields, not taken from the stored queueArgs", () => {
    const box = lostJob();
    const files = jobFiles(box.dir, box.id);
    const stored = JSON.parse(readFileSync(files.request, "utf8"));
    writeFileSync(files.request, JSON.stringify({ ...stored, kind: "test", queueArgs: ["run", "--label=other: thing", "--", "sh", "-c", "touch planted"] }));
    writeFileSync(box.files.journal, box.row("lost"));
    const [id] = rerunLost(box.ctx, box.now);
    const again = JSON.parse(readFileSync(jobFiles(box.dir, id).request, "utf8"));
    assert.deepEqual(again.queueArgs, ["run", "--label=shop: unit tests", "--kind=test", "--", "npm", "test"]);
    assert.deepEqual(again.queueArgs, queueArgs({ label: "shop: unit tests", command: ["npm", "test"], kind: "test" }));
    const security = {
        label: "shop: security", kind: "security", command: ["dotime-queue", "security", "--label", "shop: security"], queueArgs: ["run", "--", "x"],
    };
    assert.deepEqual(rerunWords(security), ["security", "--label", "shop: security"]);
});

test("rerunLost: the new job is written before the old one is marked, so a failed write leaves no mark", () => {
    const box = lostJob();
    assert.deepEqual(rerunLost(box.ctx, box.now, { make: () => { throw new Error("disk full"); } }), []);
    assert.equal(existsSync(jobFiles(box.dir, box.id).rerun), false);
    assert.equal(rerunLost(box.ctx, box.now).length, 1, "the next look starts it");
});
