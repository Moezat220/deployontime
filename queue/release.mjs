// The `release` and `releases` commands. A release ships one commit, and only after its checks pass: the whole release
// is one queue job of kind release that holds one slot, and every step runs inside it (release-job.mjs). Here, before
// anything is queued: the words, dotime.release.json at the git top folder, a commit on HEAD, a clean tree, and the
// claim that no other release of the same repository runs. --dry-run prints the steps instead and runs nothing. Once
// the job has ended, a release that left no line of its own in the release log gets one here. A repository is named by
// the real path of its common git folder (repoKey), so a linked worktree is the same repository as its main one: they
// share one claim and one release log. A separate clone is another repository.
//
// The config file is read in release-config.mjs, the run limits and the --dry-run lines are in release-plan.mjs, and
// the claim in release-lock.mjs; this module keeps the two commands and the exit code once the job has ended.
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { flagError, labelProblem, opt, parseMaxWait, USAGE_EXIT } from "./args.mjs";
import { runWindowRows } from "./journal-window.mjs";
import { RELEASE_KIND } from "./kinds.mjs";
import { hasCommit, isTracked as gitTracks, repoKey as gitRepoKey } from "./git.mjs";
import { folderProject } from "./project.mjs";
import { hasSecret } from "./redact.mjs";
import { appendRelease, previousRelease, readReleases, releaseLines, releasesOf } from "./release-log.mjs";
import { reviewJobWords } from "./review-run.mjs";
import { committedReleaseConfig, CONFIG_FILE, readReleaseConfig, short } from "./release-config.mjs";
import { checkLabel, dryRunLines, releaseBudgetMin, stepLimit } from "./release-plan.mjs";
import { dropReleaseLock, holderWords, takeReleaseLock } from "./release-lock.mjs";

export { committedReleaseConfig, CONFIG_FILE, parseReleaseConfig, readReleaseConfig, VERIFY_TRY_SEC } from "./release-config.mjs";
export { afterDeployNeedMs, checkLabel, dryRunLines, releaseBudgetMin, stepLimit, verifyNeedMs } from "./release-plan.mjs";
export {
    dropReleaseLock, holderWords, releaseHolderGone, releaseLockHolder, stepEntry, stepGone, takeReleaseLock, updateReleaseLock,
} from "./release-lock.mjs";

/** The exit codes of a release, beside 0 for released and the queue's own 2, 75 and 130. */
export const RELEASE_EXIT = Object.freeze({ refused: 5, rolledBack: 6, notRestored: 7 });
const RUNNER = fileURLToPath(new URL("./release-job.mjs", import.meta.url));
const RELEASES_LIMIT = 20;

/** The words of `release`: { dryRun, cwd, label, maxWait } or { error }. */
export function parseReleaseArgs(args, settings) {
    const badFlag = flagError(args);
    if (badFlag) return { error: badFlag };
    const maxWait = parseMaxWait(args, settings.maxWaitMin);
    if (maxWait === null) return { error: "--max-wait wants a number of minutes, 0 or more; 0 means no limit" };
    const label = opt(args, "--label")?.trim() || null;
    // The same rule as `run --label`: a bad label is refused here, before any lock is taken or a line is written.
    const badLabel = label === null ? null : labelProblem(label);
    if (badLabel) return { error: badLabel };
    return { dryRun: args.includes("--dry-run"), cwd: opt(args, "--cwd") ?? null, label, maxWait };
}

/** Why a release with a review is refused when the commit of the previous release, the base of the review, is not
 *  in the repository: a shallow clone, or a history that was rewritten. */
export const missingBaseText = (sha) => `the commit of the previous release, ${short(sha)}, is not in this repository, `
    + "so the review has no base; fetch that commit and release again";

/** Runs `dotime-queue release <args>` and resolves with its exit code. ctx: { settings, files, tz }. deps: { say,
 *  print, cwd, gitState, repoTop, repoKey, isTracked, hasCommit, now, notify, run(args, ctx), wouldSkip(check, where)
 *  }: run is runCommand with its deps; wouldSkip tells --dry-run whether `run` would skip a check now; repoKey,
 *  isTracked and hasCommit default to the ones of git.mjs. */
