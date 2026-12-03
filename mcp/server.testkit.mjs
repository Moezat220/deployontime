// What the MCP server tests share: a state folder of their own, a sandbox whose config.json sets short polls and
// health limits so wide that no reading of this computer shuts the gate, a temp git repository, the real
// mcp/server.mjs started and spoken to over its standard streams, one JSON message per line, and jobs run through the
// real dotime-queue. Signals are sent only to processes started here.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cleanEnv, isolateProcess, makeRepo, pause, tempDir, track, until } from "../queue/testkit.mjs";

isolateProcess("mcp");
const { queueArgs } = await import("./tools.mjs");
const { paths } = await import("../queue/settings.mjs");
const { createJob, jobFiles } = await import("./jobs.mjs");
const { alive } = await import("../queue/proctree.mjs");

export const SERVER = fileURLToPath(new URL("./server.mjs", import.meta.url)), NODE = process.execPath;
export const WIDE_OPEN = { loadPerCore: 1000, minFreeMemPct: 0, minFreeDiskGB: 0, minBatteryPct: 0 };
export const MODERN_META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
export const TASKS_META = { ...MODERN_META, "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } } };
export const JOB_WAIT_MS = 30_000;

export function sandbox(config = {}) {
    const home = tempDir("mcp-home");
    writeFileSync(join(home, "config.json"), JSON.stringify({ pollMs: 60, ...config, health: WIDE_OPEN, limits: { killGraceMs: 250 } }));
    const repo = makeRepo(join(tempDir("mcp-repo"), "shop"));
    return { home, repo, env: cleanEnv(home) };
}

/** Starts the server. detached: it leads its own process group, as a server started in a terminal does. nodeArgs:
 *  Node options before the script, such as those of asCores(). */
export function startServer(box, { detached = false, cwd = box.repo, env = box.env, nodeArgs = [] } = {}) {
    const child = track(spawn(NODE, [...nodeArgs, SERVER], { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached }));
    const replies = [];
    let pending = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
        pending += chunk;
        for (let at = pending.indexOf("\n"); at >= 0; at = pending.indexOf("\n")) {
            replies.push(JSON.parse(pending.slice(0, at)));
            pending = pending.slice(at + 1);
        }
    });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
    let nextId = 0;
    const send = (message) => child.stdin.write(`${typeof message === "string" ? message : JSON.stringify(message)}\n`);
    const replyTo = async (id) => {
        await until(() => replies.some((r) => r.id === id), 20_000);
        return replies.find((r) => r.id === id);
    };
    const request = (method, params) => {
        const id = ++nextId;
        send({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
        return replyTo(id);
    };
    const call = async (name, args, meta) => {
        const reply = await request("tools/call", { name, arguments: args, ...(meta ? { _meta: meta } : {}) });
        assert.ok(reply.result, `tools/call ${name} gave ${JSON.stringify(reply)}`);
        return reply.result;
    };
    const close = () => { child.stdin.end(); return exited; };
    return { child, replies, send, request, call, close, exited, stderr: () => stderr };
}

export const jobsFolder = (box) => join(box.home, "mcp-jobs");
export const jobFilesOf = (box) => { try { return readdirSync(jobsFolder(box)); } catch { return []; } };

/** Starts a job, registers its runner's process group for cleanup, and gives its id. */
export async function runJob(server, box, args) {
    const started = await server.call("queue_run", { cwd: box.repo, ...args });
    assert.equal(started.isError, false, started.content[0].text);
    const id = started.structuredContent.jobId;
    const pidFile = jobFiles(jobsFolder(box), id).pid;
    await until(() => existsSync(pidFile));
    track(JSON.parse(readFileSync(pidFile, "utf8")).runnerPid, { group: true });
    return id;
}

/** Polls queue_job until wanted(its fields), which may be async, says yes: the last result. */
export async function jobUntil(server, id, wanted = (info) => info.state === "finished") {
    let last;
    for (const end = Date.now() + JOB_WAIT_MS; Date.now() < end;) {
        last = await server.call("queue_job", { jobId: id });
        if (await wanted(last.structuredContent)) return last;
        await pause(100);
    }
    throw new Error(`job ${id} did not reach the expected state: ${JSON.stringify(last?.structuredContent)}`);
}

export const nodeCommand = (script) => [NODE, "-e", script];
export const untilFile = (file) => `const fs = require("node:fs"); `
    + `const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(file)})) { clearInterval(t); console.log("done"); } }, 20);`;

// ---- tasks ----

/** Starts queue_run as a task and gives the CreateTaskResult, with the runner's group registered for cleanup. */
export async function startTask(server, box, args) {
    const created = await server.call("queue_run", { cwd: box.repo, ...args }, TASKS_META);
    assert.equal(created.resultType, "task", JSON.stringify(created));
    const pidFile = jobFiles(jobsFolder(box), created.taskId).pid;
    await until(() => existsSync(pidFile));
    track(JSON.parse(readFileSync(pidFile, "utf8")).runnerPid, { group: true });
    return created;
}

export async function taskUntil(server, taskId, wanted = (task) => task.status !== "working") {
    let last;
    for (const end = Date.now() + JOB_WAIT_MS; Date.now() < end;) {
        last = await server.request("tasks/get", { taskId, _meta: MODERN_META });
        assert.ok(last.result, JSON.stringify(last));
        if (wanted(last.result)) return last.result;
        await pause(100);
    }
    throw new Error(`task ${taskId} did not reach the expected state: ${JSON.stringify(last?.result)}`);
}

export const requestOf = (box, id) => JSON.parse(readFileSync(jobFiles(jobsFolder(box), id).request, "utf8"));

// A server whose git, asked for the top folder, does not answer in time: spawnSync gives what it gives at its timeout.
export const SLOW_GIT = ["--import", `data:text/javascript,${encodeURIComponent("import cp from \"node:child_process\"; "
    + "import { syncBuiltinESMExports } from \"node:module\"; const real = cp.spawnSync; "
    + "cp.spawnSync = (file, args, options) => (file === \"git\" && args.includes(\"--show-toplevel\") ? { status: null, "
    + "signal: \"SIGTERM\", stdout: \"\", stderr: \"\", error: Object.assign(new Error(\"spawnSync git ETIMEDOUT\"), "
    + "{ code: \"ETIMEDOUT\" }) } : real(file, args, options)); syncBuiltinESMExports();")}`];

export const trackRunner = async (box, id) => {
    const pidFile = jobFiles(jobsFolder(box), id).pid;
    await until(() => existsSync(pidFile));
    track(JSON.parse(readFileSync(pidFile, "utf8")).runnerPid, { group: true });
};
export const journalOf = (box) => readFileSync(join(box.home, "journal.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

// ---- rerunLost, with the processes of the jobs stated by hand ----

/** A state folder with a lost job that asked to be started again: a request a minute old, and unless pid is false,
 *  a pid file whose runner and queue process the stated sameProcess calls gone. */
export function lostJob({ pid = true, maxJobs = 4, alive = [] } = {}) {
    const files = paths({ DOTIME_HOME: tempDir("mcp-rerun") });
    const dir = join(files.home, "mcp-jobs");
    const now = Date.now();
    const id = "0123456789abcdef01234567";
    const request = { v: 1, id, label: "shop: unit tests", command: ["npm", "test"], cwd: files.home, createdAt: now - 60_000, queueArgs: [] };
    createJob(dir, id, { ...request, rerunIfLost: true });
    const pids = { runnerPid: 7001, runnerStartedAt: now - 59_000, queuePid: 7002, startedAt: now - 59_000 };
    if (pid) writeFileSync(jobFiles(dir, id).pid, JSON.stringify(pids));
    const started = [];
    const ctx = {
        files, settings: { mcpMaxJobs: maxJobs }, sameProcess: (p) => alive.includes(p),
        startRunner: (_dir, next) => { started.push(next); },
    };
    const row = (outcome) => `${JSON.stringify({ pid: 7002, label: "shop: unit tests", queuedAt: new Date(now - 58_000).toISOString(), outcome })}\n`;
    return { files, dir, id, ctx, started, now, row };
}

export const cancelFiles = (box) => { try { return readdirSync(join(box.home, "cancel")); } catch { return []; } };
