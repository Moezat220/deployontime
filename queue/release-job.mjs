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
import { spawn as spawnProcess } from "node:child_process";
import { opt, USAGE_EXIT } from "./args.mjs";
import { runDeps } from "./cli.mjs";
import { gitState as readGitState, hasCommit, REPO_LOCATION_ENV, repoKey } from "./git.mjs";
import { NO_SKIP_MARKER, parentJob } from "./nested.mjs";
import { notify as sendNotice } from "./notify.mjs";
import { probeProcessTree } from "./probes.mjs";
import { ancestors, zombie } from "./proctree.mjs";
import { psRows } from "./ps.mjs";
import { folderProject } from "./project.mjs";
import { printable, redactedCommand } from "./redact.mjs";
import { appendRelease, previousRelease, readReleases } from "./release-log.mjs";
import {
    afterDeployNeedMs, checkLabel, committedReleaseConfig, missingBaseText, RELEASE_EXIT, releaseLockHolder, stepEntry, stepLimit,
    updateReleaseLock,
} from "./release.mjs";
import { runWindowRows } from "./journal-window.mjs";
import { runCommand } from "./run.mjs";
import { cmdReview } from "./review.mjs";
import { REVIEW_EXIT } from "./review-run.mjs";
import { cmdSecurity } from "./security.mjs";
import { SCAN_EXIT } from "./security-scan.mjs";
import { isMainModule, loadSettings, paths, timeZone } from "./settings.mjs";
import { privateState } from "./statedir.mjs";
import { BORN, OWNER, processGone, snapshot } from "./slots.mjs";
import { RELAY_NO_START, relayWords } from "./step-relay.mjs";
import { MINUTE } from "./units.mjs";

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
const short = (commit) => (commit ? String(commit).slice(0, 8) : "none");
const iso = (ms) => new Date(ms).toISOString();
const minutes = (ms) => Math.round((ms / MINUTE) * 10) / 10;

/** How a direct step ended, as a few words, or null when it exited 0. ran: from runDirect(). */
export function stepFailure(name, ran) {
    if (ran.startFailed) return `${name} could not start: ${ran.startFailed}`;
    if (ran.timedOut) {
        const limit = ran.limitSec !== undefined && ran.limitSec < 60 ? `${ran.limitSec} s` : `${ran.limitMin} min`;
        return `${name} was cut off at its run limit of ${limit}`;
    }
    if (ran.stopped) return `${name} was stopped by ${ran.stopped}`;
    if (ran.signal) return `${name} ended by ${ran.signal}`;
    return ran.code === 0 ? null : `${name} exited ${ran.code}`;
}

/** Runs the words directly, in a process group of their own, and resolves with { code, signal, timedOut, stopped,
 *  startFailed, limitMin, limitSec }. After limitMs the group gets TERM, and KILL graceMs later. With watch, a stop
 *  signal that the release job receives is passed on the same way and named in stopped, and a stop that was received
 *  already starts nothing at all. onSpawn(child) is called once the child is started. stdin is closed, so a step can
 *  never wait for input. With relay ({ holder, checkMs }), the step runs through step-relay.mjs, which leads its group
 *  and keeps its output flowing once the `release` process (holder) is gone, so a step left to finish never dies of a
 *  broken pipe. */
export function runDirect(argv, { cwd, env, limitMs, graceMs, watch = null, onSpawn = null, relay = null }, spawn = spawnProcess) {
    return new Promise((resolve) => {
        const limitMin = minutes(limitMs), limitSec = Math.round(limitMs / 1000);
        const already = watch?.stopped?.() ?? null;
        if (already) {
            resolve({ code: null, signal: null, timedOut: false, stopped: already, limitMin, limitSec });
            return;
        }
        let child;
        try {
            const words = relay ? relayWords(argv, relay) : argv;
            const stdio = ["ignore", "inherit", "inherit", ...(relay ? ["pipe"] : [])];
            child = spawn(words[0], words.slice(1), { cwd, env, stdio, detached: true });
        } catch (e) {
            resolve({ startFailed: e.message, limitMin, limitSec });
            return;
        }
        try { onSpawn?.(child); } catch { /* the step runs all the same */ }
        let timedOut = false, stopped = null, done = false, killer = null;
        const group = (signal) => {
            try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch { /* gone */ } }
        };
        const stop = () => {
            group("SIGTERM");
            killer ??= setTimeout(() => group("SIGKILL"), graceMs);
        };
        const timer = setTimeout(() => { timedOut = true; stop(); }, Math.min(limitMs, 2 ** 31 - 1));
        const unwatch = watch?.onStop((signal) => { stopped ??= signal; stop(); }) ?? (() => {});
        const finish = (result) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (killer) clearTimeout(killer);
            unwatch();
            resolve({ ...result, limitMin, limitSec });
        };
        // The relay names on descriptor 3 a step it could not start.
        let notStarted = "";
        child.stdio?.[3]?.on("data", (chunk) => { notStarted += chunk; });
        child.on("error", (e) => finish({ startFailed: e.message }));
        child.on(relay ? "close" : "exit", (code, signal) => {
            // A step that was cut off may have left processes in its group behind.
            if (timedOut || stopped) group("SIGKILL");
            if (relay && code === RELAY_NO_START && notStarted.trim()) finish({ startFailed: notStarted.trim() });
            else finish({ code, signal, timedOut, stopped });
        });
    });
}

