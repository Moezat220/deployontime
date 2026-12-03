// The release job's ties to the rest of the queue: its environment, its line on stderr, the real deps of its steps,
// and the check that it runs inside the release job that holds the claim. Kept apart from the order of the steps.
import { REPO_LOCATION_ENV, gitState as readGitState, hasCommit } from "./git.mjs";
import { runDeps } from "./cli.mjs";
import { NO_SKIP_MARKER, parentJob } from "./nested.mjs";
import { notify as sendNotice } from "./notify.mjs";
import { probeProcessTree } from "./probes.mjs";
import { ancestors, zombie } from "./proctree.mjs";
import { psRows } from "./ps.mjs";
import { printable } from "./redact.mjs";
import { appendRelease, readReleases } from "./release-log.mjs";
import { releaseLockHolder, stepEntry, updateReleaseLock } from "./release-lock.mjs";
import { releaseReviewWords, releaseSecurityWords } from "./release-checks.mjs";
import { releaseGone, runDirect, stepWatch } from "./release-step.mjs";
import { runCommand } from "./run.mjs";
import { cmdReview } from "./review.mjs";
import { cmdSecurity } from "./security.mjs";
import { processGone, snapshot } from "./slots.mjs";

/** The two variables only verify is given. */
const VERIFY_VARS = ["DOTIME_VERIFY_COMMIT", "DOTIME_VERIFY_AFTER"];

/** Takes the verify variables out of env. The release job does this to its own environment before any step, which
 *  every step inherits: ones it was started with (an exported shell variable, or a release started from inside the
 *  verify of another) would otherwise reach the checks, the deploy and the rollback, and tell verify the wrong commit. */
export function dropVerifyVars(env) {
    for (const name of VERIFY_VARS) delete env[name];
    return env;
}

/** Takes the variables that name a repository to git (REPO_LOCATION_ENV) out of env. The release job does this to its
 *  own environment before any step: ones it was started with, as inside a git hook of another repository, would
 *  otherwise make the git commands of a check, the build, the deploy, verify or the rollback read that repository in
 *  place of the released one. Only a release does this: the job of a plain run gets its environment as it is. */
export function dropRepoVars(env) {
    for (const name of REPO_LOCATION_ENV) delete env[name];
    return env;
}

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
