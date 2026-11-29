// The runner's job log: a link or a FIFO planted where the log goes is refused, and the job ends with an error in its
// exit file instead of writing through the link, changing the mode of its target, or waiting on the FIFO.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isolateProcess, tempDir } from "../queue/testkit.mjs";

isolateProcess("runner");
const { createJob, newJobId } = await import("./jobs.mjs");
const { runJobFromRequest } = await import("./runner.mjs");

const plantedJob = () => {
    const dir = join(tempDir("runner-jobs"), "jobs"), id = newJobId();
    const files = createJob(dir, id, { v: 1, id, label: "shop: status", cwd: dir, queueArgs: ["status"], createdAt: Date.now() });
    return { dir, id, files };
};
const exitOf = (files) => JSON.parse(readFileSync(files.exit, "utf8"));

test("runner: a link planted as the job log is not followed; its target keeps its text and mode", { timeout: 30_000 }, async () => {
    const { dir, id, files } = plantedJob();
    const target = join(tempDir("runner-target"), "notes.txt");
    writeFileSync(target, "kept\n", { mode: 0o644 });
    symlinkSync(target, files.log);
    assert.equal(await runJobFromRequest(dir, id), 0);
    assert.match(exitOf(files).error, /the job log could not be opened/);
    assert.equal(readFileSync(target, "utf8"), "kept\n");
    assert.equal(statSync(target).mode & 0o777, 0o644);
});

test("runner: a FIFO planted as the job log is refused at once instead of waiting for a reader", { timeout: 30_000 }, async () => {
    const { dir, id, files } = plantedJob();
    const made = spawnSync("mkfifo", [files.log]);
    assert.equal(made.status, 0, String(made.stderr));
    assert.equal(await runJobFromRequest(dir, id), 0);
    assert.match(exitOf(files).error, /the job log could not be opened/);
});