/** Watches the stop signals for the whole release: stopped() names the first one, or gives null; onStop(fn) calls fn
 *  on each and returns a function that ends that; drop() removes the handlers. fn gets the signal and an object made
 *  for this one signal and handed to every fn of it, which goneAt() keeps the answer of the reading in. */
export function stopWatch(signals = process) {
    let first = null;
    const subscribers = new Set();
    const handler = (signal) => {
        first ??= signal;
        const stop = {};
        for (const fn of [...subscribers]) fn(signal, stop);
    };
    for (const signal of STOP_SIGNALS) signals.on(signal, handler);
    return {
        stopped: () => first,
        onStop(fn) {
            subscribers.add(fn);
            return () => subscribers.delete(fn);
        },
        drop: () => { for (const signal of STOP_SIGNALS) signals.off(signal, handler); },
    };
}

/** The watch a direct step is given (see runDirect): the stops of watch, but only those that arrive while the
 *  `release` process lives. A stop that arrives once it has died (orphaned() is true) is the queue clearing up after
 *  it, not a person's choice: a deploy stopped halfway is the worst state the live target can be left in, so the step
 *  is left to finish, and the claim stays held while it runs. */
export function stepWatch(watch, orphaned) {
    return {
        stopped: () => (orphaned() ? null : watch.stopped()),
        onStop: (fn) => watch.onStop((signal, stop) => { if (!goneAt(stop, orphaned)) fn(signal); }),
    };
}

/** Whether the `release` process is gone, for one stop signal: stop is the object stopWatch() made for it. The first
 *  handler of that signal reads orphaned() and the others get the same answer, so the release job and the step it runs
 *  never act on two answers for one signal: the job's "not gone" and then the step's "gone" would leave the deploy
 *  running and no end line written. Without stop, it reads anew. */
const goneAt = (stop, orphaned) => (stop ? (stop.gone ??= !!orphaned?.()) : !!orphaned?.());

/** Whether the `release` process is gone, from up to three readings: gone() (processGone() of its claim entry), then
 *  zombie() (it has died and its parent has not reaped it yet), then gone() once more. A process only goes from alive
 *  to dead and not reaped to reaped, so gone at the third reading means it was reaped between the first two, which
 *  would each have said no. A reading that already said gone ends it. */
export function releaseGone({ gone, zombie }) {
    return gone() || zombie() || gone();
}

/** The two variables only verify is given. */
const VERIFY_VARS = ["DOTIME_VERIFY_COMMIT", "DOTIME_VERIFY_AFTER"];

/** Takes the verify variables out of env. The release job does this to its own environment before any step, which
 *  every step inherits: ones it was started with (an exported shell variable, or a release started from inside the
 *  verify of another) would otherwise reach the checks, the deploy and the rollback, and tell verify the wrong commit. */
function dropVerifyVars(env) {
    for (const name of VERIFY_VARS) delete env[name];
    return env;
}

/** Takes the variables that name a repository to git (REPO_LOCATION_ENV) out of env. The release job does this to its
 *  own environment before any step: ones it was started with, as inside a git hook of another repository, would
 *  otherwise make the git commands of a check, the build, the deploy, verify or the rollback read that repository in
 *  place of the released one. Only a release does this: the job of a plain run gets its environment as it is. */
function dropRepoVars(env) {
    for (const name of REPO_LOCATION_ENV) delete env[name];
    return env;
}

/** Runs verify up to its tries, everySec apart: { ok, tries }, ok at the first exit 0. after is "deploy" or
 *  "rollback", and expected the commit that should be live by then: verify alone gets both, as DOTIME_VERIFY_AFTER and
 *  DOTIME_VERIFY_COMMIT, since after a rollback the commit to find is the previous release, not the release commit. */
