// The `release` and `releases` commands. A release ships one commit, and only after its checks pass: the whole release
// is one queue job of kind release that holds one slot, and every step runs inside it (release-job.mjs). Here, before
// anything is queued: the words, dotime.release.json at the git top folder, a commit on HEAD, a clean tree, and the
// claim that no other release of the same repository runs. --dry-run prints the steps instead and runs nothing. Once
// the job has ended, a release that left no line of its own in the release log gets one here. A repository is named by
// the real path of its common git folder (repoKey), so a linked worktree is the same repository as its main one: they
// share one claim and one release log. A separate clone is another repository.
import { createHash, randomBytes } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { PRIVATE_DIR, PRIVATE_FILE } from "./statedir.mjs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { flagError, labelProblem, opt, parseMaxWait, USAGE_EXIT } from "./args.mjs";
import { readJson, tempName, writeJsonAtomic } from "./files.mjs";
import { runWindowRows } from "./journal-window.mjs";
import { cmdStem, kindOf, RELEASE_KIND } from "./kinds.mjs";
import { decideLimit, kindStats, stemStats } from "./limits.mjs";
import { claimHolder, freeBroken } from "./lost.mjs";
import { bootId, startMarks } from "./linux.mjs";
import { alive, sameProcess } from "./proctree.mjs";
import { git, hasCommit, isTracked as gitTracks, repoKey as gitRepoKey } from "./git.mjs";
import { folderProject } from "./project.mjs";
import { hasSecret, redactedCommand } from "./redact.mjs";
import { appendRelease, previousRelease, readReleases, releaseLines, releasesOf } from "./release-log.mjs";
import { DEFAULT_FAIL_ON as REVIEW_DEFAULT_FAIL_ON, LEVELS as REVIEW_LEVELS, reviewJobWords } from "./review-run.mjs";
import { DEFAULT_FAIL_ON, LEVELS } from "./security-scan.mjs";
import { groupAlive, OWNER, processGone } from "./slots.mjs";

/** The config file at the git top folder. It is tracked, so a change to it shows in review. */
export const CONFIG_FILE = "dotime.release.json";
/** The exit codes of a release, beside 0 for released and the queue's own 2, 75 and 130. */
export const RELEASE_EXIT = Object.freeze({ refused: 5, rolledBack: 6, notRestored: 7 });
/** How long one try of the verify command may run before it is stopped and counts as failed, unless
 *  verify.timeoutSec says otherwise (1 to 600). */
export const VERIFY_TRY_SEC = 60;
const RUNNER = fileURLToPath(new URL("./release-job.mjs", import.meta.url));
const TOP_KEYS = ["checks", "build", "deploy", "verify", "rollback", "security", "review"];
const LABEL_MAX = 100;
const RELEASES_LIMIT = 20;

const isPlain = (x) => !!x && typeof x === "object" && !Array.isArray(x);
const badWord = (w) => typeof w !== "string" || w === "" || w.includes("\0");
const short = (commit) => (commit ? String(commit).slice(0, 8) : "none");

/** The words of a command field, or the message naming the field. */
function argvError(value, field) {
    if (!Array.isArray(value) || !value.length || value.some(badWord)) {
        return `${field} needs a command as a list of words, such as ["npm", "test"], each a text that is not empty`;
    }
    return null;
}

/** dotime.release.json as text read into { config } with every default filled in, or { error } naming the field.
 *  config: { checks: [{ label, command }], build, deploy, verify: { command, tries, everySec, timeoutSec } | null, rollback,
 *  security: { failOn }, review?: { command, failOn } }; build and rollback are null when not set, and review is left
 *  out. */
