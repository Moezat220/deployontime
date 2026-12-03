// A job's journal line as the MCP tools read it back, its flaky facts, and the jobs that were lost: what is known of
// one, and the one re-run a request may ask for. Its own module because the server also runs it before each request.
import { rmSync } from "node:fs";
import { flakyFor } from "../queue/flaky.mjs";
import { isFailedRun, lineProject } from "../queue/journal.mjs";
import { readWindow } from "../queue/journal-window.mjs";
import { RELEASE_KIND, REVIEW_KIND } from "../queue/kinds.mjs";
import { isLost, LOST_TEXT } from "../queue/lost.mjs";
import { snapshot } from "../queue/slots.mjs";
import { activeJobs, claimRerun, createJob, jobFiles, jobIds, jobsDir, newJobId, readJob, runnerActive } from "./jobs.mjs";
import { RELEASE_LOST_TEXT } from "./tools-release.mjs";
import { queueArgs } from "./tools-start.mjs";

/** The journal line of a finished job, among the parsed journal rows: the one its own queue process wrote, found by
 *  that process's pid. A line queued before the process started is from an earlier process that had the same pid.
 *  No line: null, never the line of another job. */
export function journalLine(request, pid, rows) {
    if (!Number.isInteger(pid?.queuePid)) return null;
    const from = pid.startedAt - 2000;
    return rows
        .find((row) => row.pid === pid.queuePid && row.label === request.label && Date.parse(row.queuedAt) >= from) ?? null;
}

// The line of a job's queue process ended after it was queued: the journal is read back to then (see journalLine).
const lineSince = (pid) => (Number.isFinite(pid?.startedAt) ? pid.startedAt - 2000 : -Infinity);
/** The journal rows journalLine() needs for a job. */
export const lineWindow = (job, ctx) => readWindow(ctx.files.journal, { since: lineSince(job.pid) }).rows;

/** The flaky facts of the check a finished job ran, for a failed run or a refusal only, else null: the same note
 *  `dotime-queue run` prints then. */
export function flakyOf(row, journal, { settings }) {
    if (!row || !(isFailedRun(row) || row.outcome === "refused")) return null;
    const check = { label: row.label, cmd: row.cmd, cmdKey: row.cmdKey, project: lineProject(row), cwd: row.cwd };
    return flakyFor(journal, check, { now: Date.now(), windowDays: settings.flakyWindowDays });
}

/** What is known of a lost job: { lostAt, rerunAs, text }. lostAt is the end time of the lost journal line of its
 *  queue process, or null when none was written (the run had not started its command); rerunAs the id of the job
 *  that started it again, or null; text the sentence that says so, and why it was not started again when it asked
 *  to be and was not. A lost release job says its deploy may have run instead of that nothing ran to the end. rows:
 *  the parsed journal, read when not given. */
export function lostFacts(job, ctx, rows = lineWindow(job, ctx)) {
    const row = journalLine(job.request, job.pid, rows);
    const lostAt = isLost(row) ? row.endedAt : null;
    const rerunAs = typeof job.rerun?.id === "string" ? job.rerun.id : null;
    const notStarted = typeof job.rerun?.notStarted === "string" ? job.rerun.notStarted : null;
    const lostText = job.request?.kind === RELEASE_KIND ? RELEASE_LOST_TEXT : LOST_TEXT;
    const text = `${lostText}${lostAt ? `; journalled as lost at ${lostAt}` : ""}${rerunAs ? `; started again as job ${rerunAs}` : ""}`
        + `${notStarted ? `; not started again: ${notStarted}` : ""}`;
    return { lostAt, rerunAs, text };
}

/** Starts again, once, each lost job in this server's job folder whose request asked for it with rerunIfLost: as a
 *  new job with the same request, a new id and rerunOf naming the old one. The new job is written first and then
 *  noted in the old job's .rerun file, which only one server can create; a server that loses removes its new job
 *  before it starts. A job counts as lost here only when its runner wrote a pid file, its runner and queue process
 *  are gone, and the journal has no line of that queue process but a lost one. A job without a pid file is never
 *  started again: its first copy may still be running. When mcpMaxJobs jobs started here are still running, the
 *  job is not started again, and its .rerun file says why. A re-run is never started again itself. The words the new
 *  job runs are built again from the stored fields (rerunWords), never copied from the stored queueArgs. A release
 *  job is never started again: its deploy may have run. Neither is a review job: queue_review offers no rerunIfLost,
 *  and no stored words of a review are run again. make: writes the new job, createJob by default. Returns the
 *  new ids. */
const NEVER_AGAIN = Object.freeze([RELEASE_KIND, REVIEW_KIND]);
export function rerunLost(ctx, now = Date.now(), { make = createJob } = {}) {
    const dir = jobsDir(ctx.files.home);
    const started = [];
    for (const id of jobIds(dir)) {
        const job = readJob(dir, id);
        const { request } = job;
        if (!request?.rerunIfLost || NEVER_AGAIN.includes(request.kind) || request.rerunOf || job.rerun || job.exit || !job.pid) continue;
        if (runnerActive(job, now, ctx.sameProcess)) continue;
        if (ctx.sameProcess(job.pid.queuePid, job.pid.startedAt, { group: job.pid.runnerPid, ticks: job.pid.queueTicks, boot: job.pid.boot })) continue;
        // A journal read short of the job's start may miss its line, so such a job is not started again.
        const read = readWindow(ctx.files.journal, { since: lineSince(job.pid) });
        if (!read.complete || read.problem) continue;
        const line = journalLine(request, job.pid, read.rows);
        if (line && !isLost(line)) continue;
        // Its real words were never stored, so it cannot be started again.
        if (request.redacted) {
            claimRerun(dir, id, null, now, "its command held a secret value, which is not kept on disk");
            continue;
        }
        const active = activeJobs(dir, { now, check: ctx.sameProcess }).length;
        if (active >= ctx.settings.mcpMaxJobs) {
            claimRerun(dir, id, null, now, `${active} ${active === 1 ? "job" : "jobs"} running`);
            continue;
        }
        const next = newJobId();
        const { rerunIfLost: _asked, ...same } = request;
        try { make(dir, next, { ...same, queueArgs: rerunWords(request), id: next, createdAt: now, rerunOf: id }); } catch { continue; }
        if (!claimRerun(dir, id, next, now)) {
            for (const file of Object.values(jobFiles(dir, next))) rmSync(file, { force: true });
            continue;
        }
        ctx.startRunner(dir, next, request.cwd, ctx.files.home);
        started.push(next);
    }
    return started;
}

/** The words of `dotime-queue` for the re-run of a stored request, built from its fields as queue_run and
 *  queue_security build them: the security check's words are the ones after "dotime-queue" in its command. */
export function rerunWords(request) {
    const { label, command, kind, maxRunMin, noSkip, afterFix, isolate } = request;
    if (kind === "security" && command?.[0] === "dotime-queue" && command[1] === "security") return command.slice(1);
    return queueArgs({ label, command, kind, maxRunMin, noSkip, afterFix, isolate });
}

/** What the server does at the start of each request: records the runs that were cut off (as any queue command does
 *  through snapshot()), and with rerun: true starts again the lost jobs that asked for it. The tools that only read
 *  (queue_status, queue_passed, queue_history, queue_job) pass false, so they never start a job. Returns the new job
 *  ids. */
export function lookAfterLost(ctx, { rerun = false } = {}) {
    snapshot({ dirs: ctx.files });
    return rerun ? rerunLost(ctx) : [];
}
