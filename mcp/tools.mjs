// The queue tools of the MCP server: their definitions, the strict check of their arguments, and what each one does.
// The read tools use the queue's own modules in this process, the same way the dotime-queue command does. queue_run
// never runs a command itself: it stores the request and starts runner.mjs detached, which starts dotime-queue run, so
// the job keeps its own process group, waits under the queue's slot and line rules, and outlives the server. No text
// is ever handed to a shell: the command is an array of words, passed on as separate arguments. queue_security,
// queue_review and queue_release start `dotime-queue security`, `dotime-queue review` and `dotime-queue release`
// through the same runner, with words built here from their checked arguments only, so they run the same code as
// those commands. queue_review and queue_release take no command: theirs come from the committed dotime.release.json.
//
// The definitions are in tools-list.mjs, the argument checks and the result shape in tools-call.mjs, the start of a job
// in tools-start.mjs, and the tools that start or read jobs in tools-review, -release, -job, -cancel and -lost; this
// module keeps the read tools, queue_run and queue_security, and callTool, which hands each call to its tool.
import { planFields } from "../queue/capacity.mjs";
import { historyLines, statusView } from "../queue/cli.mjs";
import { gitState, isRepository } from "../queue/git.mjs";
import { readHealth } from "../queue/health.mjs";
import { findStamp, historyWindow, parseLines } from "../queue/journal.mjs";
import { reportRows, stampFromWindow } from "../queue/journal-window.mjs";
import { REVIEW_KIND } from "../queue/kinds.mjs";
import { folderProject } from "../queue/project.mjs";
import { commandKey, redactArgs, redactedCommand } from "../queue/redact.mjs";
import { labelProblem } from "../queue/args.mjs";
import { checkFolder, securityLabel, securityWords } from "../queue/security.mjs";
import { sameProcess } from "./jobs.mjs";
import { argumentProblems, ArgumentError, CONTROL_RE, fail, folderOf, isPlain, LABEL_RE, oneLines, Refusal, result } from "./tools-call.mjs";
import { queueCancel } from "./tools-cancel.mjs";
import { queueJob } from "./tools-job.mjs";
import { TOOLS } from "./tools-list.mjs";
import { queueRelease } from "./tools-release.mjs";
import { queueReview, reviewFields, stampReview, stampReviewText } from "./tools-review.mjs";
import { queueArgs, startJob, startRunner } from "./tools-start.mjs";

export { argumentProblems } from "./tools-call.mjs";
export { startsMatch } from "./tools-cancel.mjs";
export { jobStatus, securityText, stampFields } from "./tools-job.mjs";
export { KINDS, STAMP_KINDS, TOOLS } from "./tools-list.mjs";
export { lookAfterLost, lostFacts, rerunLost, rerunWords } from "./tools-lost.mjs";
export { RELEASE_MAY_HAVE_RUN, releaseOutcome, releaseWords } from "./tools-release.mjs";
export { reviewFields, reviewOutcome, reviewText, reviewWords } from "./tools-review.mjs";
export { queueArgs, startRunner } from "./tools-start.mjs";

// A slot held while what its gone holder left in its group is stopped: the group and the signal times, as ISO text.
const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
function stoppingField(entry) {
    const stop = entry.stop ?? {};
    return { group: entry.pgid, termAt: iso(stop.termAt), ...(Number.isFinite(stop.killAt) ? { killAt: iso(stop.killAt) } : { killDue: iso(stop.killDue) }) };
}

function queueStatus(_args, ctx) {
    const { holders, queue, gate, capacity, lines } = statusView(ctx, ctx.readHealth);
    const now = Date.now();
    const job = (entry) => ({
        label: entry.label, pid: entry.pid, minutes: Math.max(0, Math.round((now - (entry.startedAt ?? entry.at)) / 60_000)),
        ...(entry.kind ? { kind: entry.kind } : {}),
        ...(entry.stopping ? { stopping: stoppingField(entry) } : {}),
    });
    return result(oneLines(lines), {
        slots: capacity.base, ...planFields(capacity), taken: holders.length, waiting: queue.length, gateOpen: !gate, gate: gate || null,
        running: holders.map(job), line: queue.map(job), lines,
    });
}

function queuePassed(args, ctx) {
    const cwd = folderOf(args.cwd, ctx);
    const commit = gitState(cwd);
    const folder = { project: folderProject(cwd), ...commit, repository: commit.head !== null || isRepository(cwd) };
    // With kind, only the runs of that kind are looked at, before the newest one is picked: a later run of another
    // kind neither hides a stamp of this kind nor counts as one.
    const asked = (rows) => (args.kind === undefined ? rows : parseLines(rows).filter((row) => row.kind === args.kind));
    const found = stampFromWindow(ctx.files.journal, ctx.settings, (rows) => findStamp(asked(rows), folder, args.match, { tz: ctx.tz }), { tz: ctx.tz });
    const stamp = found.stamp;
    // The kind review is that of the job of `dotime-queue review`, from queue_review or the command line: no label,
    // command or --kind of a run gives it. Its stamp says what that review was of.
    const reviewed = stamp?.kind === REVIEW_KIND && isPlain(stamp.review) ? stampReview(reviewFields(stamp.review)) : null;
    const only = !stamp && !found.warning && args.kind !== undefined ? ` (only runs of kind ${args.kind} were looked at)` : "";
    const line = `${found.text}${reviewed ? `; ${stampReviewText(reviewed)}` : ""}${only}`;
    return result(oneLines([...(found.warning ? [found.warning] : []), line]), {
        stamp: !!stamp, text: line, cwd, ...(found.warning ? { warning: found.warning } : {}),
        ...(stamp ? { head: stamp.head, label: stamp.label, command: commandKey(stamp.cmd), endedAt: stamp.endedAt, runMin: stamp.runMin } : {}),
        ...(typeof stamp?.kind === "string" ? { kind: stamp.kind } : {}),
        ...(reviewed ? { review: reviewed } : {}),
    });
}

