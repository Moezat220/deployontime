#!/usr/bin/env node
// The runner of one job the MCP server started: `node runner.mjs <jobs folder> <job id>`. The server starts it
// detached, so it leads a process group and a session of its own and keeps going after the server exits or is
// stopped with Ctrl-C. It starts `dotime-queue` with the words the server stored in the job's request (`run`, or
// `security`, `review` or `release` for the tools that start those commands), in the folder of the request, sends that
// command's output to the job log, writes the pids to the pid file, and once the command has ended writes its exit
// code to the exit file. The queue's own rules apply unchanged: the queue process waits for a slot, runs the job in
// a process group of its own and journals it. INT, TERM and HUP sent to the runner are passed on to it.
import { spawn } from "node:child_process";
import { closeSync, constants, fchmodSync, fstatSync, openSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { writeJsonAtomic } from "../queue/files.mjs";
import { bootId, startTicks } from "../queue/linux.mjs";
import { RERUN_MARKER } from "../queue/lost.mjs";
import { isMainModule, paths } from "../queue/settings.mjs";
import { PRIVATE_FILE, privateState } from "../queue/statedir.mjs";
import { jobFiles, readJob } from "./jobs.mjs";

const CLI = fileURLToPath(new URL("../queue/cli.mjs", import.meta.url));
const FORWARDED = ["SIGINT", "SIGTERM", "SIGHUP"];
const { O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK, O_WRONLY } = constants;
const LOG_FLAGS = O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK;
// When this process started (wall clock, ms), to tell it from a later process that is given the same pid; on Linux also
// in clock ticks since boot, which a change of the wall clock cannot move, with the boot they count from.
const BORN = Math.round(Date.now() - process.uptime() * 1000);
const ticksField = (name, ticks) => (Number.isInteger(ticks) ? { [name]: ticks } : {});

/** The fields of the pid file: the pids and starts of the runner and of its queue process, and on Linux their starts in
 *  clock ticks (runnerTicks, queueTicks) and the boot they count from (boot). readTicks and readBoot as in startMarks. */
export function pidFields(runnerPid, queuePid, startedAt, { readTicks = startTicks, readBoot = bootId, born = BORN } = {}) {
    const runnerTicks = readTicks(runnerPid), queueTicks = readTicks(queuePid), boot = readBoot();
    const anyTicks = Number.isInteger(runnerTicks) || Number.isInteger(queueTicks);
    return {
        runnerPid, runnerStartedAt: born, ...ticksField("runnerTicks", runnerTicks), queuePid, startedAt, ...ticksField("queueTicks", queueTicks),
        ...(anyTicks && typeof boot === "string" && boot ? { boot } : {}),
    };
}

/** Runs the job and resolves with the runner's exit code: 0 once the exit file is written, 2 when the job cannot be
 *  read. words: the words of `dotime-queue run` as the server passed them on the runner's command line, or null to
 *  take them from the request. A request whose command held a secret value keeps only its redacted words
 *  (request.redacted), so its runner needs words. Nothing in here ends the process. */
export function runJobFromRequest(dir, id, words = null) {
    let files;
    try { files = jobFiles(dir, id); } catch { return Promise.resolve(2); }
    const { request } = readJob(dir, id);
    if (!request || !Array.isArray(request.queueArgs) || typeof request.cwd !== "string") return Promise.resolve(2);
    const queueWords = Array.isArray(words) && words.length ? words : request.redacted ? null : request.queueArgs;
    const finish = (fields) => writeJsonAtomic(files.exit, { ...fields, endedAt: Date.now() });
    if (!queueWords) {
        finish({ exit: null, signal: null, error: "the command words were not passed to the runner, and the request keeps them redacted" });
        return Promise.resolve(0);
    }
    let log;
    try {
        // The log holds all the job printed, which no redaction can cover: it is for this user alone. A link or a
        // FIFO planted in its place is refused, so the mode is set on the log itself and the open never blocks.
        log = openSync(files.log, LOG_FLAGS, PRIVATE_FILE);
        if (!fstatSync(log).isFile()) {
            closeSync(log);
            log = undefined;
            throw Object.assign(new Error("not a regular file"), { code: "not a regular file" });
        }
        fchmodSync(log, PRIVATE_FILE);
    } catch (e) {
        if (log !== undefined) closeSync(log);
        finish({ exit: null, signal: null, error: `the job log could not be opened (${e.code ?? e.message})` });
        return Promise.resolve(0);
    }
    const startedAt = Date.now();
    let child;
    try {
        // The re-run of a lost job tells the queue so, and its journal line names the job it stands in for.
        const env = { ...process.env };
        delete env[RERUN_MARKER];
        if (typeof request.rerunOf === "string") env[RERUN_MARKER] = request.rerunOf;
        child = spawn(process.execPath, [CLI, ...queueWords], { cwd: request.cwd, stdio: ["ignore", log, log], env });
    } catch (e) {
        finish({ exit: null, signal: null, error: `the queue could not be started (${e.message})` });
        return Promise.resolve(0);
    } finally {
        closeSync(log);
    }
    const forward = FORWARDED.map((signal) => [signal, () => { try { child.kill(signal); } catch { /* gone */ } }]);
    for (const [signal, handler] of forward) process.on(signal, handler);
    try {
        if (child.pid) {
            writeJsonAtomic(files.pid, pidFields(process.pid, child.pid, startedAt));
        }
    } catch { /* the job still runs; queue_job reports it as lost once START_GRACE_MS has passed */ }
    return new Promise((resolve) => {
        let ended = false;
        const end = (fields) => {
            if (ended) return;
            ended = true;
            for (const [signal, handler] of forward) process.off(signal, handler);
            finish(fields);
            resolve(0);
        };
        child.on("error", (e) => end({ exit: null, signal: null, error: `the queue could not be started (${e.message})` }));
        child.on("exit", (code, signal) => end({ exit: code, signal }));
    });
}

if (isMainModule(import.meta.url)) {
    if (privateState(paths().home).foreign) process.exit(1);
    process.exit(await runJobFromRequest(process.argv[2], process.argv[3], process.argv[4] === "--" ? process.argv.slice(5) : null));
}
