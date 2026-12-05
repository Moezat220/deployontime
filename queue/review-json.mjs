// The one JSON result line of `review --json`, built from what review.mjs saw of the review and printed on stdout,
// for a program that starts `review` and reads its result without parsing the human lines. Every other line of a
// `--json` review goes to stderr: the queue's own lines, and the job's lines, which review-run.mjs then prints there.
import { USAGE_EXIT } from "./args.mjs";
import { EXIT } from "./run-end.mjs";
import { exitVerdict, REVIEW_EXIT } from "./review-run.mjs";

/** The word for each exit code of `review`, the outcome words queue_review gives the same codes. */
export const REVIEW_MEANINGS = Object.freeze({
    [REVIEW_EXIT.pass]: "passed", [REVIEW_EXIT.fail]: "findings", [REVIEW_EXIT.notChecked]: "not-checked", [EXIT.refused]: "refused",
    [EXIT.gaveUp]: "gave-up", [EXIT.timedOut]: "timed-out", [EXIT.cancelled]: "cancelled", [EXIT.noStart]: "could-not-start",
    [EXIT.left]: "left",
});

/** The result as an object, its fields in this order. exit: the exit code of `review`; seen: { commit (null when git
 *  did not answer before one was read), base (the --base ref as given, or null), label (null then too without
 *  --label), verdictPath (the verdict file the job was handed, or null before), ended (true once the job ended by
 *  itself, so run called its endFields), review (the review of the journal line, whose counts are taken, or null for
 *  zeros) }. verdictFile is verdictPath once the job ended by itself or hit its run limit, else null: a job that was
 *  skipped, refused, cancelled or gave up never reaches its end. Any other code than those of REVIEW_MEANINGS has the
 *  meaning null. */
export function resultJson(exit, { commit, base, label, verdictPath, ended, review }) {
    const count = (level) => review?.[level] ?? 0;
    return {
        verdict: exitVerdict(exit), exit, meaning: Object.hasOwn(REVIEW_MEANINGS, exit) ? REVIEW_MEANINGS[exit] : null,
        findings: { critical: count("critical"), high: count("high"), medium: count("medium"), low: count("low") },
        commit: commit ?? null, base: base ?? null, verdictFile: (ended || exit === EXIT.timedOut ? verdictPath : null) ?? null,
        label: label ?? null,
    };
}

/** Prints the result through out as one line. Exit 2, a usage error, prints nothing: its `dotime-queue:` line on
 *  stderr says it all. */
export function printResult(exit, seen, out) {
    if (exit === USAGE_EXIT) return;
    out(JSON.stringify(resultJson(exit, seen)));
}
