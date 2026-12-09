// How a run ends: the exit codes of dotime-queue, the job's one journal line and its reason, the lines `run` prints at
// the end, the done notice and the flaky note. Its own module because every way out of a run goes through it.
import { basename } from "node:path";
import { USAGE_EXIT } from "./args.mjs";
import { minutesSince } from "./clock.mjs";
import { CANCEL_EXIT, REFUSED_EXIT } from "./exit-codes.mjs";
import { failReason } from "./failreason.mjs";
import { flakyNoteFor } from "./flaky.mjs";
import { NO_START_EXIT, readReason } from "./job-wrapper.mjs";
import { append, isFailedRun, record } from "./journal.mjs";
import { readWindow } from "./journal-window.mjs";
import { doneAlert } from "./notices.mjs";
import { commandKey } from "./redact.mjs";
import { isFailure } from "./reasons.mjs";
import { DAY } from "./units.mjs";

/** The exit codes of dotime-queue itself; a job that ran passes its own code on. refused and cancelled are the two in
 *  force: 3 and 8, or 111 and 112 with DOTIME_EXIT_CODES=rare (exit-codes.mjs). */
export const EXIT = {
    usage: USAGE_EXIT, refused: REFUSED_EXIT, cancelled: CANCEL_EXIT, gaveUp: 75, timedOut: 124, noStart: NO_START_EXIT, left: 130,
};

/** What `run` says when it could not note a job's process group in file, the job's slot or nested note. */
export const noNoteText = (file) => `the job's process group could not be noted in ${basename(file)}: `
    + "the file is gone, held by another process or could not be written; the command was not started";

/** The line that says what stopLeftGroup() did with the processes a job left in its group. */
export function leftText(left, label, graceMs) {
    const head = `left behind: processes of "${label}" were still in its group after it ended`;
    if (!left.stoppedBy) return `${head}; stop failed, ${left.refused}`;
    return left.stoppedBy === "SIGTERM" ? `${head}; stopped with TERM`
        : `${head}; stopped with KILL, ${graceMs / 1000} s after TERM`;
}

/** The code `security` and `review`, the queue's own jobs with end fields, give for not checked. */
const NOT_CHECKED_EXIT = 4;

/** The fields job.endFields({ exit, outcome, head }) adds to the journal line of a job that ran and ended, or {}
 *  without it. When it throws, the result of a job that ended by itself could not be confirmed, so it must not stand
 *  as it is, least of all as a pass: the fields are then exit 4 and the reason class not-checked, the same as for a
 *  result that was read and found untrusted. A job that was stopped gets no fields from one that throws. */
export function ownFields(job, ended) {
    try { return job.endFields?.(ended) ?? {}; } catch {
        return ended.outcome === "ran" ? { exit: NOT_CHECKED_EXIT, reason: { class: "not-checked" } } : {};
    }
}

/** The reason field of a job that ran and ended: { reason } for a failure or a stop, {} for a pass. how: from
 *  jobEnd(); code, signal and report: from wrapperEnd(), with signal also a signal the queue received. */
export function reasonOf(how, { code, signal, report }) {
    if (how.outcome === "ran" && code === 0) return {};
    const sent = readReason(report);
    const seen = sent ? (sent.seen ? { found: sent.found } : { source: sent.source ?? "lost" }) : { source: "lost" };
    return { reason: failReason({ ...seen, exit: code, signal, stoppedBy: how.signal, outcome: how.outcome }) };
}

/** The reason field of reasonOf(), with via: "nested" added to the reason when a run nested in this job, the queue
 *  process pid, failed after startedAt: that run's own line holds the failure, so `reasons` counts it there only. */
export function viaNested(field, { pid, startedAt, journalFile, rows }) {
    if (!field.reason) return field;
    let lines = rows;
    try { lines ??= readWindow(journalFile, { since: startedAt }).rows; } catch { return field; }
    const inner = lines.some((row) => row.nested === true && row.parentPid === pid && isFailure(row)
        && Date.parse(row.endedAt) >= startedAt);
    return inner ? { reason: { ...field.reason, via: "nested" } } : field;
}