export function parseReleaseConfig(text) {
    const fail = (why) => ({ error: `${CONFIG_FILE}: ${why}` });
    let raw;
    try { raw = JSON.parse(text); } catch { return fail("is not valid JSON"); }
    if (!isPlain(raw)) return fail("needs one JSON object");
    const unknown = Object.keys(raw).find((key) => !TOP_KEYS.includes(key));
    if (unknown) return fail(`${unknown} is not a known field; the fields are ${TOP_KEYS.join(", ")}`);
    if (raw.deploy === undefined) return fail("deploy is missing; it is the one field that is required");
    for (const field of ["deploy", "build", "rollback"]) {
        const why = raw[field] === undefined ? null : argvError(raw[field], field);
        if (why) return fail(why);
    }
    const checks = [];
    if (raw.checks !== undefined && !Array.isArray(raw.checks)) return fail("checks needs a list of { label, command }");
    for (const [i, check] of (raw.checks ?? []).entries()) {
        const field = `checks[${i}]`;
        if (!isPlain(check)) return fail(`${field} needs an object with label and command`);
        const extra = Object.keys(check).find((key) => !["label", "command"].includes(key));
        if (extra) return fail(`${field}.${extra} is not a known field; a check has label and command`);
        const label = typeof check.label === "string" ? check.label.trim() : "";
        if (!label || label.length > LABEL_MAX || /[\u0000-\u001f\u007f:]/.test(label)) {
            return fail(`${field}.label needs a short text with no colon, at most ${LABEL_MAX} characters`);
        }
        if (checks.some((c) => c.label === label)) return fail(`${field}.label "${label}" is given twice`);
        const why = argvError(check.command, `${field}.command`);
        if (why) return fail(why);
        checks.push({ label, command: check.command });
    }
    let verify = null;
    if (raw.verify !== undefined) {
        if (!isPlain(raw.verify)) return fail("verify needs an object with command, and tries, everySec and timeoutSec if wanted");
        const extra = Object.keys(raw.verify).find((key) => !["command", "tries", "everySec", "timeoutSec"].includes(key));
        if (extra) return fail(`verify.${extra} is not a known field; verify has command, tries, everySec and timeoutSec`);
        const why = argvError(raw.verify.command, "verify.command");
        if (why) return fail(why);
        const { tries = 3, everySec = 10, timeoutSec = VERIFY_TRY_SEC } = raw.verify;
        if (!Number.isInteger(tries) || tries < 1 || tries > 20) return fail("verify.tries needs a whole number from 1 to 20");
        if (!Number.isInteger(everySec) || everySec < 1 || everySec > 300) {
            return fail("verify.everySec needs a whole number of seconds from 1 to 300");
        }
        if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 600) {
            return fail("verify.timeoutSec needs a whole number of seconds from 1 to 600");
        }
        verify = { command: raw.verify.command, tries, everySec, timeoutSec };
    }
    let failOn = DEFAULT_FAIL_ON;
    if (raw.security !== undefined) {
        if (!isPlain(raw.security)) return fail("security needs an object, such as { \"failOn\": \"high\" }");
        const extra = Object.keys(raw.security).find((key) => key !== "failOn");
        if (extra) return fail(`security.${extra} is not a known field; security has failOn`);
        if (raw.security.failOn !== undefined && !LEVELS.includes(raw.security.failOn)) {
            return fail(`security.failOn needs one of ${LEVELS.join(", ")}`);
        }
        failOn = raw.security.failOn ?? DEFAULT_FAIL_ON;
    }
    let review = null;
    if (raw.review !== undefined) {
        if (!isPlain(raw.review)) return fail("review needs an object with command, and failOn if wanted");
        const extra = Object.keys(raw.review).find((key) => !["command", "failOn"].includes(key));
        if (extra) return fail(`review.${extra} is not a known field; review has command and failOn`);
        const why = argvError(raw.review.command, "review.command");
        if (why) return fail(why);
        if (raw.review.failOn !== undefined && !REVIEW_LEVELS.includes(raw.review.failOn)) {
            return fail(`review.failOn needs one of ${REVIEW_LEVELS.join(", ")}`);
        }
        review = { command: raw.review.command, failOn: raw.review.failOn ?? REVIEW_DEFAULT_FAIL_ON };
    }
    return {
        config: {
            checks, build: raw.build ?? null, deploy: raw.deploy, verify, rollback: raw.rollback ?? null, security: { failOn },
            ...(review ? { review } : {}),
        },
    };
}

/** Reads dotime.release.json at the top folder: { config } or { error }. */
export function readReleaseConfig(top) {
    let text;
    try { text = readFileSync(join(top, CONFIG_FILE), "utf8"); } catch (e) {
        return { error: e.code === "ENOENT" ? `${CONFIG_FILE}: not found at the git top folder ${top}` : `${CONFIG_FILE}: cannot be read (${e.code})` };
    }
    return parseReleaseConfig(text);
}

/** The release config as commit holds it: { config }, { error } for one that does not parse, or { refused } when the
 *  commit has no such file or the working file is not byte for byte the committed one. A release runs only what the
 *  commit holds, so an edit that a skip-worktree or assume-unchanged mark hides from git status is never run. */
