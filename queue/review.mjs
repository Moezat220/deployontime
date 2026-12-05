// The `review` command: one queue job, kind review, that runs the project's own review command through
// review-run.mjs. It goes through runCommand like any `run`, so it takes a slot, passes the health gate, runs under a
// run limit, gets one journal line, gives a pass stamp and is skipped on one by `run`'s strict rule. Before it is
// queued, the words, the folder, the commit on HEAD, --base and the command are checked here: the words after `--`,
// else review.command of dotime.release.json as HEAD holds it, never the working copy. The job starts at the git top
// folder of the reviewed repository, wherever `review` or `release --cwd` was started, and is handed the commit that
// was read here (ctx.commit when a release names its own), which it compares with HEAD. A private folder for the
// verdict file the command writes is made under the state folder, and the job is told where to put its summary: a
// folder that is not there yet, under a name the command is never given. Once the job has ended, the summary's
// counts go into the journal line as `review`, with the reason class review for a failing review and not-checked for
// one that could not be trusted, and both folders are removed, also after a run limit, a cancel or a signal; folders
// that a `review` process left behind when it was killed are removed by the next review, and so are those an earlier
// version named without a pid once they are more than a day old. A result counts only with
// the job's own summary: a job that ended with 0, 1 or 4 without one that says the same, for the same commit as the
// journal line, is journalled and given as 4, not checked, so it is no pass, no stamp and no failure of the code. A
// command with a hidden value (see redact.mjs) is never skipped, and its pass is no stamp. With --json, cmdReview prints
// one JSON line with the result on stdout at the end (review-json.mjs), and the job prints its own lines on stderr.
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { flagError, labelProblem, opt, parseMaxWait, USAGE_EXIT } from "./args.mjs";
import { readOwnFile } from "./files.mjs";
import { git, repoTopOrWhy } from "./git.mjs";
import { REVIEW_KIND } from "./kinds.mjs";
import { alive } from "./proctree.mjs";
import { folderProject } from "./project.mjs";
import { CONFIG_FILE, parseReleaseConfig } from "./release.mjs";
import { printResult } from "./review-json.mjs";
import {
    cleanText, DEFAULT_FAIL_ON, exitVerdict, HEAD_ENV, isCommit, JSON_ENV, LEVELS, OUT_ENV, REVIEW_EXIT, reviewJobWords, short, SUMMARY_ENV,
    SUMMARY_FILE, TEXT_MAX, VERDICT_FILE } from "./review-run.mjs";
import { baseCommit } from "./security.mjs";
import { PRIVATE_DIR } from "./statedir.mjs";

export { REVIEW_KIND };
/** The folder under the state folder that holds the private folders of the reviews that run now. */
export const REVIEW_DIR = "review";
/** The most that is read of a summary, and the longest reason kept from it, in characters. */
const SUMMARY_MAX_BYTES = 64 * 1024;
const REASON_MAX = 300;
/** The words a review command can give as its verdict, which a summary keeps as commandVerdict. */
const COMMAND_VERDICTS = Object.freeze(["pass", "fail"]);

/** The label of a review job that was given none: "<project>: review". */
export const reviewLabel = (cwd) => `${folderProject(cwd)}: ${REVIEW_KIND}`;

/** Reads the words of `review`: { label, base, failOn (null when not given), maxWait, noSkip, json (only when given,
 *  true), afterFix (the note, or null), command (null when not given) }, or { error }. settings.maxWaitMin is the wait limit without --max-wait. */
export function parseReviewArgs(args, settings) {
    const badFlag = flagError(args);
    if (badFlag) return { error: badFlag };
    const failOn = opt(args, "--fail-on") ?? null;
    if (failOn !== null && !LEVELS.includes(failOn)) return { error: `--fail-on wants one of ${LEVELS.join(", ")}` };
    const maxWait = parseMaxWait(args, settings.maxWaitMin);
    if (maxWait === null) return { error: "--max-wait wants a number of minutes, 0 or more; 0 means no limit" };
    const label = opt(args, "--label")?.trim() || null;
    const badLabel = label === null ? null : labelProblem(label);
    if (badLabel) return { error: badLabel };
    const cut = args.indexOf("--");
    if (cut >= 0 && cut === args.length - 1) return { error: "review: no command after --; give the review command's words after it" };
    const flags = args.slice(0, cut < 0 ? args.length : cut);
    return {
        label, base: opt(args, "--base") ?? null, failOn, maxWait, noSkip: flags.includes("--no-skip"), ...(flags.includes("--json") ? { json: true } : {}),
        afterFix: opt(args, "--after-fix")?.trim() || null, command: cut < 0 ? null : args.slice(cut + 1),
    };
}

