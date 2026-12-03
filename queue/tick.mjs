// The one-minute step of scheduled jobs, `dotime-queue schedule tick`. A system entry starts it every minute; it
// reads schedule.json, starts each job that is due as a `dotime-queue run` of its own, and returns at once, so it never
// waits for a slot. Due times that passed before the newest one mean the tick did not run for a while: they are
// journalled and sent as one notice, and the job runs once to catch up, never once per missed time. A job whose last
// scheduled run still waits or runs is not started again; that is journalled too. A last run that was cut off by a
// restart with no journal line of its own gets a lost line, and the job counts as free. Nothing here decides how a job
// runs: the run it starts goes through the gate, slots, refusals, skips, limits, journal and notices like any other.
//
// A due time is saved before its run is started, so a tick that cannot save starts nothing rather than the same run
// every minute. A problem that stops the tick each minute (a schedule that cannot be saved, read or trusted) is sent
// as one notice, which schedule-notes.json remembers until the problem changes or goes away.
//
// What is due and whether the last run still goes is judged in tick-due.mjs, the run is started in tick-start.mjs,
// and the notices that must not come every minute are kept in tick-notes.mjs.
import { statSync } from "node:fs";
import { dateTime } from "./clock.mjs";
import { readJson } from "./files.mjs";
import { cmdString } from "./commands.mjs";
import { append, record } from "./journal.mjs";
import { readWindow } from "./journal-window.mjs";
import { bootId, startMarks, startTicks } from "./linux.mjs";
import { lostReason } from "./lost.mjs";
import { folderProject } from "./project.mjs";
import { snapshot } from "./slots.mjs";
import { GRACE_MS, lastRunLost, oddLastDue, planTick, stillGoing } from "./tick-due.mjs";
import { noticeBook } from "./tick-notes.mjs";
import { startRun } from "./tick-start.mjs";
import { jobProblem, readSchedule, scheduleTrust, takeLock, writeSchedule } from "./timetable.mjs";
import { DAY, MINUTE } from "./units.mjs";

export { GRACE_MS, lastRunLost, NO_PID_MS, oddLastDue, planTick, stillGoing } from "./tick-due.mjs";
export { noticeBook } from "./tick-notes.mjs";
export { SCHEDULED_MARKER, startRun } from "./tick-start.mjs";

/** The exit code journalled for a scheduled job that could not be started, as for a command that could not start. */
const NO_START = 127;

const iso = (ms) => new Date(ms).toISOString();

/** A journal line written by the tick itself, for a job it did not start as a run: missed, busy, could-not-start, or
 *  lost for a run it started that was cut off with no line of its own. */
export function tickRow(job, outcome, now, extra = {}, exit = null) {
    return record({
        label: job.label, project: folderProject(job.cwd), cwd: job.cwd, priority: false, queuedAt: now, startedAt: null,
        endedAt: now, outcome, exit, tally: {}, cmd: cmdString(job.command), extra: { scheduled: job.id, byTick: true, ...extra },
    });
}

const runs = (n) => `${n} ${n === 1 ? "run" : "runs"}`;

/** Saves the jobs, or gives the error. deps.writeSchedule, for tests, stands in for the write. */
function trySave(files, jobs, deps) {
    try {
        (deps.writeSchedule ?? writeSchedule)(files.schedule, jobs);
        return null;
    } catch (e) {
        return e;
    }
}

/** One tick for one job that is due: saves the new lastDue first, and on a start lastStart without a pid; then
 *  journals and notices missed times and starts the run, or writes a busy line; then saves the pid of the run.
 *  Returns { saveError } when the first save failed, in which case nothing was journalled or started. */