export function committedReleaseConfig(top, commit) {
    const committed = git(top, ["cat-file", "blob", `${commit}:${CONFIG_FILE}`], { encoding: "buffer", maxBuffer: 4 * 1024 * 1024 });
    if (committed === null) return { refused: `${CONFIG_FILE} is not in commit ${short(commit)}; commit it first` };
    let working = null;
    try { working = readFileSync(join(top, CONFIG_FILE)); } catch { /* read as different */ }
    if (!working || !committed.equals(working)) {
        const why = `${CONFIG_FILE} differs from the one in commit ${short(commit)}; a release runs only the committed file`;
        return { refused: `${why}; commit or restore it first` };
    }
    return parseReleaseConfig(committed.toString("utf8"));
}

/** The full label of a check: "<project>: <label>", so its project is the repository's. */
export const checkLabel = (project, label) => `${project}: ${label}`;

/** The run limit `run` would give a job of this kind and command in this project, from the journal rows, as
 *  decideLimit() gives it. */
export function stepLimit(kind, argv, { project, settings, rows, now }) {
    const window = { project, now, windowDays: settings.limits.windowDays };
    const stats = kindStats(rows, { ...window, kind });
    const stem = stemStats(rows, { ...window, stem: cmdStem(redactedCommand(argv)) });
    return decideLimit({ maxRun: null, kind, stats, stem }, settings.limits);
}

/** The run limit of the release job, in whole minutes: the limits of all its steps added up, the deploy and the
 *  rollback with the deploy kind's, every try of verify twice (after the deploy and after a rollback), and 5 minutes
 *  more. So the queue never stops a release before its own steps do, which would cut a deploy off with no rollback. */
export function releaseBudgetMin(config, { project, settings, rows, now }) {
    const limit = (kind, argv) => stepLimit(kind, argv, { project, settings, rows, now }).killMin;
    let total = 5;
    for (const check of config.checks) {
        total += limit(kindOf(checkLabel(project, check.label), redactedCommand(check.command)), check.command);
    }
    total += limit("security", ["security"]);
    if (config.review) total += limit("review", config.review.command);
    if (config.build) total += limit("build", config.build);
    total += limit("deploy", config.deploy) * (config.rollback ? 2 : 1);
    if (config.verify) total += verifyNeedMs(config.verify) / 60_000;
    return Math.ceil(total);
}

/** The longest the verify tries after one deploy or rollback can take, in ms: every try at its time limit, with the
 *  wait after it. Counted twice for a release, once after the deploy and once after a rollback. */
export const verifyNeedMs = (verify) => 2 * verify.tries * (verify.timeoutSec + verify.everySec) * 1000;

/** The run time the deploy and what may follow it can take at most, in ms: the deploy, the rollback when set, and the
 *  verify tries twice (verifyNeedMs). The release job refuses to deploy with less than this left of its run limit. */
export const afterDeployNeedMs = (config, deployLimitMs) =>
    deployLimitMs * (config.rollback ? 2 : 1) + (config.verify ? verifyNeedMs(config.verify) : 0);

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

// The claim that only one release of a repository runs at a time: one file per repository (its repoKey) in
// release-locks/, made with a hard link, which only one process can win, and naming the `release` process that holds
// it. The release job adds itself (job) and the process group of the step it runs (step), so the claim stays held
// while any of the three lives: a deploy or a rollback left running by a `release` process that died still holds it,
// and so does one left running by a release job that died, since its `release` process then only marks itself as left.
// A file whose holders are all gone is freed through the same claim as the slot of a cut-off run (lost.mjs), so two
// releases that find it at the same moment cannot both take it, and neither removes the file of a newer holder.
const lockFile = (dir, key) => join(dir, `${createHash("sha256").update(key).digest("hex").slice(0, 16)}.json`);

/** True when the step a claim names ({ pid, pgid, born, ticks?, boot? }: its group leader and that leader's start
 *  marks) has ended. While the leader's pid lives it decides: the same process by its start marks (sameProcess) holds
 *  the claim, a process that was given the pid later does not, so a reused group number never blocks a release. Once
 *  the leader has ended, a group with that number that still has a member is the step's own: the system never gives a
 *  new process the number of a group that still has members. A step kept on another boot is gone. A step without a
 *  start time (pid and born) is gone, since nothing could tell it from a stranger. */