/** review of dotime.release.json as commit holds it: { review } with { command, failOn }, { review: null } when the
 *  file or the field is not there, or { error } for a file that does not parse. */
export function committedReview(top, commit, gitRun = git) {
    const text = gitRun(top, ["cat-file", "blob", `${commit}:${CONFIG_FILE}`], { maxBuffer: 4 * 1024 * 1024 });
    if (text === null) return { review: null };
    const parsed = parseReleaseConfig(text);
    return parsed.error ? { error: parsed.error } : { review: parsed.config.review };
}

/** The summary review-run.mjs wrote, with only the known fields let through, or null. It is read only as a regular
 *  file of this user (a link is never followed); a count that is no whole number is 0, a commit or base that is no
 *  full hash is null, and the reviewer and the reason are cleaned and cut like every text of a verdict. */
export function readSummary(dir) {
    const read = readOwnFile(join(dir, SUMMARY_FILE), SUMMARY_MAX_BYTES);
    let raw = null;
    try { raw = read.problem ? null : JSON.parse(read.text); } catch { return null; }
    const r = raw?.review;
    if (!r || typeof r !== "object" || !Object.values(REVIEW_EXIT).includes(raw.exit)) return null;
    if (!["pass", "fail", "not-checked"].includes(r.verdict)) return null;
    const count = (n) => (Number.isInteger(n) && n >= 0 ? n : 0);
    const text = (t, max) => (typeof t === "string" ? cleanText(t, max) : "");
    return {
        exit: raw.exit,
        review: {
            verdict: r.verdict,
            ...(COMMAND_VERDICTS.includes(r.commandVerdict) ? { commandVerdict: r.commandVerdict } : {}),
            critical: count(r.critical), high: count(r.high), medium: count(r.medium), low: count(r.low),
            commit: isCommit(r.commit) ? r.commit : null, base: isCommit(r.base) ? r.base : null, failOn: LEVELS.includes(r.failOn) ? r.failOn : null,
            ...(text(r.reviewer, TEXT_MAX.reviewer) ? { reviewer: text(r.reviewer, TEXT_MAX.reviewer) } : {}),
            ...(text(r.reason, REASON_MAX) ? { reason: text(r.reason, REASON_MAX) } : {}),
        },
    };
}

/** What a review job that ended adds to its journal line. summary: from readSummary(); { exit, outcome, head }: how
 *  the job ended and the commit the line names; facts: { commit, base, failOn } as the job was started. A job that
 *  was stopped, or ended with a code that is none of a review's, adds the summary's review at most. A job that ran
 *  and ended with 0, 1 or 4 is the review's own result only when its summary says the same code and, for 0 and 1,
 *  names the commit it was started for, which must be the commit of the line: then review is the summary's, with the
 *  reason class review for 1 and not-checked for 4. Anything else gives exit 4 (the code the line then gets, see
 *  runJob), the class not-checked and a review that says why, so it never stamps and never counts as a failure. The
 *  review never says verdict pass on a line that is not exit 0 of a job that ran (see consistent). */
export function journalFields(summary, end, facts) {
    const fields = ownJournalFields(summary, end, facts);
    return fields.review ? { ...fields, review: consistent(fields.review, end.outcome === "ran" ? fields.exit ?? end.exit : null) } : fields;
}

/** The review of a journal line whose exit is lineExit (null for a job that did not run to its end): a verdict pass
 *  on a line that is not exit 0 becomes fail for exit 1 and not-checked for any other, and the command's pass is
 *  kept as commandVerdict. Only a pass is turned: a verdict fail or not-checked stays as it is, whatever the line's
 *  exit. The same rule is used when a line is written here and when queue_job reads one. */
export function consistent(review, lineExit) {
    if (review.verdict !== "pass" || lineExit === REVIEW_EXIT.pass) return review;
    const { verdict, commandVerdict, ...rest } = review;
    return { verdict: exitVerdict(lineExit), commandVerdict: commandVerdict ?? verdict, ...rest };
}