function tickJob(job, plan, now, jobs, files, deps) {
    const { print } = deps;
    // Only lines from a day before the last start on are looked at (stillGoing, lastRunLost).
    const lastStarted = Date.parse(job.lastStart);
    let read = null;
    const window = () => (read ??= readWindow(files.journal, { since: Number.isFinite(lastStarted) ? lastStarted - DAY : -Infinity, ...deps.journalRead }));
    const rows = () => window().rows;
    // A read that did not reach back over the window may miss the run's own line, so it never makes the run lost.
    let unread = false;
    const wholeRows = () => {
        const w = window();
        if (w.complete && !w.problem) return w.rows;
        unread = true;
        return null;
    };
    const busy = stillGoing(job, deps.isGone, now, rows);
    const lost = !busy && lastRunLost(job, deps.isGone, wholeRows, files);
    const head = `${job.id} "${job.label}"`;
    if (unread) {
        print(`schedule tick: not judged lost ${head}, the last run, pid ${job.lastPid}, is gone, but the journal could not be read `
            + `back to its start (${window().problem ?? "over the read cap"}); it counts as free`);
    }
    const before = { lastStart: job.lastStart, lastPid: job.lastPid, lastBorn: job.lastBorn, lastTicks: job.lastTicks, lastBoot: job.lastBoot };
    job.lastDue = iso(plan.due);
    if (!busy) {
        job.lastStart = iso(now);
        delete job.lastPid;
        delete job.lastBorn;
        delete job.lastTicks;
        delete job.lastBoot;
    }
    const saveError = trySave(files, jobs, deps);
    if (saveError) return { saveError };
    if (lost) {
        const facts = { lostPid: before.lastPid, lastStart: before.lastStart, reason: lostReason("tick") };
        append(tickRow(job, "lost", now, facts), files.journal);
        print(`schedule tick: lost ${head}, the last run, pid ${before.lastPid}, was cut off with no journal line; it counts as free`);
    }
    if (plan.missed) {
        const { count, oldest, newest } = plan.missed;
        append(tickRow(job, "missed", now, { missed: count, missedFrom: iso(oldest), missedTo: iso(newest) }), files.journal);
        const next = busy ? "not started now: the last run is still going" : "running once now";
        // One due time missed by a tick that came a few seconds late (a slow tick, or a system entry that drifts)
        // is journalled and printed, but is no notice: only a real gap is worth interrupting someone for.
        const jitter = count === 1 && now - newest < GRACE_MS;
        if (!jitter) {
            try {
                deps.notify(`dotime: missed ${job.label}`, `${runs(count)} missed while the tick did not run; ${next}`);
            } catch { /* a notice that fails changes nothing */ }
        }
        print(`schedule tick: missed ${head}, ${runs(count)}, from ${dateTime(oldest, deps.zone)} to ${dateTime(newest, deps.zone)}`);
    }
    if (busy) {
        append(tickRow(job, "busy", now, Number.isInteger(job.lastPid) ? { busyPid: job.lastPid } : {}), files.journal);
        const which = Number.isInteger(job.lastPid) ? `the last run, pid ${job.lastPid},` : "the last run, whose pid was not saved,";
        print(`schedule tick: busy ${head}, not started; ${which} still waits or runs`);
        return {};
    }
    const started = startRun(job, files, deps);
    if (started.error) {
        append(tickRow(job, "could-not-start", now, {}, NO_START), files.journal);
        print(`schedule tick: not started ${head}; ${started.error}`);
        Object.assign(job, before);
        for (const key of Object.keys(before)) if (job[key] === undefined) delete job[key];
    } else {
        // The start of the run is read right after it was started, not taken from the tick's own start: a slow
        // notice or a long journal read in between would make the live run look like a reused pid on the next tick.
        const born = deps.now();
        const { ticks, boot } = startMarks(started.pid, { readTicks: deps.startTicks ?? startTicks, readBoot: deps.bootId ?? bootId });
        Object.assign(job, { lastPid: started.pid, lastBorn: born, ...(ticks === undefined ? {} : { lastTicks: ticks }), ...(boot ? { lastBoot: boot } : {}) });
        print(`schedule tick: started ${head}, pid ${started.pid}, due ${dateTime(plan.due, deps.zone)}`);
    }
    const late = trySave(files, jobs, deps);
    if (late) {
        deps.say(`schedule tick: ${files.schedule} could not be saved after the start of ${head} (${late.code ?? late.message}); `
            + "the next ticks count it as going until its journal line comes");
    }
    return {};
}