export function stepGone(step, { hasGroup = groupAlive, readBoot = bootId, same = sameProcess, isAlive = alive } = {}) {
    const pid = step?.pid;
    if (!Number.isInteger(pid) || pid <= 1 || step.pgid !== pid || !Number.isFinite(step.born)) return true;
    const here = readBoot();
    if (typeof step.boot === "string" && step.boot && typeof here === "string" && here && here !== step.boot) return true;
    if (isAlive(pid)) return !same(pid, step.born, { ticks: step.ticks, boot: step.boot });
    return !hasGroup(step.pgid);
}

/** The identity of a step the release job has just started as the leader of its own process group, as the claim keeps
 *  it: { pid, pgid, born, ticks?, boot?, name, command, at }. command is the name of the program, never its words. */
export function stepEntry(child, name, argv, { now = Date.now(), marks = startMarks } = {}) {
    return { pid: child.pid, pgid: child.pid, born: now, ...marks(child.pid), name, command: basename(String(argv[0])), at: now };
}

/** True when every holder a claim names is gone: the `release` process, the release job (job) and the step it runs
 *  (step). Each process is judged by processGone(), with its start marks, and the step by stepGone(). */
export function releaseHolderGone(entry, { gone = processGone, groupGone = stepGone } = {}) {
    if (!entry?.left && !gone(entry)) return false;
    if (entry.job && !gone(entry.job)) return false;
    return !entry.step || groupGone(entry.step);
}

/** The holders of a claim that still live, as words for a refusal, such as "the release process pid 120, its deploy
 *  step pid 140 (node)"; the file of the claim is named too, so a claim that is stuck can be found. */
export function holderWords(entry, file, { gone = processGone, groupGone = stepGone } = {}) {
    const live = [];
    if (entry?.pid !== undefined && !entry.left && !gone(entry)) live.push(`the release process pid ${entry.pid}`);
    if (entry?.job && !gone(entry.job)) live.push(`its release job pid ${entry.job.pid}`);
    if (entry?.step && !groupGone(entry.step)) {
        live.push(`its ${entry.step.name ?? "running"} step pid ${entry.step.pid ?? entry.step.pgid}${entry.step.command ? ` (${entry.step.command})` : ""}`);
    }
    return `${live.length ? live.join(", ") : `pid ${entry?.pid ?? "unknown"}`}; the claim is ${file}`;
}

/** Takes the release claim of a repository: { file } when this process holds it now, or { held, claim } with the entry
 *  of the live holder and the path of its file. dirs: { releaseLocks, lost }. key: the repoKey. gone(entry) tells whether the holders have ended. */
export function takeReleaseLock(dirs, key, { now = Date.now(), gone = releaseHolderGone, owner = OWNER, top = key } = {}) {
    mkdirSync(dirs.releaseLocks, { recursive: true, mode: PRIVATE_DIR });
    const file = lockFile(dirs.releaseLocks, key);
    let held = null;
    for (let tries = 0; tries < 3; tries++) {
        const temp = `${tempName(file)}-${randomBytes(4).toString("hex")}`;
        writeFileSync(temp, JSON.stringify({ ...owner, at: now, repo: key, top }), { mode: PRIVATE_FILE });
        try {
            linkSync(temp, file);
            return { file };
        } catch { /* another release holds it, or held it */ } finally { rmSync(temp, { force: true }); }
        held = readJson(file);
        if (!held) {
            freeBroken(file, dirs.lost, now);
            continue;
        }
        if (!gone(held)) return { held, claim: file };
        const won = claimHolder(file, held, dirs.lost);
        if (won) rmSync(won.claim, { force: true });
    }
    return { held: held ?? {}, claim: file };
}

/** The entry of the process that holds the release claim of a repository (its repoKey), or null. */
export const releaseLockHolder = (dirs, key) => readJson(lockFile(dirs.releaseLocks, key));

/** Adds fields to the release claim of a repository, or with a value of null removes them, while the claim is still
 *  the one of the `release` process holder ({ pid, born }); the file is replaced whole, so a reader never meets half of
 *  it. Returns whether it was written. Never throws. */
