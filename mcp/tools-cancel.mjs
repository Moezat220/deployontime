// The queue_cancel tool: cancels a job by its pid or by the job id of a tool, through the same cancelJob() as
// `dotime-queue cancel`, once its queue entry is known to be the run process the job started.
import { cancelJob, endedHow } from "../queue/cancel.mjs";
import { oneLine } from "../queue/redact.mjs";
import { JOB_ID_RE, KEEP_DAYS } from "./jobs.mjs";
import { fail, refuse, result } from "./tools-call.mjs";
import { JOB_TOOLS, jobStatus } from "./tools-job.mjs";
import { journalLine, lineWindow } from "./tools-lost.mjs";

// How far the start a run process keeps in its queue entry (born) may lie from the time its runner noted just before
// starting it (startedAt): the time Node takes to start, with room to spare.
const START_SLACK_MS = 5000;

/** Whether a queue entry ({ born, ticks?, boot? }) was written by the run process a job's pid file names
 *  ({ startedAt, queueTicks?, boot? }): the same start in clock ticks on the same boot where both keep it, else a born
 *  within START_SLACK_MS of startedAt. */
export function startsMatch(entry, pidFile) {
    if (Number.isInteger(entry?.ticks) && Number.isInteger(pidFile?.queueTicks)) {
        return entry.ticks === pidFile.queueTicks && (!entry.boot || !pidFile.boot || entry.boot === pidFile.boot);
    }
    return Number.isFinite(entry?.born) && Number.isFinite(pidFile?.startedAt) && Math.abs(entry.born - pidFile.startedAt) <= START_SLACK_MS;
}

/** Cancels a job by its pid, through the same cancelJob() as `dotime-queue cancel`, or by the job id of a job started
 *  here: only a waiting or running one is handed on, by the pid of its queue process. A finished or lost job is said
 *  to have ended from its own files, so a pid it once had is never signalled; a starting one has no run process yet
 *  and is refused. A job id stands for the run process its runner started: an entry under its pid whose start is not
 *  that one's belongs to a later process, which is never signalled, and the job is said to have ended. A refusal and a
 *  run that could not be stopped are tool errors; each line is made one line, as it holds a stored label. */
export async function queueCancel(args, ctx) {
    if ((args.pid === undefined) === (args.jobId === undefined)) fail(args.pid === undefined ? "give pid or jobId" : "give pid or jobId, not both");
    let pid = args.pid;
    let named = {};
    let owns = null;
    let label = null;
    if (args.jobId !== undefined) {
        const id = args.jobId;
        if (!JOB_ID_RE.test(id)) fail(`jobId ${JSON.stringify(id)} is not a job id; ${JOB_TOOLS} return one`);
        const status = jobStatus(id, ctx);
        if (!status) refuse(`refused: job ${id} was never started here or was pruned after ${KEEP_DAYS} days`);
        const { job, where } = status;
        label = oneLine(job.request.label);
        named = { jobId: id };
        pid = Number.isInteger(job.pid?.queuePid) ? job.pid.queuePid : null;
        owns = (entry) => startsMatch(entry, job.pid);
        if (where.state === "finished" || where.state === "lost") {
            const row = where.state === "finished" ? journalLine(job.request, job.pid, lineWindow(job, ctx)) : null;
            const how = row ? endedHow(row, ctx.tz) : where.state === "lost" ? "lost" : `exit ${job.exit.exit ?? "none"}`;
            const line = `cancel: "${label}", job ${id}${pid === null ? "" : `, pid ${pid}`}, already ended: ${how}; nothing to cancel`;
            return result([line], { cancelled: false, ...named, pid, label });
        }
        if (job.pid && pid === null) refuse(`refused: job ${id} "${label}" keeps no whole-number pid of its run process; nothing was signalled`);
        if (where.state === "starting") {
            refuse(`refused: job ${id} "${label}" is still starting; it has no run process to stop yet, so nothing was signalled; `
                + "cancel it again in a moment");
        }
    }
    const done = await cancelJob(pid, ctx, { kill: ctx.kill, owns, lister: "queue_status" });
    if (done.end === "other") {
        const line = `cancel: "${label}", job ${args.jobId}, pid ${pid}, already ended: its run process is gone and pid ${pid} `
            + "names another job now; nothing was signalled";
        return result([line], { cancelled: false, ...named, pid, label });
    }
    const line = oneLine(done.line);
    if (done.end === "refused") refuse(line.replace(/^refused: cancel: /, "refused: "));
    if (done.end === "failed") throw new Error(line.replace(/^cancel: /, ""));
    const fields = done.end === "cancelled" ? { was: done.state, freed: done.freed } : {};
    return result([line], { cancelled: done.end === "cancelled", ...named, pid, label: done.label, ...fields });
}
