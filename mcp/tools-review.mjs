// The queue_review tool: the words of `dotime-queue review` it starts, the checks on its folder and commit, and how a
// finished review job and its journal line are read back as an outcome, fields and a clause.
import { labelProblem } from "../queue/args.mjs";
import { git, repoTopOrWhy } from "../queue/git.mjs";
import { REVIEW_KIND } from "../queue/kinds.mjs";
import { committedReview, consistent, reviewLabel } from "../queue/review.mjs";
import { cleanText, DEFAULT_FAIL_ON, isCommit, LEVELS as REVIEW_LEVELS, REVIEW_EXIT, short, TEXT_MAX } from "../queue/review-run.mjs";
import { EXIT } from "../queue/run.mjs";
import { baseCommit } from "../queue/security.mjs";
import { CONTROL_RE, fail, folderOf, LABEL_RE, result, USAGE_EXIT } from "./tools-call.mjs";
import { queueArgs, startJob } from "./tools-start.mjs";

/** The words of `dotime-queue review` for a request, each value joined to its flag with "=", so a value that starts
 *  with "--" is never read as the next flag. Only these flags, and never "--" with a command after it: the review
 *  command is review.command of the committed dotime.release.json alone. label null: none, the command's default. */
export function reviewWords({ label, base, failOn, maxWait, noSkip, afterFix }) {
    return [
        "review", ...(label ? [`--label=${label}`] : []),
        ...(base !== undefined ? [`--base=${base}`] : []),
        ...(failOn ? [`--fail-on=${failOn}`] : []),
        ...(maxWait !== undefined ? [`--max-wait=${maxWait}`] : []),
        ...(noSkip ? ["--no-skip"] : []),
        ...(afterFix !== undefined ? [`--after-fix=${afterFix}`] : []),
    ];
}

/** review.failOn of dotime.release.json as commit head of the top folder holds it, as `dotime-queue review` reads it;
 *  the default level when there is no commit, no such file, no review in it, or it does not parse. */
function committedFailOn(top, head) {
    const read = head ? committedReview(top, head) : {};
    return REVIEW_LEVELS.includes(read.review?.failOn) ? read.review.failOn : DEFAULT_FAIL_ON;
}
/** Words as a choice: "low", "low or medium", "low, medium or high". */
const orList = (words) => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} or ${words.at(-1)}`);

/** Starts `dotime-queue review` in the folder, through the same runner as queue_run. The folder, that HEAD has a
 *  commit, a given label, the afterFix note and the base are checked here, the base by the same function the command
 *  uses, so a bad one is an argument error at once and nothing is started; dotime.release.json and its review.command
 *  are left to the command. With no label, none is passed and the command makes its own default; the request keeps that same
 *  "<project>: review", so the job finds its journal line. The base is passed on as the ref that was given. A failOn
 *  weaker than the committed one is refused: the level the commit holds is the one for a caller of this tool, who
 *  could else put a pass at a weaker level in front of a failure at the committed one. */
export function queueReview(args, ctx) {
    const cwd = folderOf(args.cwd, ctx);
    const where = repoTopOrWhy(cwd);
    if (where.slow) fail("git did not answer within 10 s; run it again when the computer is less busy");
    if (!where.top) fail("this folder is not in a git repository; a review is of the commit on HEAD of a checkout");
    // The commit the tool is called on, which failOn is checked against: the job compares the commit it reviewed with it.
    const head = git(where.top, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])?.trim();
    if (!isCommit(head)) fail("there is no commit on HEAD to review; commit first");
    const commit = head;
    const label = args.label === undefined ? reviewLabel(where.top) : args.label.trim();
    if (args.label !== undefined) {
        const badLabel = labelProblem(args.label);
        if (badLabel) fail(badLabel.replace(/^--label/, "label"));
        if (!LABEL_RE.test(label)) fail(`label must look like "<project>: <task>", with at most 40 characters before the colon`);
    }
    if (args.afterFix !== undefined && (CONTROL_RE.test(args.afterFix) || !args.afterFix.trim())) {
        fail("afterFix must be one line of text");
    }
    if (args.base !== undefined) {
        const found = baseCommit(cwd, args.base);
        if (found.error) fail(found.error.replace(/^--base: /, "base "));
    }
    if (args.failOn !== undefined) {
        const level = committedFailOn(where.top, commit);
        if (REVIEW_LEVELS.indexOf(args.failOn) > REVIEW_LEVELS.indexOf(level)) {
            fail(`failOn ${args.failOn} is weaker than the committed review.failOn, ${level}: review.failOn of dotime.release.json as the `
                + `commit holds it, ${DEFAULT_FAIL_ON} when it gives none, is the level for this tool; give `
                + `${orList(REVIEW_LEVELS.slice(0, REVIEW_LEVELS.indexOf(level) + 1))}, or leave failOn out`);
        }
    }
    const words = reviewWords({
        label: args.label === undefined ? null : label, base: args.base, failOn: args.failOn, maxWait: args.maxWait, noSkip: args.noSkip,
        afterFix: args.afterFix?.trim(),
    });
    const request = { label, command: ["dotime-queue", ...words], cwd, queueArgs: words, kind: REVIEW_KIND, commit };
    const id = startJob(request, ctx, { ownWords: true });
    const lines = [
        `started job ${id}: "${label}", the project's own review command, on the commit of ${cwd}`,
        "it waits for a slot under the queue's rules; call queue_job with this jobId for its state and result",
    ];
    return result(lines, { jobId: id, state: "starting", label, command: request.command, cwd });
}