export function updateReleaseLock(dirs, key, holder, fields) {
    const file = lockFile(dirs.releaseLocks, key);
    const entry = readJson(file);
    if (!entry || entry.pid !== holder?.pid || entry.born !== holder?.born) return false;
    const next = { ...entry };
    for (const [name, value] of Object.entries(fields)) {
        if (value === null) delete next[name];
        else next[name] = value;
    }
    try {
        writeJsonAtomic(file, next);
        return true;
    } catch { return false; }
}

/** Lets go of the release claim, but only while this process holds it. While the release job or the step it started
 *  still lives (a job that died mid-deploy leaves its relay and the deploy running), the file stays and this process
 *  only marks itself as left, so the claim is held by them alone and the next release frees it through
 *  releaseHolderGone() once they have ended. Otherwise the file is removed. The mark is written while this process
 *  still lives, so no other release can free the file in between. Never throws. */
export function dropReleaseLock(file, pid = process.pid, { gone = processGone, groupGone = stepGone } = {}) {
    const entry = file ? readJson(file) : null;
    if (entry?.pid !== pid) return;
    const others = (entry.job && !gone(entry.job)) || (entry.step && !groupGone(entry.step));
    if (!others) return void rmSync(file, { force: true });
    if (entry.left) return;
    try { writeJsonAtomic(file, { ...entry, left: true }); } catch { /* the holders it names still decide */ }
}

/** Why a release with a review is refused when the commit of the previous release, the base of the review, is not
 *  in the repository: a shallow clone, or a history that was rewritten. */
export const missingBaseText = (sha) => `the commit of the previous release, ${short(sha)}, is not in this repository, `
    + "so the review has no base; fetch that commit and release again";

/** The lines of --dry-run: the commit, the previous release and each step with its redacted command, and for each check
 *  and the review whether `run` would skip it now. would(check) answers that for a check, and wouldReview() for the
 *  review, as { skip, why }, or as { refuse } with the reason when the review step would refuse the release. */
export function dryRunLines(
    { config, top, project, commit, previous, deployLimit, tracked = true }, would, wouldReview = () => ({ skip: false, why: "" }),
) {
    const lines = [];
    const tree = !commit.head ? "no commit on HEAD: the release would be refused"
        : commit.clean !== true ? "uncommitted changes: the release would be refused" : "clean";
    lines.push(`release: dry run, nothing is run; repository ${top}, commit ${short(commit.head)}, tree ${tree}`);
    if (!tracked) lines.push(`release: ${CONFIG_FILE} is not tracked by git: the release would be refused; commit it first`);
    lines.push(previous ? `release: previous release ${short(previous.commit)}, the one a rollback goes back to`
        : "release: previous release none: a failed deploy cannot be rolled back and ends not-restored");
    let n = 0;
    for (const check of config.checks) {
        const label = checkLabel(project, check.label);
        const { skip, why } = would(check);
        lines.push(`release: ${++n}. check "${label}": ${skip ? `would be skipped, ${why}` : `would run${why ? `, ${why}` : ""}`}; `
            + `command ${redactedCommand(check.command)}`);
    }
    lines.push(`release: ${++n}. security: runs fresh on this commit, the full check, fail-on ${config.security.failOn}; never skipped`);
    if (config.review) {
        const { skip, why, refuse } = wouldReview();
        const what = refuse ? `would be refused: ${refuse}` : skip ? `would be skipped, ${why}` : `would run${why ? `, ${why}` : ""}`;
        lines.push(`release: ${++n}. review: ${what}; `
            + `base ${short(previous?.commit)}, fail-on ${config.review.failOn}; command ${redactedCommand(config.review.command)}`);
    }
    if (config.build) lines.push(`release: ${++n}. build: would run, never skipped; command ${redactedCommand(config.build)}`);
    lines.push(`release: ${++n}. clean tree again: a step that changed the tree refuses the release before the deploy`);
    lines.push(`release: ${++n}. deploy: run limit ${deployLimit} min; command ${redactedCommand(config.deploy)}`);
    if (config.verify) {
        const { tries, everySec, timeoutSec } = config.verify;
        lines.push(`release: ${++n}. verify: up to ${tries} tries, ${everySec} s apart, each stopped after ${timeoutSec} s; `
            + `command ${redactedCommand(config.verify.command)}`);
    }
    lines.push(config.rollback
        ? `release: ${++n}. rollback, only after a failed deploy or verify and with a previous release: command ${redactedCommand(config.rollback)}`
        : `release: ${++n}. rollback: none set; a failed deploy or verify ends not-restored`);
    return lines;
}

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