function queueHistory(args, ctx) {
    const days = args.days ?? 7;
    const range = historyWindow({ days, tz: ctx.tz });
    const read = reportRows(ctx.files.journal, range.from, { tz: ctx.tz });
    const { all, byProject, lines } = historyLines(read.rows, range);
    const shown = read.warning ? [read.warning, ...lines] : lines;
    return result(oneLines(shown), { days, jobs: all.jobs, all, byProject, lines, ...(read.warning ? { warning: read.warning } : {}) });
}

function queueRun(args, ctx) {
    const label = args.label.trim();
    // The same rule as `dotime-queue run --label`, so the run the runner starts is never refused later for its label.
    const badLabel = labelProblem(args.label);
    if (badLabel) fail(badLabel.replace(/^--label/, "label"));
    if (!LABEL_RE.test(label)) fail(`label must look like "<project>: <task>", with at most 40 characters before the colon`);
    if (args.command[0].trim() === "") fail("command[0] must name the program to run");
    const nul = args.command.findIndex((word) => word.includes("\u0000"));
    if (nul >= 0) fail(`command[${nul}] must not contain a NUL character`);
    if (args.afterFix !== undefined && (CONTROL_RE.test(args.afterFix) || !args.afterFix.trim())) {
        fail("afterFix must be one line of text");
    }
    const cwd = folderOf(args.cwd, ctx);
    const request = {
        label, command: args.command, cwd,
        queueArgs: queueArgs({ ...args, label, afterFix: args.afterFix?.trim() }),
        ...(args.kind ? { kind: args.kind } : {}),
        ...(args.maxRunMin !== undefined ? { maxRunMin: args.maxRunMin } : {}),
        ...(args.noSkip ? { noSkip: true } : {}),
        ...(args.afterFix !== undefined ? { afterFix: args.afterFix.trim() } : {}),
        ...(args.isolate ? { isolate: true } : {}),
        ...(args.rerunIfLost ? { rerunIfLost: true } : {}),
    };
    const id = startJob(request, ctx);
    const lines = [
        `started job ${id}: "${label}", command ${redactedCommand(args.command)}, in ${cwd}`,
        "it waits for a slot under the queue's rules; call queue_job with this jobId for its state and output",
    ];
    return result(lines, { jobId: id, state: "starting", label, command: redactArgs(args.command), cwd });
}

/** Starts `dotime-queue security` for the request, through the same runner as queue_run: the folder and base are
 *  checked here by the same function the command uses, so a bad one is an argument error at once. */
function queueSecurity(args, ctx) {
    const cwd = folderOf(args.cwd, ctx);
    const checked = checkFolder(cwd, args.base);
    if (checked.error) fail(checked.error.replace(/^security: /, ""));
    const label = securityLabel(cwd);
    const words = securityWords({ label, base: args.base, failOn: args.failOn, offline: args.offline, full: args.full, maxWait: args.wait });
    const request = { label, command: ["dotime-queue", ...words], cwd, queueArgs: words, kind: "security" };
    const id = startJob(request, ctx, { ownWords: true });
    const lines = [
        `started job ${id}: "${label}", the secret and dependency check, in ${cwd}`,
        "it waits for a slot under the queue's rules; call queue_job with this jobId for its state and result",
    ];
    return result(lines, { jobId: id, state: "starting", label, command: request.command, cwd });
}

const HANDLERS = {
    queue_status: queueStatus, queue_passed: queuePassed, queue_history: queueHistory, queue_run: queueRun,
    queue_security: queueSecurity, queue_review: queueReview, queue_release: queueRelease, queue_job: queueJob, queue_cancel: queueCancel,
};

/** The deps a real server hands to the tools, on top of the settings, files and zone read for each call. */
export const realToolDeps = (env) => ({
    env, cwd: () => process.cwd(), readHealth, sameProcess, kill: (pid, signal) => process.kill(pid, signal),
    startRunner: (dir, id, cwd, home, words) => startRunner(dir, id, cwd, home, env, words),
});

/** Runs a tool and gives the tools/call result: { content, structuredContent, isError }. A tool name that is not
 *  in TOOLS gives null, for the caller to answer with a protocol error. Arguments that do not fit, and any failure
 *  inside a tool, give a result with isError and a sentence on what went wrong; nothing here throws. queue_cancel,
 *  which waits for the run it stops to end, gives a promise of that result instead, and the promise never rejects;
 *  every other tool answers at once. */
export function callTool(name, args, ctx) {
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) return null;
    const error = (message) => ({ content: [{ type: "text", text: message }], isError: true });
    const problems = argumentProblems(args, tool.inputSchema);
    if (problems.length) return error(`invalid arguments for ${name}: ${problems.join("; ")}`);
    // The fields again as JSON text, for clients that do not read structuredContent.
    const answer = (out) => ({
        content: [{ type: "text", text: out.text }, { type: "text", text: JSON.stringify(out.structured) }], structuredContent: out.structured, isError: false,
    });
    const caught = (e) => {
        if (e instanceof ArgumentError) return error(`invalid arguments for ${name}: ${e.message}`);
        if (e instanceof Refusal) return error(`${name} ${e.message}`);
        return error(`${name} failed: ${e?.message ?? String(e)}`);
    };
    try {
        const out = HANDLERS[name](args, ctx);
        return typeof out?.then === "function" ? out.then(answer, caught) : answer(out);
    } catch (e) {
        return caught(e);
    }
}
