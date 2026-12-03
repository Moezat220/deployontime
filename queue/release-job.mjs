// The job of `release`: it runs inside the one slot the release job holds and takes every step there, in this order.
// The checks, the security scan, the review when one is set and the build are nested runs (see nested.mjs), so they
// take no slot of their own, and each check and the review is skipped only by `run`'s own strict rule. The deploy,
// the verify tries and the rollback run directly here, not through the line, the repeated-failure stop, the wait
// limit or the skip rule, each under a run limit of its own. A `started` line goes to the release log before the
// deploy and an `end` line once the outcome is known; a release whose `started` line cannot be written deploys
// nothing. The job adds itself and the process group of the
// step it runs to the release claim, so the claim stays held while a step it started lives. When the `release`
// process that started it has died and the job is told to stop, the stop is not passed on to the deploy, which is left
// to finish; the job writes an `unknown` end line and sends a notice before it ends, since the step it leaves behind
// may still change the live state. A stop that arrives while the `release` process lives stops the deploy. Every
// direct step writes through step-relay.mjs, so a step left to finish never dies of a pipe nobody reads.
//
// The direct steps are run in release-step.mjs, the words and result rules of security and review are in
// release-checks.mjs, and the real deps in release-job-deps.mjs; this module keeps the order of the steps and main().
import { opt, USAGE_EXIT } from "./args.mjs";
import { repoKey } from "./git.mjs";
import { folderProject } from "./project.mjs";
import { redactedCommand } from "./redact.mjs";
import { previousRelease } from "./release-log.mjs";
import {
    afterDeployNeedMs, checkLabel, committedReleaseConfig, missingBaseText, RELEASE_EXIT, releaseLockHolder, stepLimit,
    updateReleaseLock,
} from "./release.mjs";
import { runWindowRows } from "./journal-window.mjs";
import { SCAN_EXIT } from "./security-scan.mjs";
import { isMainModule, loadSettings, paths, timeZone } from "./settings.mjs";
import { privateState } from "./statedir.mjs";
import { BORN, OWNER } from "./slots.mjs";
import { MINUTE } from "./units.mjs";
import { reviewLine, reviewRefusal } from "./release-checks.mjs";
import { dropRepoVars, dropVerifyVars, ownRelease, outsideReleaseText, realReleaseDeps, say } from "./release-job-deps.mjs";
import { goneAt, minutes, stepFailure, stopWatch, verifyLoop } from "./release-step.mjs";

export { releaseReviewWords, releaseSecurityWords, reviewLine, reviewRefusal } from "./release-checks.mjs";
export { outsideReleaseText, ownRelease, realReleaseDeps, say } from "./release-job-deps.mjs";
export { releaseGone, runDirect, stepFailure, stepWatch, stopWatch } from "./release-step.mjs";

const short = (commit) => (commit ? String(commit).slice(0, 8) : "none");
const iso = (ms) => new Date(ms).toISOString();

/** Takes the steps of a release and resolves with its exit code: 0 released, 5 refused (nothing was deployed), 6 rolled
 *  back (the previous release is live again), 7 not restored. plan: { top, key, commit, id, project, config,
 *  deployLimitMs, deadline }: key is the repoKey (top when not given), deadline the time (ms) the job's run limit ends,
 *  or null. deps: { say, now, gitState(top), log: { rows(), append(row) }, check({ label, command, kind }) and
 *  security({ failOn, label }), review({ command, failOn, base, label, commit }) and build({ label, command, kind }), each
 *  resolving with an exit code ({ exit, summary } for security, and for review with ran as well: false for a review
 *  skipped on its stamp), commitKnown(sha), which says whether the repository holds a commit, spawnStep(argv, { env,
 *  limitMs, forward, name }), sleep(ms), stopped(), notify(title, message),
 *  and for a job whose `release` process may die: onStop(fn) (see stopWatch), orphaned() and exit(code) }. */