export async function cmdRelease(args, ctx, deps) {
    const { settings, files } = ctx;
    const { say } = deps;
    const parsed = parseReleaseArgs(args, settings);
    if (parsed.error) {
        say(parsed.error);
        return USAGE_EXIT;
    }
    let cwd = parsed.cwd;
    if (cwd === null) {
        try { cwd = deps.cwd(); } catch {
            say("the current folder was removed; run release from a folder of the repository, or name one with --cwd <dir>");
            return USAGE_EXIT;
        }
    }
    const top = deps.repoTop(cwd);
    if (!top && parsed.dryRun) {
        say(`release: ${cwd} is not in a git repository; ${CONFIG_FILE} is read at its top folder`);
        return USAGE_EXIT;
    }
    if (!top) {
        say(`release: refused: exit ${RELEASE_EXIT.refused}; ${cwd} is not in a git repository; nothing was deployed`);
        return RELEASE_EXIT.refused;
    }
    const read = readReleaseConfig(top);
    if (read.error) {
        say(read.error);
        return USAGE_EXIT;
    }
    const { config } = read;
    const key = (deps.repoKey ?? gitRepoKey)(top) ?? top;
    const tracked = (deps.isTracked ?? gitTracks)(top, CONFIG_FILE);
    const project = folderProject(top);
    const commit = deps.gitState(top);
    const now = deps.now();
    // The window `run` reads, and no more; the rows are dropped before the release job is waited for.
    const learned = (what) => {
        const read = runWindowRows(files.journal, settings, { tz: ctx.tz, now, what, options: ctx.journalRead });
        if (read.warning) say(read.warning);
        return read;
    };
    const previous = previousRelease(readReleases(files.releases), key);
    if (parsed.dryRun) {
        const { rows, warning } = learned("no check is shown as skipped, and the run limits are learned from the lines read only");
        const deployLimit = stepLimit("deploy", config.deploy, { project, settings, rows, now }).killMin;
        const would = (check) => (hasSecret(check.command)
            ? { skip: false, why: "never skipped, its command has a hidden value" }
            : warning ? { skip: false, why: "the journal window could not be read whole" }
                : deps.wouldSkip({ label: checkLabel(project, check.label), command: check.command }, { top, commit, rows }));
        const wouldReview = () => {
            const { command, failOn } = config.review;
            if (previous?.commit && !(deps.hasCommit ?? hasCommit)(top, previous.commit)) return { refuse: missingBaseText(previous.commit) };
            if (hasSecret(command)) return { skip: false, why: "never skipped, its command has a hidden value" };
            if (warning) return { skip: false, why: "the journal window could not be read whole" };
            const words = reviewJobWords({ failOn, base: previous?.commit ?? null, command });
            return deps.wouldSkip({ label: `${project}: review`, command: words, kind: "review" }, { top, commit, rows });
        };
        for (const line of dryRunLines({ config, top, project, commit, previous, deployLimit, tracked }, would, wouldReview)) deps.print(line);
        return 0;
    }
    const id = randomBytes(8).toString("hex");
    const logEnd = (reason, outcome = "refused") => appendRelease({
        v: 1, event: "end", id, repo: key, top, project, commit: commit.head, previous: previous?.commit ?? null, outcome, reason,
        at: new Date(deps.now()).toISOString(),
    }, files.releases);
    const refuse = (reason) => {
        logEnd(reason);
        say(`release: refused: exit ${RELEASE_EXIT.refused}; ${reason}; nothing was deployed`);
        return RELEASE_EXIT.refused;
    };
    if (!commit.head) return refuse("there is no commit on HEAD");
    if (commit.clean !== true) return refuse("the working tree has uncommitted changes; commit or stash them first");
    if (!tracked) return refuse(`${CONFIG_FILE} is not tracked by git, so a change to it would not show in review; commit it first`);
    const committed = committedReleaseConfig(top, commit.head);
    if (committed.refused || committed.error) return refuse(committed.refused ?? committed.error);
    const lock = takeReleaseLock(files, key, { now, top });
    if (lock.held) return refuse(`another release of this repository is running: ${holderWords(lock.held, lock.claim)}`);
    const dropLock = () => dropReleaseLock(lock.file);
    process.on("exit", dropLock);
    try {
        const learnedRows = () => learned("the run limits are learned from the lines read only").rows;
        const budget = releaseBudgetMin(committed.config, { project, settings, rows: learnedRows(), now });
        const label = parsed.label ?? `${project}: release`;
        const runArgs = [
            "run", `--label=${label}`, `--kind=${RELEASE_KIND}`, `--max-wait=${parsed.maxWait}`, `--max-run=${budget}`, "--",
            process.execPath, RUNNER, `--top=${top}`, `--commit=${commit.head}`, `--id=${id}`, `--max-wait=${parsed.maxWait}`,
            `--max-run=${budget}`,
        ];
        const exit = await deps.run(runArgs, { ...ctx, cwd: top });
        return settleRelease({ id, key, project, exit, files, say, notify: deps.notify, logEnd });
    } finally {
        dropLock();
        process.off("exit", dropLock);
    }
}

