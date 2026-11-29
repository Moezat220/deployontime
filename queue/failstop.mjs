// The repeated-failure stop: a run is refused when the same check just failed twice on unchanged code.
import { clockTime } from "./clock.mjs";
import { isFailedRun, isStopped, lineProject, parseLines } from "./journal.mjs";
import { REVIEW_KIND, UNLABELLED } from "./kinds.mjs";
import { commandsDiffer, sameCommand } from "./redact.mjs";
import { HOUR } from "./units.mjs";

// A run that ended by itself or at its limit; a stopped run says nothing about the code, and neither does a run that
// the queue's own job found not checked (class not-checked, given only by `security` and `review` for exit 4).
const notChecked = (row) => row.reason?.class === "not-checked";
const countsAsAttempt = (row) => !notChecked(row) && (row.outcome === "timed-out" || (row.outcome === "ran" && !isStopped(row)));
const failed = (row) => row.outcome === "timed-out" || isFailedRun(row);
const bothDiffer = (a, b) => a != null && b != null && a !== b;
// The journal stores the fingerprint as fp. Lines that call it fingerprint are read as well.
const printOf = (row) => row.fp ?? row.fingerprint;
/** Is a journal row a run of the same check as job ({ label, cmd, project, cwd })? Runs are one check when their
 *  labels match, unless the job is unlabelled; failing that, when command, project and folder all match, where a
 *  folder missing on either side matches. The repeated-failure stop and the flaky flag both use this one rule. */
export function sameCheck(job, row) {
    const sameFolder = !job.cwd || !row.cwd || row.cwd === job.cwd;
    return (job.label !== UNLABELLED && row.label === job.label)
        || (!!job.cmd && sameCommand(row.cmd, job.cmd) && lineProject(row) === job.project && sameFolder);
}
/** Should this run be refused because the same check just failed twice on the same code?
 *  job = { label, cmd, cmdKey, project, cwd, head, fingerprint, at, kind }. Commands are compared by their keyed hash
 *  when both sides have one, else with their secret values hidden (redact.mjs). The hint of the reason names the
 *  flag of `run`, or for a job of kind review the one of `dotime-queue review`, which has no `--` to put it before.
 *  Returns { refuse: false }, { refuse: false, changed: "commit" | "files" | "command" }, or
 *  { refuse: true, reason }. */
export function failStop(lines, job, limitSettings, tz) {
    const finished = parseLines(lines)
        .filter((row) => row.endedAt && countsAsAttempt(row) && sameCheck(job, row))
        .sort((a, b) => Date.parse(b.endedAt) - Date.parse(a.endedAt));
    const [last, previous] = finished;
    if (!last || !previous || !failed(last) || !failed(previous)) return { refuse: false };
    const sincePrevious = (job.at ?? Date.now()) - Date.parse(previous.endedAt);
    if (sincePrevious > limitSettings.failWindowHours * HOUR) return { refuse: false };
    const codeMoved = last.head !== previous.head || bothDiffer(printOf(last), printOf(previous));
    if (codeMoved || commandsDiffer(last, previous)) return { refuse: false };
    if (last.head !== undefined && last.head !== job.head) return { refuse: false, changed: "commit" };
    if (bothDiffer(printOf(last), job.fingerprint)) return { refuse: false, changed: "files" };
    if (commandsDiffer(last, job)) return { refuse: false, changed: "command" };
    const ending = (row) => {
        const how = row.outcome === "timed-out" ? "run limit hit" : `exit ${row.exit}`;
        return `${how} at ${clockTime(Date.parse(row.endedAt), tz)}`;
    };
    const commit = last.head ? `, commit ${String(last.head).slice(0, 8)}` : "";
    const hint = job.kind === REVIEW_KIND ? 'hint: change the code, or run dotime-queue review --after-fix "<note>" to run it anyway'
        : 'hint: change the code, or pass --after-fix "<note>" before the -- to run it anyway';
    return {
        refuse: true,
        reason: `same check failed twice on unchanged code: "${job.label}"${commit}, `
            + `${ending(previous)}, then ${ending(last)}; ${hint}`,
    };
}
