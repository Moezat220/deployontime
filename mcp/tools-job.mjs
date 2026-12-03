// The queue_job tool and the state of a job for the tasks of the MCP server: where a job stands, and what a finished one
// gives back, from its journal line, its review, release or security fields, and the end of its output.
import { readWindow } from "../queue/journal-window.mjs";
import { RELEASE_KIND, REVIEW_KIND } from "../queue/kinds.mjs";
import { DAY } from "../queue/units.mjs";
import { oneLine, redactArgs } from "../queue/redact.mjs";
import { cleanText, isCommit, short } from "../queue/review-run.mjs";
import { snapshot } from "../queue/slots.mjs";
import { JOB_ID_RE, jobsDir, KEEP_DAYS, readJob, runnerActive, START_GRACE_MS, tailLines } from "./jobs.mjs";
import { fail, isPlain, result, USAGE_EXIT } from "./tools-call.mjs";
import { flakyOf, journalLine, lostFacts } from "./tools-lost.mjs";
import { RELEASE_MAY_HAVE_RUN, releaseOutcome } from "./tools-release.mjs";
import { movedHead, REVIEW_REFUSED_TEXT, reviewFields, reviewOutcome, reviewText } from "./tools-review.mjs";

// The longest endedAt kept of a stamp: an ISO time is 24 characters.
const STAMP_TIME_MAX = 40;
/** The stamp of a skipped journal line in its own shape, { head, endedAt, runMin }, as run writes it: head a full
 *  commit, endedAt a text, made one line and cut, and runMin a number of minutes, 0 or more. The journal is a file
 *  any process of this user can write, so any other field is left out and a stamp of any other shape is null. */
export function stampFields(stamp) {
    if (!isPlain(stamp) || !isCommit(stamp.head) || typeof stamp.endedAt !== "string") return null;
    if (typeof stamp.runMin !== "number" || !Number.isFinite(stamp.runMin) || stamp.runMin < 0) return null;
    return { head: stamp.head, endedAt: cleanText(stamp.endedAt, STAMP_TIME_MAX), runMin: stamp.runMin };
}

/** Where a job stands now: { state, position?, nested?, since? }; since is when a running job started (ms). */
function stateOf(job, files, check) {
    if (job.exit) return { state: "finished" };
    if (!runnerActive(job, Date.now(), check)) return { state: "lost" };
    const pid = job.pid?.queuePid;
    if (!pid) return { state: "starting" };
    const { holders, queue, nested } = snapshot({ dirs: files });
    const holder = holders.find((h) => h.pid === pid);
    if (holder) return { state: "running", since: holder.startedAt ?? holder.at };
    const at = queue.findIndex((q) => q.pid === pid);
    if (at >= 0) return { state: "waiting", position: at + 1 };
    const inner = nested.find((n) => n.pid === pid);
    if (inner) return { state: inner.waiting ? "waiting" : "running", nested: true, ...(inner.waiting ? {} : { since: inner.startedAt ?? inner.at }) };
    return { state: "starting" };
}

/** A job and where it stands, for the tasks of the MCP server: { job, where }, or null for an id that names no job. */
export function jobStatus(id, ctx) {
    if (typeof id !== "string" || !JOB_ID_RE.test(id)) return null;
    const job = readJob(jobsDir(ctx.files.home), id);
    if (!job.request) return null;
    return { job, where: stateOf(job, ctx.files, ctx.sameProcess) };
}

// The tools that return a job id, as a refusal of something that is none names them.
export const JOB_TOOLS = "queue_run, queue_security, queue_review and queue_release";

