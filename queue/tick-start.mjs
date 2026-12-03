// How the scheduled-job tick starts a job: a `dotime-queue run` of its own in the job's folder, with its log file.
// Its own module because starting a process and opening its log are side effects apart from deciding what is due.
import { closeSync, constants, fchmodSync, fstatSync, ftruncateSync, mkdirSync, openSync, statSync } from "node:fs";
import { join } from "node:path";
import { JOB_MARKER, NO_SKIP_MARKER, PARENT_MARKER } from "./nested.mjs";
import { OWNER_ONLY } from "./timetable.mjs";

/** The environment variable that tells `run` which scheduled job started it. */
export const SCHEDULED_MARKER = "DOTIME_SCHEDULED";

/** Starts the job as `dotime-queue run` in its folder, in a process group of its own that the tick does not wait for,
 *  with SCHEDULED_MARKER set and the markers of any job the tick itself runs in removed. Its output replaces the
 *  last one in schedule-runs/<id>.log; a link or anything else that is no regular file there is refused. Returns
 *  { pid } or { error }. deps: { spawn, env, node, cli }. */
export function startRun(job, files, deps) {
    try {
        if (!statSync(job.cwd).isDirectory()) return { error: `${job.cwd} is not a folder` };
    } catch {
        return { error: `the folder ${job.cwd} is missing` };
    }
    mkdirSync(files.scheduleRuns, { recursive: true, mode: 0o700 });
    // The log is opened without following a link and without waiting on a FIFO, and emptied only once it is known
    // to be a regular file: a link or a FIFO put in its place is refused, and what it points to is never written.
    const path = join(files.scheduleRuns, `${job.id}.log`);
    let log;
    try {
        log = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, OWNER_ONLY);
    } catch (e) {
        return { error: `the log ${path} cannot be opened (${e.code ?? e.message})` };
    }
    try {
        if (!fstatSync(log).isFile()) return { error: `the log ${path} is not a regular file` };
        ftruncateSync(log, 0);
        fchmodSync(log, OWNER_ONLY);
        const env = { ...deps.env, [SCHEDULED_MARKER]: job.id };
        for (const name of [JOB_MARKER, PARENT_MARKER, NO_SKIP_MARKER]) delete env[name];
        const flags = [...(job.isolate ? ["--isolate"] : []), ...(job.noSkip ? ["--no-skip"] : [])];
        const words = [deps.cli, "run", `--label=${job.label}`, ...flags, "--", ...job.command];
        const child = deps.spawn(deps.node, words, { cwd: job.cwd, env, detached: true, stdio: ["ignore", log, log] });
        child.on?.("error", () => { /* reported through the missing pid */ });
        child.unref?.();
        return Number.isInteger(child.pid) ? { pid: child.pid } : { error: "the run could not be started" };
    } finally {
        closeSync(log);
    }
}
