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

/** The result as an object, its fields in this order. exit: the exit code of `review`; seen: { commit, base (the
 *  --base ref as given, or null), label, verdictFile (null when the job did not start the command), review (the
 *  review of the journal line, whose counts are taken, or null for zeros) }. A code that is none of REVIEW_MEANINGS
 *  has the meaning null. */
export function resultJson(exit, { commit, base, label, verdictFile, review }) {
    const count = (level) => review?.[level] ?? 0;
    return {
        verdict: exitVerdict(exit), exit, meaning: Object.hasOwn(REVIEW_MEANINGS, exit) ? REVIEW_MEANINGS[exit] : null,
        findings: { critical: count("critical"), high: count("high"), medium: count("medium"), low: count("low") },
        commit: commit ?? null, base: base ?? null, verdictFile: verdictFile ?? null, label: label ?? null,
    };
}

/** Prints the result through out as one line. A usage error refused before the job was queued (seen.queued not set)
 *  prints nothing: its `dotime-queue:` line on stderr says it all. */
export function printResult(exit, seen, out) {
    if (exit === USAGE_EXIT && !seen.queued) return;
    out(JSON.stringify(resultJson(exit, seen)));
}