async function verifyLoop(verify, deps, env, after, expected) {
    const when = `after the ${after}`;
    const verifyEnv = { ...env, DOTIME_VERIFY_COMMIT: expected, DOTIME_VERIFY_AFTER: after };
    for (let n = 1; n <= verify.tries; n++) {
        const limitMs = verify.timeoutSec * 1000;
        const ran = await deps.spawnStep(verify.command, { env: verifyEnv, limitMs, name: "verify" });
        const failed = stepFailure("verify", ran);
        if (!failed) {
            deps.say(`release: verify ${when}: passed on try ${n} of ${verify.tries}`);
            return { ok: true, tries: n };
        }
        deps.say(`release: verify ${when}: try ${n} of ${verify.tries} failed, ${failed}`);
        if (n < verify.tries) await deps.sleep(verify.everySec * 1000);
    }
    return { ok: false, tries: verify.tries };
}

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

/** Why the review step refuses the release, or null when it passed. reviewed: { exit, summary, ran }, where ran is
 *  false only for a review that was skipped on its pass stamp; commit: the commit of the release. A review that ran
 *  must have left a summary, and for this commit: else it is not checked, whatever its exit code. */
export function reviewRefusal({ exit, summary, ran }, failOn, commit) {
    if (exit === 0 && ran === false) return null;
    if (exit === 0 && !summary) return "review ran and left no result that could be read; not checked is never a pass";
    if (exit === 0 && summary.commit !== commit) {
        return `review was of commit ${short(summary.commit)}, not of ${short(commit)}, the commit of this release; not checked is never a pass`;
    }
    if (exit === 0) return null;
    if (exit === REVIEW_EXIT.fail) return `review found a problem (exit 1): verdict fail, or a finding at or above ${failOn}`;
    if (exit === REVIEW_EXIT.notChecked) {
        const reason = summary?.reason ? `: ${summary.reason}` : "";
        return `review was not checked (exit 4)${reason}; not checked is never a pass`;
    }
    if (exit === 3) {
        return "review was refused (exit 3): it failed twice on unchanged code; change the code, or run "
            + 'dotime-queue review --after-fix "<note>" and release again';
    }
    return `review exited ${exit}`;
}

/** The review on the started line: the verdict and the four counts, or for a review skipped on its pass stamp (ran
 *  is false), verdict pass and skipped. A review that ran and left no summary is not checked; reviewRefusal() has
 *  refused the release before a line is written for it. */
export function reviewLine(reviewed) {
    const r = reviewed?.summary;
    if (!r) return reviewed?.ran === false ? { verdict: "pass", skipped: true } : { verdict: "not-checked" };
    return { verdict: r.verdict, critical: r.critical, high: r.high, medium: r.medium, low: r.low };
}

/** The words of the release's security step: always the full check, so never --base, which would skip the
 *  dependencies when no lockfile changed. */
export const releaseSecurityWords = ({ failOn, label, maxWait }) =>
    ["security", `--fail-on=${failOn}`, `--label=${label}`, `--max-wait=${maxWait}`];

/** The words of the release's review step: the committed command after `--`, so it is the one the commit holds, and
 *  the previous release as the base when there is one. */
export const releaseReviewWords = ({ command, failOn, base, label, maxWait }) =>
    ["review", `--fail-on=${failOn}`, `--label=${label}`, `--max-wait=${maxWait}`, ...(base ? [`--base=${base}`] : []), "--", ...command];

/** A line of the release job on stderr. It goes through printable(): a check label, a command or a reason may hold
 *  another program's words, whose control characters must not reach the terminal. */
export const say = (text) => process.stderr.write(`dotime-queue: ${printable(text)}\n`);

/** The real deps of a release job. ctx: { settings, files, tz, top, key, maxWait, outer }: outer is the claim entry of
 *  the `release` process that started the job, or null. */