/** How long a tick may hold the lock before the next tick sends a notice, in ms. */
export const LOCK_NOTICE_MS = 10 * MINUTE;

/** Sends one notice, through the tick's notice book, when the lock another tick holds is older than LOCK_NOTICE_MS:
 *  while it is held no job runs. One notice per holder; it is never taken over here. */
function heldTooLong(files, deps) {
    let holder, ageMs;
    try {
        // A file time is wall-clock time, so the age is read against the wall clock.
        ageMs = Date.now() - statSync(files.scheduleLock).mtimeMs;
        holder = readJson(files.scheduleLock);
    } catch { return; }
    if (!(ageMs > LOCK_NOTICE_MS) || !Number.isInteger(holder?.pid)) return;
    const minutes = Math.floor(ageMs / MINUTE);
    const text = `schedule tick: no job runs while process ${holder.pid} holds ${files.scheduleLock}, for ${minutes} min now`;
    noticeBook(files.tickNotes, deps.notify, deps.now()).once("lock", `${holder.pid}:${holder.born ?? ""}`, "dotime: schedule held up", text);
}

/** `schedule tick`. Returns at once with 0 when another tick holds the lock, or when nothing is due, and prints
 *  nothing then. Exits 1, starting nothing, when schedule.json cannot be read, is not trusted (scheduleTrust), or
 *  cannot be saved; each of these is also sent as one notice. deps: { now, wall, zone, uid, owner ({ pid, born } of
 *  this process), isGone, spawn, env, node, cli, notify, print, say, and for tests writeSchedule }. */
export function runTick(files, deps) {
    const release = takeLock(files.scheduleLock, deps.owner, { isGone: deps.isGone, now: deps.now() });
    if (!release) {
        heldTooLong(files, deps);
        return 0;
    }
    try {
        const book = noticeBook(files.tickNotes, deps.notify, deps.now());
        book.clear("lock");
        const distrust = scheduleTrust(files.schedule, deps.uid);
        if (distrust) {
            deps.say(`schedule tick: nothing runs; ${distrust}`);
            book.once("trust", distrust, "dotime: schedule not run", distrust);
            return 1;
        }
        book.clear("trust");
        const read = readSchedule(files.schedule);
        if (read.error) {
            deps.say(`schedule tick: ${read.error}`);
            let stamp = "";
            try { stamp = String(statSync(files.schedule).mtimeMs); } catch { /* unreadable */ }
            book.once("broken", stamp, "dotime: schedule cannot be used", `${read.error}; no scheduled job runs until then`);
            return 1;
        }
        book.clear("broken");
        // A run whose holder is gone after its command started is recorded as lost first, from its slot, so it has
        // its line before its job is looked at.
        snapshot({ dirs: files });
        let saved = false;
        for (const job of read.jobs) {
            if (!job?.enabled) continue;
            const problem = jobProblem(job);
            if (problem) {
                deps.say(`schedule tick: job ${job.id ?? "without id"} skipped; ${problem}`);
                continue;
            }
            const now = deps.now();
            const odd = oddLastDue(job, now);
            let saveError = null;
            if (odd) {
                deps.say(`schedule tick: job ${job.id} lastDue ${JSON.stringify(job.lastDue)} ${odd}; its due times count from now`);
                job.lastDue = iso(now);
                saveError = trySave(files, read.jobs, deps);
            } else {
                const plan = planTick(job, now, deps.wall);
                if (!plan) continue;
                ({ saveError } = tickJob(job, plan, now, read.jobs, files, deps));
            }
            if (saveError) {
                const why = saveError.code ?? saveError.message;
                deps.say(`schedule tick: ${files.schedule} could not be saved (${why}); nothing was started`);
                book.once("save", why, "dotime: schedule tick stopped",
                    `${files.schedule} could not be saved (${why}); no scheduled job starts until it can`);
                return 1;
            }
            saved = true;
        }
        if (saved) book.clear("save");
        return 0;
    } finally {
        release();
    }
}