// The outcome of a review job by the exit code of `dotime-queue review`, which says it: a bad word or a missing
// review.command writes no journal line at all, and a result that cannot be trusted is given as 4 by the command.
const REVIEW_OUTCOMES = Object.freeze({
    [REVIEW_EXIT.notChecked]: "not-checked", [EXIT.refused]: "refused", [EXIT.gaveUp]: "gave-up", [EXIT.left]: "left",
    [EXIT.cancelled]: "cancelled", [USAGE_EXIT]: "bad-input", [EXIT.timedOut]: "timed-out", [EXIT.noStart]: "could-not-start",
});
// The words a journal line of a job that did not run to its end has, as run writes them, and lost, which the queue
// writes for a job whose queue process died: a review job whose line says one of them has that word, as a job of
// queue_run has, whatever code the review gave for it.
const JOURNAL_END_WORDS = Object.freeze(["stopped", "left", "timed-out", "cancelled", "could-not-start", "refused", "gave-up", "lost"]);
/** The outcome word of a finished review job, or null. row: the journal line of its queue process, or null. A line
 *  that says the job did not run to its end gives its own word (JOURNAL_END_WORDS), such as stopped for a job a
 *  signal ended, which `review` gives as exit 4 or another code, or lost for one whose queue process died. Exit 0 and 1 are also what a process gives that
 *  never got to the review, so they count only with that line: passed when it ran or was skipped with exit 0,
 *  findings when it ran with exit 1. The words are a closed list: passed, findings, those of REVIEW_OUTCOMES and
 *  those of JOURNAL_END_WORDS; any other end has none. */
export function reviewOutcome(exit, row = null) {
    if (JOURNAL_END_WORDS.includes(row?.outcome)) return row.outcome;
    if (exit === REVIEW_EXIT.pass) return row?.exit === 0 && (row.outcome === "ran" || row.outcome === "skipped") ? "passed" : null;
    if (exit === REVIEW_EXIT.fail) return row?.exit === 1 && row.outcome === "ran" ? "findings" : null;
    return Number.isInteger(exit) && Object.hasOwn(REVIEW_OUTCOMES, exit) ? REVIEW_OUTCOMES[exit] : null;
}

