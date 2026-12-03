// What `run` decides from the journal before a job waits: its run limit, whether it is refused, and whether a check
// that already passed on this code is skipped. Its own module because it reads the journal and changes nothing.
import { failStop } from "./failstop.mjs";
import { flakyNoteFor } from "./flaky.mjs";
import { SKIPPABLE_KINDS, skipStamp } from "./journal.mjs";
import { journalWarning, readWindow, runWindowMs } from "./journal-window.mjs";
import { alsoBuilds, cmdStem, kindOf, UNSTAMPED_KINDS } from "./kinds.mjs";
import { decideLimit, kindStats, stemStats } from "./limits.mjs";
import { HOUR } from "./units.mjs";

/** Decides the run limit of a job and whether it is refused, from the journal rows alone; reads and changes
 *  nothing. request: { label, command (the command line as text), kind (given with --kind, or undefined), maxRun,
 *  priority, afterFix, project, cwd, head, fingerprint, cmdKey (the keyed hash of the raw command, or null), rawCommand
 *  (the command line as typed, used only by the repeated-failure stop and never stored), queuedAt, tz }.
 *  Returns { kind, stem, limit, refusal, afterFixUsed, details }: refusal is null or { reason }; afterFixUsed is true
 *  when --after-fix let through a run that would have been refused; details go into the journal line, with the
 *  fingerprint as fp. */
export function planJob(request, settings, journalRows) {
    const { label, command, maxRun, priority, afterFix, project, cwd, head, queuedAt, tz } = request;
    const limits = settings.limits;
    const kind = kindOf(label, command, request.kind);
    const stem = cmdStem(command);
    const window = { project, now: queuedAt, windowDays: limits.windowDays };
    const stats = kindStats(journalRows, { ...window, kind });
    const stemRuns = stemStats(journalRows, { ...window, stem });
    const limit = decideLimit({ maxRun, kind, stats, stem: stemRuns, priority }, limits);
    const { cmdKey } = request;
    const check = { label, cmd: command, cmdKey, raw: request.rawCommand, project, cwd, head, fingerprint: request.fingerprint, at: queuedAt, kind };
    // A security scan can find something new on the same code tomorrow, and a release depends on the live target, so
    // their failures never stop the next one: only when the command is the queue's own scan or release job
    // (request.ownJob). Any other command given such a kind keeps the repeated-failure stop.
    const verdict = UNSTAMPED_KINDS.includes(kind) && request.ownJob ? { refuse: false } : failStop(journalRows, check, limits, tz);
    const details = {
        kind,
        ...(stem ? { stem } : {}),
        limitMin: limit.limitMin,
        limitBasis: limit.basis,
        // Stored as fp, the name every copy of the queue that shares the journal reads.
        fp: request.fingerprint,
        ...(cmdKey ? { cmdKey } : {}),
        ...(afterFix ? { afterFix } : {}),
    };
    return {
        kind,
        stem,
        limit,
        refusal: verdict.refuse && !afterFix ? { reason: verdict.reason } : null,
        afterFixUsed: verdict.refuse && !!afterFix,
        details,
    };
}

/** Could a job of this kind and these words ever be skipped? Only a kind in SKIPPABLE_KINDS, and on a guessed kind
 *  only when neither the label nor the command also names a build or a deploy. job: { kind, kindGiven, label,
 *  command }. A job that could not is run, and so is everything nested in it. */
export function canSkip(job) {
    return SKIPPABLE_KINDS.includes(job.kind) && (job.kindGiven || !alsoBuilds(job.label, job.command));
}

/** The pass stamp on which a job is skipped, or null when it must run. Only a job of a kind in SKIPPABLE_KINDS is
 *  ever skipped, and only on a stamp from skipStamp: a run of the same project, label and command, in the same folder
 *  and with the same code fingerprint, that passed on this commit with a clean tree, while the tree is still clean
 *  now, with no failure of it on the commit since. A job whose label or command also names a build or a deploy is
 *  never skipped on a guessed kind, since its output may be needed; only --kind test or --kind lint allows it.
 *  job: { kind, kindGiven (true when --kind was given), label, command, cmdKey, cwd, fingerprint, folderProject (the
 *  project of the folder, as journal lines store it in project), commit ({ head, clean }, read when the job was
 *  queued), noSkip, at, tz }. rows: the journal rows. */
export function skipFor(job, rows) {
    if (job.noSkip || !canSkip(job)) return null;
    const folder = { project: job.folderProject, ...job.commit };
    const check = { label: job.label, cmd: job.command, cmdKey: job.cmdKey, cwd: job.cwd, fp: job.fingerprint, kind: job.kind };
    return skipStamp(rows, folder, check, { tz: job.tz, at: job.at });
}

/** Reads the journal window of a run (runWindowMs) and judges the run from it: the plan of planJob(), the pass stamp
 *  of skipFor() it is skipped on, or null, and for a refused run the flaky note, or null. Only those come back, so the
 *  rows are dropped before the job waits or runs. A journal that cannot be read, or whose window is larger than the
 *  bytes read at most, gives one warning line through say: no run is skipped on it, and the line says when the
 *  repeated-failure stop could not be judged, because the rows read do not reach back over its window. request: as
 *  planJob takes it; skipAsk: the job of skipFor() without its kind, or null when the run is never skipped; check and
 *  flakyOptions: as flakyNoteFor() takes them. ctx.journalRead, for tests, holds options for readWindow(). */
export function judgeFromJournal(request, skipAsk, { check, flakyOptions }, ctx, say) {
    const { settings, files, tz } = ctx;
    const read = readWindow(files.journal, { since: request.queuedAt - runWindowMs(settings), ...ctx.journalRead });
    const rows = read.rows;
    const failFrom = request.queuedAt - settings.limits.failWindowHours * HOUR;
    const failJudged = !read.problem && (read.complete || (read.reachedAt !== null && read.reachedAt <= failFrom));
    const what = `no run is skipped on a pass stamp${failJudged ? "" : ", and the repeated-failure stop could not be judged"}`;
    const warning = journalWarning(read, files.journal, { tz, what });
    if (warning) say(warning);
    const plan = planJob(request, settings, rows);
    const refusalNote = plan.refusal ? flakyNoteFor(rows, check, flakyOptions) : null;
    const trusted = !warning && skipAsk && !plan.refusal;
    const stamp = trusted ? skipFor({ ...skipAsk, kind: plan.kind }, rows) : null;
    return { plan, stamp, refusalNote };
}