/** The writer of a job's one journal line. note({ startedAt, commit, tally, details, extra }) fills in any of those
 *  as the job goes, where extra holds fields written after the details; addDetails(fields) adds to the details;
 *  finish() writes the line once and ignores later calls, and written() gives that line, or null before. draft() gives
 *  the fields of the line known so far, in the form record() takes, without endedAt, outcome and exit.
 *  pid, when given, is the pid of the `run` process, kept with the line so a caller that started that process can
 *  find its own line. The command is kept with its secret values hidden in both, as the draft goes into the slot file.
 */
export function journalWriter({ label, folder, cwd, priority, queuedAt, command: given, details, file, now, pid }) {
    const command = commandKey(given);
    const known = { startedAt: null, commit: { head: null, clean: null }, tally: {}, details, extra: {} };
    let written = null;
    return {
        written: () => written,
        draft: () => ({
            label, project: folder, cwd, priority, queuedAt, startedAt: known.startedAt, cmd: command,
            head: known.commit.head, clean: known.commit.clean, tally: known.tally,
            extra: { ...(pid ? { pid } : {}), ...known.details, ...known.extra },
        }),
        note(fields) {
            for (const name of Object.keys(known)) if (fields[name] !== undefined) known[name] = fields[name];
        },
        addDetails(fields) {
            known.details = { ...known.details, ...fields };
        },
        finish(outcome, exit, more = {}) {
            if (written) return;
            const { head, clean } = known.commit;
            written = record({
                label, project: folder, cwd, priority, queuedAt, startedAt: known.startedAt, endedAt: now(), outcome,
                exit, tally: known.tally, cmd: command, head, clean, extra: { ...(pid ? { pid } : {}), ...known.details, ...known.extra, ...more },
            });
            append(written, file);
        },
    };
}

/** Sends the done notice of a job that ran at least minMin minutes, once its journal line is written. A notice that
 *  fails is dropped: it never changes the exit code. */
export function sendDone(row, minMin, notify) {
    try {
        const alert = doneAlert(row, minMin);
        if (alert) notify(alert.title, alert.message);
    } catch { /* best effort */ }
}

/** The flaky note for a job that ended as a failed run, or null: for a pass, a stop, a run limit or anything else that
 *  is not a failed run, and for a check that is not flaky. The flaky window of the journal is read again, so the run
 *  that just ended counts, as do runs that ended while it ran; its own line is added when the write of it failed. */
export function failedRunNote(row, check, journalFile, options) {
    if (!row || !isFailedRun(row)) return null;
    const rows = readWindow(journalFile, { since: options.now - options.windowDays * DAY }).rows;
    const own = rows.some((r) => r.pid === row.pid && r.queuedAt === row.queuedAt && r.endedAt === row.endedAt);
    return flakyNoteFor(own ? rows : [...rows, row], check, options);
}

/** Journals a wait that ended without a slot or place, and gives its exit code: 130 for a signal, 75 for the wait
 *  limit, 8 for a TERM that came with a request of `dotime-queue cancel`, which says so through say(). Gives null when
 *  the wait ended with a slot or place and no signal is pending. job: { label, waitFrom?, cancelAsked }; where: what
 *  the job left, for the line. */
export function endOfWait(waited, journal, leaving, { job, say, now, where, waitFrom }) {
    journal.note({ tally: waited.tally });
    const signal = waited.left ?? leaving;
    const cancelAt = signal === "SIGTERM" ? job.cancelAsked?.() ?? null : null;
    if (cancelAt !== null) {
        journal.finish("cancelled", EXIT.cancelled, { cancelledAt: new Date(cancelAt).toISOString() });
        say(`cancelled: exit ${EXIT.cancelled}, "${job.label}" left ${where} after ${minutesSince(waitFrom, now())} min waited, `
            + "as dotime-queue cancel asked; journalled as cancelled and not as failed");
        return EXIT.cancelled;
    }
    if (waited.left || leaving) {
        journal.finish("left", EXIT.left, { signal: waited.left ?? leaving });
        return EXIT.left;
    }
    if (waited.gaveUp) {
        journal.finish("gave-up", EXIT.gaveUp);
        return EXIT.gaveUp;
    }
    return null;
}
