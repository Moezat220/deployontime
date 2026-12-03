// What the scheduled-job tick reads from a job's stored times and last run alone: what is due or missed, and whether
// the last run still goes or was cut off. They start and write nothing, so they stand apart from the tick that acts.
import { dueBetween } from "./cron.mjs";
import { isTickNote } from "./journal.mjs";
import { claimPending } from "./lost.mjs";
import { MINUTE } from "./units.mjs";

/** How recent one missed due time may be and still be a tick that came a few seconds late, which gets its journal line
 *  but no notice; also how far ahead a lastDue may lie before it counts as odd. */
export const GRACE_MS = 2 * MINUTE;

/** How long a run that was started but whose pid could not be saved counts as still going, at most: until its journal
 *  line comes, or this long after its start. */
export const NO_PID_MS = 24 * 60 * MINUTE;

/** What one tick does for a job, from its stored times alone: null when nothing is due, else { due, missed }, where
 *  due is the newest due time, the one that starts now, and missed is { count, oldest, newest } for every due time
 *  before it, or null: a due time is either started or reported, never dropped without a word. Due times count from
 *  lastDue, or from createdAt for a job that was never due. */
export function planTick(job, now, wall) {
    if (!job.enabled) return null;
    const from = Date.parse(job.lastDue ?? job.createdAt);
    const due = dueBetween(job, from, now, wall);
    if (!due.count) return null;
    const before = due.count > 1 ? dueBetween(job, from, due.newest - 1, wall) : null;
    return { due: due.newest, missed: before?.count ? before : null };
}

/** Why a job's lastDue cannot be counted from, or null: it is not a time, or it lies further ahead than GRACE_MS. */
export function oddLastDue(job, now) {
    if (job.lastDue === undefined) return null;
    const due = Date.parse(job.lastDue);
    if (!Number.isFinite(due)) return "is not a time";
    return due > now + GRACE_MS ? "lies ahead of now" : null;
}

// The identity of the last run a job started, as isGone takes it: lastTicks is its start in clock ticks and lastBoot
// the boot they count from (Linux).
const lastRunOf = (job) => ({
    pid: job.lastPid, born: job.lastBorn,
    ...(Number.isInteger(job.lastTicks) ? { ticks: job.lastTicks } : {}), ...(typeof job.lastBoot === "string" ? { boot: job.lastBoot } : {}),
});

/** Is the last run this job started still waiting or running? Its pid must be alive and belong to the process
 *  that was started then. isGone({ pid, born, ticks, boot }) is the same check the slots use. A run started without its pid saved
 *  counts as going until a journal line of this job from then on comes, or NO_PID_MS has passed; rows() gives the
 *  journal lines. */
export function stillGoing(job, isGone, now = 0, rows = () => []) {
    if (Number.isInteger(job.lastPid)) return !isGone(lastRunOf(job));
    const started = Date.parse(job.lastStart);
    if (!Number.isFinite(started) || now - started >= NO_PID_MS) return false;
    return !rows().some((r) => r.scheduled === job.id && !isTickNote(r) && Date.parse(r.queuedAt) >= started);
}

/** Was the last run this job started cut off, with no journal line of its own? Its pid, saved, is gone (isGone), no
 *  line of this job from a run with that pid exists (one queued more than a day before lastStart is from an earlier
 *  process with the same pid), and no claim of its slot is still being settled (see lost.mjs; such a claim writes the
 *  line itself). rows() gives the journal lines, or null when they could not be read whole, which is never lost; the
 *  tick's own lines do not count. */
export function lastRunLost(job, isGone, rows, files) {
    if (!Number.isInteger(job.lastPid) || !isGone(lastRunOf(job))) return false;
    const started = Date.parse(job.lastStart);
    if (!Number.isFinite(started) || claimPending(files, job.lastPid)) return false;
    const own = (r) => r.scheduled === job.id && !r.byTick && r.pid === job.lastPid && Date.parse(r.queuedAt) >= started - 24 * 60 * MINUTE;
    const list = rows();
    return list !== null && !list.some(own);
}