function ownJournalFields(summary, { exit, outcome, head }, facts) {
    if (outcome !== "ran" || !Object.values(REVIEW_EXIT).includes(exit)) return summary ? { review: summary.review } : {};
    const notChecked = { reason: { class: "not-checked" } };
    const turned = (reason) => untrustedFields(reason, facts);
    if (!summary || summary.exit !== exit) return turned(`the review job ended with exit ${exit} and left no result of its own`);
    if (exit === REVIEW_EXIT.notChecked) return { review: summary.review, ...notChecked };
    if (summary.review.commit !== facts.commit) {
        return turned(`the review job reviewed commit ${short(summary.review.commit)}, not ${short(facts.commit)}`);
    }
    if (head !== facts.commit) return turned(`the journal line is for commit ${short(head)}, the review for ${short(facts.commit)}`);
    return { review: summary.review, ...(exit === REVIEW_EXIT.fail ? { reason: { class: "review" } } : {}) };
}

/** The fields of a review whose result cannot be trusted: exit 4, the class not-checked and a review that says why,
 *  with no counts. facts: { commit, base, failOn } as the job was started. */
export function untrustedFields(reason, facts) {
    return {
        exit: REVIEW_EXIT.notChecked, reason: { class: "not-checked" },
        review: {
            verdict: "not-checked", critical: 0, high: 0, medium: 0, low: 0, commit: facts.commit, base: facts.base ?? null, failOn: facts.failOn, reason,
        },
    };
}

/** The exit code of `review` for the code the job ended with: a 1 that is not the job's own is 4, not checked. */
export function reviewExit(exit, summary, say = () => {}) {
    if (exit !== REVIEW_EXIT.fail || summary?.exit === exit) return exit;
    say(`review: not checked: exit ${REVIEW_EXIT.notChecked}; the review job did not finish`);
    return REVIEW_EXIT.notChecked;
}

/** How old a folder without a pid in its name must be, in ms, before a review removes it. */
const UNNAMED_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Removes the folders in `parent` that a review left behind: those named for a `review` process that is gone, as
 *  after a KILL, and those an earlier version named without a pid (verdict-<random>, summary-<random>) once their own
 *  time, of the entry itself and never of what a link names, is more than a day before now (ms). A folder of a
 *  process that lives is left, and so is one whose pid another process has by now, until that one ends; a folder
 *  that cannot be removed is left for the next review. */
export function dropStale(parent, isAlive = alive, now = Date.now()) {
    let names = [];
    try { names = readdirSync(parent); } catch { return; }
    for (const name of names) {
        const named = /^(?:verdict|summary)-(\d+)-/.exec(name);
        if (named) {
            const pid = Number(named[1]);
            if (!Number.isInteger(pid) || pid < 2 || isAlive(pid)) continue;
        } else {
            if (!/^(?:verdict|summary)-[^-]+$/.test(name)) continue;
            let time;
            try { time = lstatSync(join(parent, name)).mtimeMs; } catch { continue; }
            if (!(now - time > UNNAMED_MAX_AGE_MS)) continue;
        }
        try { rmSync(join(parent, name), { recursive: true, force: true }); } catch { /* left for the next review */ }
    }
}

/** Runs `dotime-queue review <args>` and resolves with its exit code. ctx: as for runCommand, with cwd, and with
 *  commit when the caller (a release) names the commit that must be on HEAD. deps: { say, out, cwd, run(args, ctx),
 *  readSummary } where run is runCommand with its deps, out prints the JSON line of --json (review-json.mjs) and
 *  readSummary, for tests, stands in for readSummary(). A summary that cannot be worked out at all, because reading or
 *  judging it throws, fails closed: the review is not checked, exit 4, as for a summary that is missing. Bad words, a
 *  folder outside git, no commit on HEAD, a bad --base and no command exit 2 before anything is queued or journalled. */
export async function cmdReview(args, ctx, deps) {
    const parsed = parseReviewArgs(args, ctx.settings);
    if (parsed.error) {
        deps.say(parsed.error);
        return USAGE_EXIT;
    }
    const seen = { commit: ctx.commit ?? null, base: parsed.base, label: parsed.label, verdictPath: null, ended: false, review: null };
    const exit = await reviewParsed(parsed, ctx, deps, seen);
    if (parsed.json) printResult(exit, seen, deps.out);
    return exit;
}