/** The exit code of a release once its job has ended, from the release log: the job's end line there decides. A
 *  release with no line (the job gave up waiting, left the line, could not start or died before its first step) gets a
 *  refused line here; nothing was deployed. One with a started line and no end line, or whose job exited 0, 6 or 7
 *  (the exits of a release that deployed) with no end line of its own, as when the log could not be written, stays
 *  unknown: its deploy may have run, so that is said loudly and with a notice, and never "nothing was deployed". */
export function settleRelease({ id, key, project, exit, files, say, notify, logEnd }) {
    const own = releasesOf(readReleases(files.releases), key).find((r) => r.id === id);
    const codes = { released: 0, refused: RELEASE_EXIT.refused, "rolled-back": RELEASE_EXIT.rolledBack, "not-restored": RELEASE_EXIT.notRestored };
    if (own && own.outcome !== "unknown") return codes[own.outcome];
    const deployedExit = [0, RELEASE_EXIT.rolledBack, RELEASE_EXIT.notRestored].includes(exit);
    if (own?.startedAt || deployedExit) {
        const text = `outcome unknown: the release job${own?.commit ? ` of commit ${short(own.commit)}` : ""} ended with exit ${exit} `
            + "after its deploy began, and the release log has no line that says how the deploy ended; the live state may be broken: "
            + "look at it now";
        say(`release: NOT RESTORED: exit ${RELEASE_EXIT.notRestored}; ${text}`);
        logEnd(text, "unknown");
        try { notify(`${project}: release outcome unknown`, text); } catch { /* the exit code still says it */ }
        return RELEASE_EXIT.notRestored;
    }
    const why = { 75: "gave up waiting for a slot", 130: "left the line on a signal", 127: "the release job could not start" }[exit]
        ?? `the release job ended with exit ${exit} before its first step`;
    logEnd(why);
    say(`release: refused: exit ${[75, 130].includes(exit) ? exit : RELEASE_EXIT.refused}; ${why}; nothing was deployed`);
    return [75, 130].includes(exit) ? exit : RELEASE_EXIT.refused;
}

/** The words of `releases`: { cwd, limit } or { error }. */
export function parseReleasesArgs(args) {
    const badFlag = flagError(args);
    if (badFlag) return { error: badFlag };
    const text = opt(args, "--limit");
    if (text !== undefined && !/^[1-9]\d*$/.test(text)) return { error: "--limit: needs a whole number, 1 or more" };
    return { cwd: opt(args, "--cwd") ?? null, limit: text === undefined ? RELEASES_LIMIT : Number(text) };
}

/** `releases`: the releases of the repository, newest first. Exits 0, or 2 for bad words or a folder outside git. */
export function cmdReleases(args, { files, tz }, deps) {
    const parsed = parseReleasesArgs(args);
    if (parsed.error) {
        deps.say(parsed.error);
        return USAGE_EXIT;
    }
    let cwd = parsed.cwd;
    if (cwd === null) {
        try { cwd = deps.cwd(); } catch {
            deps.say("the current folder was removed; run releases from a folder of the repository, or name one with --cwd <dir>");
            return USAGE_EXIT;
        }
    }
    const top = deps.repoTop(cwd);
    if (!top) {
        deps.say(`releases: ${cwd} is not in a git repository`);
        return USAGE_EXIT;
    }
    const list = releasesOf(readReleases(files.releases), (deps.repoKey ?? gitRepoKey)(top) ?? top);
    for (const line of releaseLines(list, { limit: parsed.limit, tz, repo: top })) deps.print(line);
    return 0;
}