// The longest reason shown of a review that was not checked, as review.mjs keeps it in the journal.
const REVIEW_REASON_MAX = 300;
const REVIEW_VERDICTS = Object.freeze(["pass", "fail", "not-checked"]);
/** The review of a journal line as fields, each picked by name: the verdict, the review command's own word as
 *  commandVerdict where it differs, the counts by severity, the commit, base and fail-on level, and the reviewer and
 *  the reason when there is one. The journal is a file any process of this user can write, so nothing is passed on as
 *  it stands: a verdict or level that is none of a review's, and a commit or base that is no full hash, is null, a
 *  count that is no whole number is 0, and the two texts are cleaned to one line and cut again. line: the journal
 *  line the review is of, when its verdict is shown: a verdict pass on a line that is not exit 0 of a job that ran
 *  is then shown as review writes it now (see consistent), fail for exit 1 of a job that ran and not-checked for any
 *  other, with the pass as commandVerdict, so a line written before that rule never shows a pass it did not have. */
export function reviewFields(r, line = null) {
    const count = (n) => (Number.isInteger(n) && n >= 0 ? n : 0);
    const oneOf = (list, word) => (list.includes(word) ? word : null);
    const hash = (sha) => (isCommit(sha) ? sha : null);
    const reviewer = typeof r.reviewer === "string" ? cleanText(r.reviewer, TEXT_MAX.reviewer) : "";
    const reason = typeof r.reason === "string" ? cleanText(r.reason, REVIEW_REASON_MAX) : "";
    const given = oneOf(["pass", "fail"], r.commandVerdict);
    const fields = {
        verdict: oneOf(REVIEW_VERDICTS, r.verdict), ...(given ? { commandVerdict: given } : {}),
        critical: count(r.critical), high: count(r.high), medium: count(r.medium), low: count(r.low),
        commit: hash(r.commit), base: hash(r.base), failOn: oneOf(REVIEW_LEVELS, r.failOn),
        ...(reviewer ? { reviewer } : {}), ...(reason ? { reason } : {}),
    };
    return line ? consistent(fields, line.outcome === "ran" ? line.exit : null) : fields;
}
/** { from, to } when the review job was of another commit than the one queue_review was called on, or null: from is
 *  the commit the request keeps, to the other commit that the journal line ran on or its review names. The level
 *  checked against failOn, and the caller's question, were of the first. A request without a commit is judged as
 *  before. */
export function movedHead(request, row, reviewed) {
    if (!isCommit(request.commit)) return null;
    const to = [row?.head, reviewed?.commit].find((sha) => isCommit(sha) && sha !== request.commit);
    return to ? { from: request.commit, to } : null;
}

const countsText = (r) => `critical ${r.critical}, high ${r.high}, medium ${r.medium}, low ${r.low}`;
/** One clause on the review of a journal line, from reviewFields(): counts and names, never the text of a finding. */
export function reviewText(r) {
    const who = r.reviewer ? `, reviewer ${r.reviewer}` : "";
    const why = r.reason ? `, not checked: ${r.reason}` : "";
    const said = r.commandVerdict ? ` (the command said ${r.commandVerdict})` : "";
    return `review: verdict ${r.verdict ?? "unknown"}${said}, ${countsText(r)}, fail-on ${r.failOn ?? "unknown"}, `
        + `commit ${short(r.commit)}, base ${short(r.base)}${who}${why}`;
}
/** What a stamp of kind review says its review was of, from reviewFields(): the settings and the counts. */
export const stampReview = ({ failOn, base, commit, critical, high, medium, low }) => ({ failOn, base, commit, critical, high, medium, low });
export const stampReviewText = (r) => `review: fail-on ${r.failOn ?? "unknown"}, base ${short(r.base)}, ${countsText(r)}`;
/** What a review job that was refused is told: the way out, by the name the tool gives it. */
export const REVIEW_REFUSED_TEXT = "the review failed twice on unchanged code: change the code, or call queue_review again with afterFix, a note "
    + "on what was fixed";
