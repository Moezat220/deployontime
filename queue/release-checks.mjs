// The security and review steps of a release: the words each is run with, and how a review result decides whether the
// release goes on. Its own module because these rules decide what counts as checked, apart from running the steps.
import { REFUSED_EXIT } from "./exit-codes.mjs";
import { short } from "./release-config.mjs";
import { REVIEW_EXIT } from "./review-run.mjs";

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
    if (exit === REFUSED_EXIT) {
        return `review was refused (exit ${REFUSED_EXIT}): it failed twice on unchanged code; change the code, or run `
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
