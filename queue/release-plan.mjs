// The plan of a release before it runs: the label of each check, the run limit of each step and of the whole job, and
// the lines of --dry-run. Its own module because it only computes, from the config and the journal rows it is handed.
import { cmdStem, kindOf } from "./kinds.mjs";
import { decideLimit, kindStats, stemStats } from "./limits.mjs";
import { redactedCommand } from "./redact.mjs";
import { CONFIG_FILE, short } from "./release-config.mjs";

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