export async function runRelease(plan, deps) {
    // Set by releaseSteps() to the handler that knows how far the release got.
    let onOrphan = () => {};
    const unwatch = deps.onStop?.((signal, stop) => onOrphan(signal, stop)) ?? (() => {});
    try {
        return await releaseSteps(plan, deps, (fn) => { onOrphan = fn; });
    } finally {
        unwatch();
    }
}

async function releaseSteps(plan, deps, setOrphanStop) {
    const { top, commit, id, project, config } = plan;
    const key = plan.key ?? top;
    const { say } = deps;
    const previous = previousRelease(deps.log.rows(), key);
    const base = { v: 1, id, repo: key, top, project, commit };
    let ended = false, started = false, phase = "checks";
    // One end line per release: a later one would only repeat or contradict the first.
    const end = (outcome, reason, more = {}) => {
        if (ended) return true;
        ended = true;
        return deps.log.append({ ...base, event: "end", outcome, reason, ...more, at: iso(deps.now()) });
    };
    const refuse = (reason) => {
        end("refused", reason, { previous: previous?.commit ?? null });
        say(`release: refused: exit ${RELEASE_EXIT.refused}; ${reason}; nothing was deployed`);
        return RELEASE_EXIT.refused;
    };
    const stoppedBefore = () => (deps.stopped() ? `stopped by ${deps.stopped()} before the deploy` : null);
    const treeProblem = (when) => {
        const now = deps.gitState(top);
        if (now.head !== commit) return `HEAD is at ${short(now.head)} ${when}, not at ${short(commit)}`;
        return now.clean === true ? null : `the working tree has uncommitted changes ${when}`;
    };
    setOrphanStop((signal, stop) => {
        if (ended || !goneAt(stop, deps.orphaned)) return;
        if (!started) {
            refuse(`the release process ended and the job was stopped by ${signal} during the ${phase}`);
            deps.exit?.(RELEASE_EXIT.refused);
            return;
        }
        const reason = `the release process ended and the job was stopped by ${signal} during the ${phase}; `
            + `what the ${phase} did is not known; a step it was running is left to finish and is not stopped`;
        end("unknown", reason);
        const text = `commit ${short(commit)}: outcome unknown: ${reason}; the live state may be broken: look at it now`;
        say(`release: NOT RESTORED: exit ${RELEASE_EXIT.notRestored}; ${text}`);
        try { deps.notify(`${project}: release outcome unknown`, text); } catch { /* the line in the log still says it */ }
        deps.exit?.(RELEASE_EXIT.notRestored);
    });
    const atStart = treeProblem("now that the release starts") ?? stoppedBefore();
    if (atStart) return refuse(atStart);
    say(`release: commit ${short(commit)} of ${top}; previous release ${short(previous?.commit)}`);
    const used = [];
    for (const check of config.checks) {
        const label = checkLabel(project, check.label);
        say(`release: check "${label}": ${redactedCommand(check.command)}`);
        const exit = await deps.check({ label, command: check.command });
        const stop = stoppedBefore();
        if (stop) return refuse(stop);
        if (exit !== 0) return refuse(`check "${label}" exited ${exit}`);
        used.push(check.label);
    }
    const { failOn } = config.security;
    phase = "security check";
    say(`release: security: the full check on this commit, fail-on ${failOn}`);
    const scan = await deps.security({ failOn, label: `${project}: release security` });
    const stopScan = stoppedBefore();
    if (stopScan) return refuse(stopScan);
    if (scan.exit === SCAN_EXIT.findings) return refuse(`security found something at or above ${failOn} (exit 1)`);
    if (scan.exit === SCAN_EXIT.notChecked) return refuse("security could not run every check (exit 4); not checked is never a pass");
    if (scan.exit !== 0) return refuse(`security exited ${scan.exit}`);
    let reviewed = null;
    if (config.review) {
        phase = "review";
        const { command, failOn: reviewFailOn } = config.review;
        const reviewBase = previous?.commit ?? null;
        // Without its base the review would be turned away as bad words; the release says what is missing instead.
        if (reviewBase && deps.commitKnown?.(reviewBase) === false) return refuse(missingBaseText(reviewBase));
        say(`release: review: base ${short(reviewBase)}, fail-on ${reviewFailOn}; ${redactedCommand(command)}`);
        reviewed = await deps.review({ command, failOn: reviewFailOn, base: reviewBase, label: `${project}: review`, commit });
        const stopReview = stoppedBefore();
        if (stopReview) return refuse(stopReview);
        const why = reviewRefusal(reviewed, reviewFailOn, commit);
        if (why) return refuse(why);
    }
    if (config.build) {
        phase = "build";
        say(`release: build: ${redactedCommand(config.build)}`);
        const exit = await deps.build({ label: `${project}: release build`, command: config.build, kind: "build" });
        const stop = stoppedBefore();
        if (stop) return refuse(stop);
        if (exit !== 0) return refuse(`build exited ${exit}`);
    }
    const changed = treeProblem("after the checks and the build");
    if (changed) return refuse(`${changed}; a step must not change tracked files, and its output must be ignored by git`);
    const commands = {
        deploy: redactedCommand(config.deploy),
        ...(config.build ? { build: redactedCommand(config.build) } : {}),
        ...(config.verify ? { verify: redactedCommand(config.verify.command) } : {}),
        ...(config.rollback ? { rollback: redactedCommand(config.rollback) } : {}),
    };
    if (Number.isFinite(plan.deadline)) {
        const left = plan.deadline - deps.now(), need = afterDeployNeedMs(config, plan.deployLimitMs);
        if (left < need) {
            return refuse(`only ${minutes(Math.max(0, left))} min of the release job's run limit is left, and the deploy, `
                + `the rollback and verify may need ${minutes(need)} min; run the release again`);
        }
    }
    const checkCommands = config.checks.filter((c) => used.includes(c.label))
        .map((c) => ({ label: c.label, command: redactedCommand(c.command) }));
    const startedLine = {
        ...base, event: "started", previous: previous?.commit ?? null, checks: used, checkCommands, security: scan.summary ?? null,
        ...(config.review ? { review: reviewLine(reviewed) } : {}), commands, at: iso(deps.now()),
    };
    if (!deps.log.append(startedLine)) {
        return refuse("the started line could not be written to the release log, so a release that died during the deploy "
            + "could not be told from one that never began");
    }
    started = true;
    // The last moment before anything is deployed: a stop received by now refuses the release.
    const lastStop = stoppedBefore();
    if (lastStop) return refuse(lastStop);
    const env = { DOTIME_RELEASE_COMMIT: commit, DOTIME_PREVIOUS_RELEASE: previous?.commit ?? "" };
    phase = "deploy";
    say(`release: deploy: ${commands.deploy}`);
    const deployed = await deps.spawnStep(config.deploy, { env, limitMs: plan.deployLimitMs, forward: true, name: "deploy" });
    let failure = stepFailure("deploy", deployed);
    let verified = null;
    if (!failure && config.verify) {
        phase = "verify after the deploy";
        verified = await verifyLoop(config.verify, deps, env, "deploy", commit);
        if (!verified.ok) failure = `verify failed ${verified.tries} times after the deploy`;
    }
    if (!failure) {
        end("released", null, verified ? { verifyTries: verified.tries } : { verify: "none" });
        say(`release: released: commit ${short(commit)} is live${verified ? `, verified on try ${verified.tries}` : ""}`);
        return 0;
    }
    const notRestored = (reason) => {
        end("not-restored", reason);
        const text = `commit ${short(commit)}: ${reason}; the live state may be broken: look at it now`;
        say(`release: NOT RESTORED: exit ${RELEASE_EXIT.notRestored}; ${text}`);
        try { deps.notify(`${project}: release not restored`, text); } catch { /* the exit code still says it */ }
        return RELEASE_EXIT.notRestored;
    };
    say(`release: failed: ${failure}`);
    if (!config.rollback) return notRestored(`${failure}; no rollback is set`);
    if (!previous) return notRestored(`${failure}; there is no earlier release to roll back to`);
    phase = "rollback";
    say(`release: rollback to ${short(previous.commit)}: ${commands.rollback}`);
    const back = await deps.spawnStep(config.rollback, { env, limitMs: plan.deployLimitMs, name: "rollback" });
    const backFailure = stepFailure("rollback", back);
    if (backFailure) return notRestored(`${failure}; ${backFailure}`);
    if (config.verify) {
        phase = "verify after the rollback";
        const again = await verifyLoop(config.verify, deps, env, "rollback", previous.commit);
        if (!again.ok) return notRestored(`${failure}; the rollback ran, but verify failed ${again.tries} times after it`);
    }
    end("rolled-back", failure);
    say(`release: rolled back: exit ${RELEASE_EXIT.rolledBack}; ${failure}; commit ${short(previous.commit)} is live again`);
    return RELEASE_EXIT.rolledBack;
}

