// The `review` command: one queue job, kind review, that runs the project's own review command through
// review-run.mjs. It goes through runCommand like any `run`, so it takes a slot, passes the health gate, runs under a
// run limit, gets one journal line, gives a pass stamp and is skipped on one by `run`'s strict rule. Before it is
// queued, the words, the folder, the commit on HEAD, --base and the command are checked here: the words after `--`,
// else review.command of dotime.release.json as HEAD holds it, never the working copy. The job starts at the git top
// folder of the reviewed repository, wherever `review` or `release --cwd` was started, and is handed the commit that
// was read here (ctx.commit when a release names its own), which it compares with HEAD. Two fresh private folders are
// made under the state folder, one for the verdict file the command writes and one for the job's summary; once the
// job has ended, the summary's counts go into the journal line as `review`, with the reason class review for a
// failing review and not-checked for one that could not be trusted, and both folders are removed, also after a run
// limit, a cancel or a signal. An exit 1 without the job's own summary saying 1 (a crash, a signal) is given as 4.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { flagError, labelProblem, opt, parseMaxWait, USAGE_EXIT } from "./args.mjs";
import { readJson } from "./files.mjs";
import { git, repoTopOrWhy } from "./git.mjs";
import { folderProject } from "./project.mjs";
import { CONFIG_FILE, parseReleaseConfig } from "./release.mjs";
import {
    DEFAULT_FAIL_ON, HEAD_ENV, LEVELS, OUT_ENV, REVIEW_EXIT, reviewJobWords, SUMMARY_ENV, SUMMARY_FILE,
} from "./review-run.mjs";
import { baseCommit } from "./security.mjs";
import { PRIVATE_DIR } from "./statedir.mjs";

export const REVIEW_KIND = "review";
/** The folder under the state folder that holds the private folders of the reviews that run now. */
export const REVIEW_DIR = "review";

/** The label of a review job that was given none: "<project>: review". */
export const reviewLabel = (cwd) => `${folderProject(cwd)}: ${REVIEW_KIND}`;