/** cmdReview once its words were read; it fills in seen what the JSON line names (see review-json.mjs). */
async function reviewParsed(parsed, ctx, deps, seen) {
    const refuse = (text) => {
        deps.say(text);
        return USAGE_EXIT;
    };
    let cwd = ctx.cwd;
    if (cwd === undefined) {
        try { cwd = deps.cwd(); } catch { return refuse("the current folder was removed; run review from a folder of the repository"); }
    }
    const where = repoTopOrWhy(cwd);
    if (where.slow) {
        deps.say("review: not checked: git did not answer within 10 s; run it again when the computer is less busy");
        return REVIEW_EXIT.notChecked;
    }
    const top = where.top;
    if (!top) return refuse("review: this folder is not in a git repository; run it in a checkout");
    const head = git(top, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])?.trim();
    if (!head) return refuse("review: there is no commit on HEAD to review; commit first");
    let base = null;
    if (parsed.base !== null) {
        const found = baseCommit(cwd, parsed.base);
        if (found.error) return refuse(found.error);
        base = found.sha;
    }
    let { command, failOn } = parsed;
    if (command === null) {
        const read = committedReview(top, head);
        if (read.error) return refuse(read.error);
        if (!read.review) return refuse(`review: no review command: give one after --, or set review.command in ${CONFIG_FILE} and commit it`);
        command = read.review.command;
        failOn ??= read.review.failOn;
    }
    failOn ??= DEFAULT_FAIL_ON;
    const label = parsed.label ?? reviewLabel(top);
    const runArgs = [
        "run", `--label=${label}`, `--max-wait=${parsed.maxWait}`, ...(parsed.noSkip ? ["--no-skip"] : []),
        ...(parsed.afterFix ? [`--after-fix=${parsed.afterFix}`] : []), "--",
        ...reviewJobWords({ failOn, base, command }),
    ];
    const facts = { commit: ctx.commit ?? head, base, failOn };
    const { out, summaryDir, drop } = privateFolders(ctx.files.home, deps.say);
    Object.assign(seen, { label, commit: facts.commit, verdictPath: join(out, VERDICT_FILE) });
    process.on("exit", drop);
    try {
        let untrusted = null;
        const read = () => (deps.readSummary ?? readSummary)(summaryDir);
        const endFields = (end) => {
            let fields;
            try { fields = journalFields(read(), end, facts); } catch {
                // Fail closed: a result that cannot be worked out is never the pass the job's exit code may claim.
                fields = end.outcome === "ran" ? untrustedFields("the result of the review job could not be worked out", facts) : {};
            }
            if (fields.exit !== undefined) untrusted = fields.review.reason;
            Object.assign(seen, { ended: true, review: fields.review ?? null });
            return fields;
        };
        const jobEnv = { [OUT_ENV]: out, [SUMMARY_ENV]: summaryDir, [HEAD_ENV]: facts.commit, [JSON_ENV]: parsed.json ? "1" : "0" };
        // cwd: the job starts at the top folder, not in the folder this process happens to be in, since run starts a
        // job in the folder it is handed. redact: a command with a hidden value is never skipped, as for a step of a
        // release.
        const exit = await deps.run(runArgs, { ...ctx, cwd: top, redact: true, ownKind: REVIEW_KIND, jobEnv, endFields });
        if (untrusted) {
            deps.say(`review: not checked: exit ${REVIEW_EXIT.notChecked}; ${untrusted}`);
            return REVIEW_EXIT.notChecked;
        }
        let summary = null;
        try { summary = read(); } catch { /* no summary: a 1 is then given as not checked */ }
        return reviewExit(exit, summary, deps.say);
    } finally {
        drop();
        process.off("exit", drop);
    }
}

/** The private folders of one review under the state folder home, { out, summaryDir, drop() }, see cmdReview. */
function privateFolders(home, say) {
    const parent = join(home, REVIEW_DIR);
    mkdirSync(parent, { recursive: true, mode: PRIVATE_DIR });
    dropStale(parent);
    // Both names hold this process's pid, so a later review can tell folders that were left behind. mkdtemp makes the
    // verdict folder readable by this user only.
    const out = mkdtempSync(join(parent, `verdict-${process.pid}-`));
    const summaryDir = join(parent, `summary-${process.pid}-${randomBytes(16).toString("hex")}`);
    let noticed = false;
    // The command may leave anything in its folder, also something that cannot be removed: the result stands.
    const drop = () => {
        for (const dir of [out, summaryDir]) {
            try { rmSync(dir, { recursive: true, force: true }); } catch (e) {
                if (!noticed) say(`review: notice: the private folder ${dir} could not be removed (${e.code ?? "error"}); remove it by hand`);
                noticed = true;
            }
        }
    };
    return { out, summaryDir, drop };
}