export function realReleaseDeps({ settings, files, tz, top, key = top, maxWait, outer = null }, watch) {
    // Once the `release` process is found gone it stays gone, so the job and the step it runs answer alike. A `release`
    // process that died and that its parent has not reaped yet is a zombie, which processGone() still finds: the queue's
    // stop comes as soon as it has died, so a zombie counts as gone, or that stop would reach the deploy. Its parent may
    // reap it while it is read, which releaseGone() reads it once more for.
    let left = false;
    const orphaned = () => (left ||= !!outer && releaseGone({ gone: () => processGone(outer), zombie: () => zombie(outer.pid) }));
    // The steps nested in the release are skipped by their own rule only: the release job is of a kind that is never
    // skipped, which would otherwise hand every step DOTIME_NO_SKIP.
    const env = { ...process.env };
    delete env[NO_SKIP_MARKER];
    const nested = { ...runDeps({ settings, files }), env };
    const ctx = { settings, files, tz, cwd: top, redact: true };
    const step = ({ label, command, kind }) => runCommand(
        ["run", `--label=${label}`, ...(kind ? [`--kind=${kind}`] : []), `--max-wait=${maxWait}`, "--", ...command], ctx, nested,
    );
    return {
        say,
        now: Date.now,
        gitState: readGitState,
        log: { rows: () => readReleases(files.releases), append: (row) => appendRelease(row, files.releases) },
        check: step,
        build: step,
        async security({ failOn, label }) {
            let summary = null;
            const run = (runArgs, more) => runCommand(runArgs, {
                ...more, endFields: (ended) => {
                    const fields = more.endFields(ended);
                    summary = fields.security ?? null;
                    return fields;
                },
            }, nested);
            const words = releaseSecurityWords({ failOn, label, maxWait });
            const exit = await cmdSecurity(words, { settings, files, tz, cwd: top }, { say, cwd: () => top, run });
            return { exit, summary };
        },
        commitKnown: (sha) => hasCommit(top, sha),
        async review({ command, failOn, base, label, commit }) {
            let summary = null;
            // The job's fields are asked for only when the job ran and ended: a review skipped on its stamp never asks.
            let ran = false;
            const run = (runArgs, more) => runCommand(runArgs, {
                ...more, endFields: (ended) => {
                    ran = true;
                    const fields = more.endFields(ended);
                    summary = fields.review ?? null;
                    return fields;
                },
            }, nested);
            const words = releaseReviewWords({ command, failOn, base, label, maxWait });
            const exit = await cmdReview(words, { settings, files, tz, cwd: top, commit }, { say, cwd: () => top, run });
            return { exit, summary, ran };
        },
        async spawnStep(argv, { env: extra, limitMs, forward, name }) {
            // The step's group goes into the claim while it runs, so a step left behind by a job that died still holds it.
            const onSpawn = (child) => {
                if (outer) updateReleaseLock(files, key, outer, { step: stepEntry(child, name, argv) });
            };
            const ran = await runDirect(argv, {
                cwd: top, env: { ...process.env, ...extra }, limitMs, graceMs: settings.limits.killGraceMs,
                watch: forward ? stepWatch(watch, orphaned) : null, onSpawn,
                // Every direct step may be left to finish once the job has ended, so each writes through the relay.
                relay: { holder: outer, checkMs: settings.limits.orphanCheckMs },
            });
            if (outer) updateReleaseLock(files, key, outer, { step: null });
            return ran;
        },
        sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
        stopped: watch.stopped,
        onStop: watch.onStop,
        orphaned,
        // Later in the same turn, so the stop is passed on to the running step first.
        exit: (code) => setImmediate(() => process.exit(code)),
        notify: (title, message) => sendNotice(title, message, { env: process.env, logFile: files.notifyLog }),
    };
}

/** Whether this process runs inside the release job that holds the claim of the repository: a genuine queue job, and
 *  the claim held by one of its ancestors. A release job started by hand is refused, so the claim cannot be passed by.
 *  Returns { inside, listed }: listed is the number of process rows both checks went by, and with 0, a listing that
 *  came back empty, no ancestor is found and inside is false. rows: the process rows, by default one fresh listing. */
export function ownRelease(files, key, { env = process.env, pid = process.pid, rows = psRows(probeProcessTree()) } = {}) {
    const listed = rows.length;
    const job = parentJob({ env, pid, rows, ...snapshot({ dirs: files }) });
    if (!job) return { inside: false, listed };
    const holder = releaseLockHolder(files, key)?.pid;
    if (!Number.isInteger(holder) || holder <= 1) return { inside: false, listed };
    return { inside: ancestors(rows, pid).slice(1).some((row) => row.pid === holder), listed };
}

/** What a release job says when it is not inside its own release; listed: from ownRelease(). An empty process listing
 *  is named, so a refusal that came from it can be told from a release job started by hand. */
export const outsideReleaseText = (listed) => "release job: not inside a release job that holds this repository's claim"
    + `${listed ? "" : ", and the process listing came back empty, so no process above this one was found"}`
    + "; start it with dotime-queue release";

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