/** Reads the words of `review`: { label, base, failOn (null when not given), maxWait, noSkip, command (null when not
 *  given) }, or { error }. settings.maxWaitMin is the wait limit without --max-wait. */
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
    return {
        label, base: opt(args, "--base") ?? null, failOn, maxWait, noSkip: args.slice(0, cut < 0 ? args.length : cut).includes("--no-skip"),
        command: cut < 0 ? null : args.slice(cut + 1),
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

/** The summary review-run.mjs wrote, with only the known fields let through, or null. */
export function readSummary(dir) {
    const raw = readJson(join(dir, SUMMARY_FILE));
    const r = raw?.review;
    if (!r || typeof r !== "object" || !Object.values(REVIEW_EXIT).includes(raw.exit)) return null;
    if (!["pass", "fail", "not-checked"].includes(r.verdict)) return null;
    const count = (n) => (Number.isInteger(n) && n >= 0 ? n : 0);
    const text = (t, max) => (typeof t === "string" ? t.slice(0, max) : null);
    return {
        exit: raw.exit,
        review: {
            verdict: r.verdict, critical: count(r.critical), high: count(r.high), medium: count(r.medium), low: count(r.low),
            commit: text(r.commit, 64), base: text(r.base, 64), failOn: LEVELS.includes(r.failOn) ? r.failOn : null,
            ...(text(r.reviewer, 100) ? { reviewer: text(r.reviewer, 100) } : {}),
            ...(text(r.reason, 300) ? { reason: text(r.reason, 300) } : {}),
        },
    };
}

/** The fields a review job adds to its journal line: review from the summary and, for a run that ended by itself with
 *  the job's own code, the reason: review for a failing review, not-checked for one that could not be trusted. */
export function journalFields(summary, { exit, outcome }) {
    if (!summary) return {};
    const own = outcome === "ran" && exit === summary.exit;
    const reason = own && exit === REVIEW_EXIT.fail ? { class: "review" }
        : own && exit === REVIEW_EXIT.notChecked ? { class: "not-checked" } : null;
    return { review: summary.review, ...(reason ? { reason } : {}) };
}

/** The exit code of `review` for the code the job ended with: a 1 that is not the job's own is 4, not checked. */
export function reviewExit(exit, summary, say = () => {}) {
    if (exit !== REVIEW_EXIT.fail || summary?.exit === exit) return exit;
    say(`review: not checked: exit ${REVIEW_EXIT.notChecked}; the review job did not finish`);
    return REVIEW_EXIT.notChecked;
}

/** Runs `dotime-queue review <args>` and resolves with its exit code. ctx: as for runCommand, with cwd, and with
 *  commit when the caller (a release) names the commit that must be on HEAD. deps: { say,
 *  cwd, run(args, ctx) } where run is runCommand with its deps. Bad words, a folder outside git, no commit on HEAD, a
 *  bad --base and no command exit 2 before anything is queued or journalled. */
export async function cmdReview(args, ctx, deps) {
    const parsed = parseReviewArgs(args, ctx.settings);
    if (parsed.error) {
        deps.say(parsed.error);
        return USAGE_EXIT;
    }
    let cwd = ctx.cwd;
    if (cwd === undefined) {
        try { cwd = deps.cwd(); } catch {
            deps.say("the current folder was removed; run review from a folder of the repository");
            return USAGE_EXIT;
        }
    }
    const where = repoTopOrWhy(cwd);
    if (where.slow) {
        deps.say("review: not checked: git did not answer within 10 s; run it again when the computer is less busy");
        return REVIEW_EXIT.notChecked;
    }
    const top = where.top;
    if (!top) {
        deps.say("review: this folder is not in a git repository; run it in a checkout");
        return USAGE_EXIT;
    }
    const head = git(top, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])?.trim();
    if (!head) {
        deps.say("review: there is no commit on HEAD to review; commit first");
        return USAGE_EXIT;
    }
    let base = null;
    if (parsed.base !== null) {
        const found = baseCommit(cwd, parsed.base);
        if (found.error) {
            deps.say(found.error);
            return USAGE_EXIT;
        }
        base = found.sha;
    }
    let { command, failOn } = parsed;
    if (command === null) {
        const read = committedReview(top, head);
        if (read.error) {
            deps.say(read.error);
            return USAGE_EXIT;
        }
        if (!read.review) {
            deps.say(`review: no review command: give one after --, or set review.command in ${CONFIG_FILE} and commit it`);
            return USAGE_EXIT;
        }
        command = read.review.command;
        failOn ??= read.review.failOn;
    }
    failOn ??= DEFAULT_FAIL_ON;
    const label = parsed.label ?? reviewLabel(top);
    const runArgs = [
        "run", `--label=${label}`, `--max-wait=${parsed.maxWait}`, ...(parsed.noSkip ? ["--no-skip"] : []), "--",
        ...reviewJobWords({ failOn, base, command }),
    ];
    const parent = join(ctx.files.home, REVIEW_DIR);
    mkdirSync(parent, { recursive: true, mode: PRIVATE_DIR });
    // mkdtemp makes each folder readable by this user only.
    const out = mkdtempSync(join(parent, "verdict-"));
    const summaryDir = mkdtempSync(join(parent, "summary-"));
    const drop = () => {
        rmSync(out, { recursive: true, force: true });
        rmSync(summaryDir, { recursive: true, force: true });
    };
    process.on("exit", drop);
    try {
        const endFields = (end) => journalFields(readSummary(summaryDir), end);
        const jobEnv = { [OUT_ENV]: out, [SUMMARY_ENV]: summaryDir, [HEAD_ENV]: ctx.commit ?? head };
        // runIn: the job starts at the top folder, not in the folder this process happens to be in.
        const exit = await deps.run(runArgs, { ...ctx, cwd: top, runIn: top, ownKind: REVIEW_KIND, jobEnv, endFields });
        return reviewExit(exit, readSummary(summaryDir), deps.say);
    } finally {
        drop();
        process.off("exit", drop);
    }
}
