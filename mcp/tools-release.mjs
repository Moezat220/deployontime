// The queue_release tool: the words of `dotime-queue release` it starts, and how a finished release job is read back,
// with what a lost one may have left on the live target.
import { labelProblem } from "../queue/args.mjs";
import { repoTopOrWhy } from "../queue/git.mjs";
import { RELEASE_KIND } from "../queue/kinds.mjs";
import { folderProject } from "../queue/project.mjs";
import { RELEASE_EXIT } from "../queue/release.mjs";
import { fail, folderOf, LABEL_RE, result, USAGE_EXIT } from "./tools-call.mjs";
import { queueArgs, startJob } from "./tools-start.mjs";

/** The words of `dotime-queue release` for a request, each value joined to its flag with "=". Only these flags: the
 *  release reads its commands from the committed dotime.release.json alone. label null: none, the command's default. */
export function releaseWords({ label, maxWait, dryRun }) {
    return [
        "release", ...(label ? [`--label=${label}`] : []),
        ...(maxWait !== undefined ? [`--max-wait=${maxWait}`] : []),
        ...(dryRun ? ["--dry-run"] : []),
    ];
}

/** Starts `dotime-queue release` in the folder, through the same runner as queue_run. The folder and a given label
 *  are checked here, so a bad one is an argument error at once; dotime.release.json and the tree are left to the
 *  command. With no label, none is passed and the command makes its own default; the request keeps that same
 *  "<project>: release", so the job finds its journal line. */
export function queueRelease(args, ctx) {
    const cwd = folderOf(args.cwd, ctx);
    const where = repoTopOrWhy(cwd);
    if (where.slow) fail("git did not answer within 10 s; run it again when the computer is less busy");
    if (!where.top) fail("this folder is not in a git repository; a release reads dotime.release.json at its top folder");
    const label = args.label === undefined ? `${folderProject(where.top)}: release` : args.label.trim();
    if (args.label !== undefined) {
        const badLabel = labelProblem(args.label);
        if (badLabel) fail(badLabel.replace(/^--label/, "label"));
        if (!LABEL_RE.test(label)) fail(`label must look like "<project>: <task>", with at most 40 characters before the colon`);
    }
    const words = releaseWords({ label: args.label === undefined ? null : label, maxWait: args.maxWait, dryRun: args.dryRun });
    const dryRun = args.dryRun ? { dryRun: true } : {};
    const request = { label, command: ["dotime-queue", ...words], cwd, queueArgs: words, kind: RELEASE_KIND, ...dryRun };
    const id = startJob(request, ctx, { ownWords: true });
    const lines = [
        `started job ${id}: "${label}", ${args.dryRun ? "a dry run of the release" : "the release"} of the commit of ${cwd}`,
        args.dryRun ? "a dry run queues nothing and ends at once; call queue_job with this jobId for its text"
            : "it waits for a slot under the queue's rules; call queue_job with this jobId for its state and result",
    ];
    return result(lines, { jobId: id, state: "starting", label, command: request.command, cwd, ...dryRun });
}

/** What a release job that was lost, or ended with no release exit code, may have left: its deploy may have begun. */
export const RELEASE_MAY_HAVE_RUN = "the deploy may have run, and may still be running if only the runner died; check "
    + "dotime-queue releases and the live state before releasing again";
export const RELEASE_LOST_TEXT = `the release was cut off: the machine restarted or the queue process died; ${RELEASE_MAY_HAVE_RUN}`;

// The outcome of a release job by the exit code of `dotime-queue release`, which says it: most of its ends write no
// journal line of their own (a refusal before anything is queued), and the line of its queue job says ran.
const RELEASE_OUTCOMES = Object.freeze({
    0: "released", [RELEASE_EXIT.refused]: "refused", [RELEASE_EXIT.rolledBack]: "rolled-back",
    [RELEASE_EXIT.notRestored]: "not-restored", 75: "gave-up", 130: "left", [USAGE_EXIT]: "bad-config",
});
/** The outcome word of a finished release job, or null for an exit code a release never gives. */
export const releaseOutcome = (exit, dryRun = false) => (dryRun && exit === 0 ? "dry-run" : RELEASE_OUTCOMES[exit] ?? null);