async function main(args = process.argv.slice(2)) {
    if (privateState(paths().home).foreign) return 1;
    const settings = loadSettings();
    const files = paths();
    const tz = timeZone();
    const top = opt(args, "--top"), commit = opt(args, "--commit"), id = opt(args, "--id");
    const maxWait = Number(opt(args, "--max-wait") ?? settings.maxWaitMin);
    const maxRun = opt(args, "--max-run") === undefined ? null : Number(opt(args, "--max-run"));
    if (!top || !/^[0-9a-f]{40,64}$/.test(commit ?? "") || !/^[0-9a-f]{16}$/.test(id ?? "") || !Number.isFinite(maxWait)
        || (maxRun !== null && !(maxRun > 0))) {
        say("release job: started with words it does not understand; start a release with dotime-queue release");
        return USAGE_EXIT;
    }
    const key = repoKey(top) ?? top;
    const own = ownRelease(files, key);
    if (!own.inside) {
        say(outsideReleaseText(own.listed));
        return USAGE_EXIT;
    }
    // The config the commit holds, never the working file, which a skip-worktree mark can hide an edit of.
    const read = committedReleaseConfig(top, commit);
    if (read.refused) {
        say(`release job: refused: ${read.refused}`);
        return RELEASE_EXIT.refused;
    }
    if (read.error) {
        say(read.error);
        return USAGE_EXIT;
    }
    const project = folderProject(top);
    // The window `run` reads, and no more; the rows are not kept while the steps run.
    const deployLimitMs = deployLimitOf(read.config, { project, settings, files, tz, say }) * MINUTE;
    const outer = releaseLockHolder(files, key);
    updateReleaseLock(files, key, outer, { job: OWNER });
    // The queue's run limit of this job counts from about when this process began.
    const deadline = maxRun === null ? null : BORN + maxRun * MINUTE;
    const watch = stopWatch(process);
    dropVerifyVars(process.env);
    dropRepoVars(process.env);
    try {
        const plan = { top, key, commit, id, project, config: read.config, deployLimitMs, deadline };
        return await runRelease(plan, realReleaseDeps({ settings, files, tz, top, key, maxWait, outer }, watch));
    } finally {
        watch.drop();
    }
}

/** The run limit of the deploy step in minutes, learned from the window of the journal `run` reads; a window that
 *  could not be read whole is said through say, and the limit is learned from the lines read. */
function deployLimitOf(config, { project, settings, files, tz, say }) {
    const now = Date.now();
    const read = runWindowRows(files.journal, settings, { tz, now, what: "the run limits are learned from the lines read only" });
    if (read.warning) say(read.warning);
    return stepLimit("deploy", config.deploy, { project, settings, rows: read.rows, now }).killMin;
}

if (isMainModule(import.meta.url)) process.exit(await main());
