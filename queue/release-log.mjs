// The release log: $DOTIME_HOME/releases.jsonl, one JSON line per event of a release. A release that got as far as
// deploying writes a `started` line before the deploy and an `end` line once it knows how it ended; a release refused
// before that writes only its `end` line, which then also names the previous release (`previous`). Lines of one
// release share its id. A repository is named by `repo`, the real path of its common git folder (repoKey in git.mjs),
// so the main worktree and every linked worktree of it share one history and one previous release; `top` keeps the
// top folder the release ran in, for people to read. A `started` line with no `end` line, such as one left by a
// release whose process died during the deploy, reads as `unknown`. The previous release, the one a rollback goes
// back to, is always the newest `released` one of the same repository whose verify ran and passed, or that had no
// verify set and says so: `unknown`, `rolled-back` and `not-restored` never are. Commands in the log are redacted
// (see redact.mjs); the environment is never logged.
import { dateTime } from "./clock.mjs";
import { append, parseLines, readLines } from "./journal.mjs";

/** How a release ended. */
export const OUTCOMES = Object.freeze(["released", "refused", "rolled-back", "not-restored", "unknown"]);
const short = (commit) => (commit ? String(commit).slice(0, 8) : "none");

/** Appends one line to the log; false when it could not be written. */
export const appendRelease = (row, file) => append(row, file);

/** Every line of the log as an object; text that is not JSON is skipped. */
export const readReleases = (file) => parseLines(readLines(file));

/** The releases of one repository (its repoKey), oldest first, each { id, repo, top, project, commit, previous, checks,
 *  security, startedAt, endedAt, outcome, reason }. The order is the order of the log, so a clock that was set back
 *  never changes which release is newest. */
export function releasesOf(rows, repo) {
    const byId = new Map();
    for (const row of rows) {
        if (!row || row.repo !== repo || typeof row.id !== "string") continue;
        const entry = byId.get(row.id) ?? { id: row.id, repo, outcome: "unknown" };
        if (!byId.has(row.id)) byId.set(row.id, entry);
        if (row.event === "started") {
            Object.assign(entry, {
                top: row.top ?? entry.top, project: row.project, commit: row.commit, previous: row.previous ?? null, checks: row.checks ?? [],
                security: row.security ?? null, startedAt: row.at,
            });
        } else if (row.event === "end") {
            entry.commit ??= row.commit;
            entry.project ??= row.project;
            entry.top ??= row.top;
            // A refusal has no started line; its end line names the previous release instead. An old one does not.
            if (entry.previous == null && typeof row.previous === "string") entry.previous = row.previous;
            entry.endedAt = row.at;
            entry.outcome = OUTCOMES.includes(row.outcome) && row.outcome !== "unknown" ? row.outcome : "unknown";
            entry.reason = row.reason ?? null;
        }
    }
    return [...byId.values()];
}

/** Whether an end line of a `released` release says that its verify ran and passed (verifyTries), or that it had no
 *  verify set (verify "none"). A line that says neither is never the previous release. */
const verifiedEnd = (row) => (Number.isInteger(row.verifyTries) && row.verifyTries >= 1) || row.verify === "none";

/** The release a rollback goes back to: the newest `released` one of the repository (its repoKey) whose end line says
 *  it was verified, or had no verify set, by the order of its end line, as { id, commit }, or null when there is none. */
export function previousRelease(rows, repo) {
    const commits = new Map();
    let found = null;
    for (const row of rows) {
        if (row?.repo !== repo || typeof row.id !== "string") continue;
        if (typeof row.commit === "string") commits.set(row.id, row.commit);
        if (row.event === "end" && row.outcome === "released" && verifiedEnd(row) && commits.has(row.id)) found = { id: row.id, commit: commits.get(row.id) };
    }
    return found;
}

/** The lines of `releases`: newest first, at most limit of them, or one line that there is none. */
export function releaseLines(list, { limit, tz, repo }) {
    if (!list.length) return [`releases: none on record for ${repo}`];
    const newest = [...list].reverse().slice(0, limit);
    const lines = [`releases: ${repo}, ${newest.length} of ${list.length}, newest first`];
    for (const r of newest) {
        const at = r.endedAt ?? r.startedAt;
        const when = Number.isFinite(Date.parse(at)) ? dateTime(Date.parse(at), tz) : "time unknown";
        const facts = [`commit ${short(r.commit)}`, `previous ${short(r.previous)}`, when];
        if (r.checks?.length) facts.push(`checks ${r.checks.join(", ")}`);
        if (r.reason) facts.push(r.reason);
        lines.push(`${r.outcome}: ${facts.join(", ")}`);
    }
    return lines;
}