export function queueJob(args, ctx) {
    const id = args.jobId;
    if (!JOB_ID_RE.test(id)) fail(`jobId ${JSON.stringify(id)} is not a job id; ${JOB_TOOLS} return one`);
    const dir = jobsDir(ctx.files.home);
    const job = readJob(dir, id);
    if (!job.request) fail(`unknown job ${id}: it was never started here or was pruned after ${KEEP_DAYS} days`);
    const { request } = job;
    const where = stateOf(job, ctx.files, ctx.sameProcess);
    const info = {
        jobId: id, state: where.state, label: request.label,
        // A request stored before commands were redacted holds the raw words: they are hidden here as well.
        command: redactArgs(request.command), cwd: request.cwd,
        createdAt: new Date(request.createdAt).toISOString(),
        ...(where.position ? { position: where.position } : {}),
        ...(where.nested ? { nested: true } : {}),
        ...(request.rerunOf ? { rerunOf: request.rerunOf } : {}),
    };
    let head = `job ${id} "${oneLine(request.label)}": ${where.state}`;
    if (where.position) head += `, position ${where.position} in line`;
    if (where.state === "starting" && !job.pid) head += ` (no runner yet; lost after ${START_GRACE_MS / 1000} s)`;
    if (where.state === "lost") {
        const lost = lostFacts(job, ctx);
        Object.assign(info, { lostAt: lost.lostAt, rerunAs: lost.rerunAs });
        head += `; ${lost.text}`;
    }
    if (request.rerunOf) head += `; started again for the lost job ${request.rerunOf}`;
    if (job.exit) {
        // The flaky window, and back to the end of this job, is all that is read.
        const flakyFrom = Date.now() - ctx.settings.flakyWindowDays * DAY;
        const since = Number.isFinite(job.exit.endedAt) ? Math.min(flakyFrom, job.exit.endedAt) : flakyFrom;
        const journal = readWindow(ctx.files.journal, { since }).rows;
        const row = journalLine(request, job.pid, journal);
        const release = request.kind === RELEASE_KIND;
        const review = request.kind === REVIEW_KIND;
        const flaky = release ? null : flakyOf(row, journal, ctx);
        const outcome = release ? releaseOutcome(job.exit.exit, request.dryRun === true)
            : review ? reviewOutcome(job.exit.exit, row)
                : row?.outcome ?? (job.exit.exit === USAGE_EXIT ? "usage-error" : null);
        const passed = release ? outcome === "released" || outcome === "dry-run"
            : review ? outcome === "passed" : outcome === "ran" || outcome === "skipped";
        const reviewed = review && isPlain(row?.review) ? reviewFields(row.review, row) : null;
        const skipped = review && outcome === "passed" && row.outcome === "skipped";
        const stamp = row && Object.hasOwn(row, "stamp") ? stampFields(row.stamp) : undefined;
        const headMoved = review ? movedHead(request, row, reviewed) : null;
        Object.assign(info, {
            exitCode: job.exit.exit, outcome, ok: job.exit.exit === 0 && passed && !headMoved,
            ...(headMoved ? { headMoved } : {}),
            endedAt: new Date(job.exit.endedAt).toISOString(),
            ...(job.exit.signal ? { signal: job.exit.signal } : {}),
            ...(job.exit.error ? { error: job.exit.error } : {}),
            ...(stamp !== undefined ? { stamp } : {}),
            ...(row?.reason ? { reason: row.reason } : {}),
            ...(row?.security ? { security: row.security } : {}),
            ...(reviewed ? { review: reviewed } : {}),
            ...(skipped ? { skipped: true } : {}),
            flaky,
        });
        head += `, exit ${job.exit.exit ?? "none"}${job.exit.signal ? ` (signal ${job.exit.signal})` : ""}`;
        head += `, outcome ${outcome ?? (release ? "unknown" : review ? "unknown (no result of this review in the queue journal)"
            : "unknown (no journal line found)")}`;
        if (release && outcome === null) head += `; ${RELEASE_MAY_HAVE_RUN}`;
        if (reviewed) head += `; ${reviewText(reviewed)}`;
        if (skipped) head += `; skipped: the same review already passed on commit ${short([stamp?.head, row.head].find(isCommit))}`;
        if (review && outcome === "refused") head += `; ${REVIEW_REFUSED_TEXT}`;
        if (headMoved) {
            // True of a job whose line ran on the other commit and of one only whose review names it.
            head += `; HEAD moved after queue_review was called: it was called on commit ${short(headMoved.from)}, and the review job `
                + `ran on, or its review names, commit ${short(headMoved.to)}; this is no result for commit ${short(headMoved.from)}: call `
                + "queue_review again for the commit on HEAD now";
        }
        if (job.exit.error) head += `; ${job.exit.error}`;
        if (flaky) head += `; ${flaky.note}`;
        if (row?.security) head += `; ${securityText(row.security)}`;
    }
    const count = args.tailLines ?? 40;
    const tail = tailLines(job.files.log, count);
    info.tail = tail.join("\n");
    // The head holds stored text, of the journal line among it: it stays the one line it is meant to be.
    const lines = [oneLine(head)];
    if (count > 0) lines.push(tail.length ? `last ${tail.length} lines of output:` : job.exit ? "no output" : "no output yet", ...tail);
    return result(lines, info);
}

/** One clause on the security counts of a journal line: counts and names only. */
export function securityText(s) {
    const deps = Object.entries(s.dependencies ?? {}).map(([level, n]) => `${level} ${n}`).join(", ");
    const missing = s.notChecked?.length ? `, not checked: ${s.notChecked.join(" and ")}` : "";
    const skipped = s.skipped?.length ? `, skipped: ${s.skipped.join(" and ")}` : "";
    const review = s.review ? `, review ${s.review}` : "";
    const nested = s.nestedRepos ? `, nested repositories not scanned ${s.nestedRepos}` : "";
    return `security: secrets ${s.secrets}, advisories ${deps}${missing}${skipped}${review}${nested}`;
}
