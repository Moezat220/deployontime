// Isolated runs: a job that runs in a linked git worktree of its own, on a new branch, so that jobs started side by
// side never edit the same files. With the modules named below, it holds the git calls that make, look at and
// remove those worktrees, the state file kept per job in $DOTIME_HOME/worktrees, the links named in isolateLinks, and
// the two steps `run --isolate` takes around its job: prepareIsolate before the job joins the line, and the start and
// finish of the returned job once it holds its slot. It never changes the user's own checkout: the one step that
// does is `integrate`, in integrate.mjs.
//
// The git calls are in worktree-git.mjs, the state file in worktree-state.mjs, the links in worktree-links.mjs and
// the removals in worktree-cleanup.mjs; this module keeps the steps of `run --isolate` that use them.
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { shellWord } from "./args.mjs";
import { PRIVATE_DIR } from "./statedir.mjs";
import { commandKey } from "./redact.mjs";
import { porcelainClean } from "./git.mjs";
import { UNLABELLED } from "./kinds.mjs";
import { forgetWorktree, removeWorktree } from "./worktree-cleanup.mjs";
import { branchExists, changesIn, checkoutOf, gitError, gitRun, hasIdentity, leftOutSpecs, NO_LIMIT } from "./worktree-git.mjs";
import { linkIgnored } from "./worktree-links.mjs";
import { BORN, MARKS, newId, stateFile, worktreesDir, writeState } from "./worktree-state.mjs";

export { dropLeftovers, forgetWorktree, ownerFile, removeWorktree, tempName } from "./worktree-cleanup.mjs";
export {
    branchExists, changesIn, checkoutOf, gitError, gitRun, hasIdentity, knownWorktrees, leftOutSpecs, NO_LIMIT, untrackedFiles,
} from "./worktree-git.mjs";
export { linkIgnored, unlinkAll } from "./worktree-links.mjs";
export {
    BORN, checkState, dropState, ID_RE, listStates, MARKS, marksOf, newId, readRawState, readState, stateFile, worktreesDir, writeState,
} from "./worktree-state.mjs";

/** How many new ids a job tries when its branch or folder is already there. */
export const ID_TRIES = 8;

/** A label as part of a branch name: lowercase letters, digits and single dashes, at most 40 characters; "job" for
 *  an unlabelled job or a label with none of those. */
export function labelSlug(label) {
    if (!label || label === UNLABELLED) return "job";
    const slug = String(label).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 40).replace(/-+$/, "");
    return slug || "job";
}

/** A repository folder name as part of a folder name. */
const folderSafe = (name) => String(name).replace(/[^A-Za-z0-9._-]+/g, "-") || "repo";

const REFUSED = "nothing was started";
/** The first step of `run --isolate`, before the job joins the line: checks that the folder is in a git repository
 *  with a commit and a clean working tree, by the rule the journal uses, and returns { checkout } or { error }. A
 *  detached HEAD is fine: the job starts from the commit. */
export function prepareIsolate(cwd, env) {
    const checkout = checkoutOf(cwd, env);
    if (checkout.error === "outside git") {
        return { error: `--isolate needs a git repository; ${cwd} is not in one; run it in a git checkout; ${REFUSED}` };
    }
    if (checkout.error) return { error: `--isolate needs a commit to start from; the repository has none yet; ${REFUSED}` };
    const status = gitRun(cwd, ["status", "--porcelain"], { env, timeout: 30_000 });
    if (!status.ok) return { error: `--isolate could not read git status in ${checkout.top}; ${REFUSED}` };
    if (!porcelainClean(status.stdout)) {
        const count = status.stdout.split("\n").filter(Boolean).length;
        return {
            error: `--isolate needs a clean working tree; ${checkout.top} has ${count} uncommitted `
                + `${count === 1 ? "change" : "changes"} or untracked files; commit or stash your changes first; ${REFUSED}`,
        };
    }
    return { checkout };
}

/** Makes the job's worktree once it holds its slot: a new id, branch dotime/<label-slug>-<id> and folder
 *  <repo>-<id> under $DOTIME_HOME/worktrees, picking a new id while the branch, the folder or the state file is
 *  already there, then `git worktree add` at the commit the job was queued on, the links, and the state file.
 *  job: { label, checkout, home, links (isolateLinks), pid, command, now }. Returns { state, cwd (the folder to run
 *  in, the same one below the top as the job's own) } or { error }. Nothing is left behind on an error. */
export function makeWorktree(job, { env, id: pickId = newId } = {}) {
    const { checkout, home } = job;
    mkdirSync(worktreesDir(home), { recursive: true, mode: PRIVATE_DIR });
    for (let attempt = 0; attempt < ID_TRIES; attempt++) {
        const id = pickId();
        const branch = `dotime/${labelSlug(job.label)}-${id}`;
        const folder = join(worktreesDir(home), `${folderSafe(checkout.repo)}-${id}`);
        if (existsSync(folder) || existsSync(stateFile(home, id)) || branchExists(checkout.top, branch, env)) continue;
        const added = gitRun(checkout.top, ["worktree", "add", "-q", "-b", branch, folder, checkout.head], { env, timeout: NO_LIMIT });
        if (!added.ok) {
            forgetWorktree(checkout.top, folder, env);
            if (existsSync(folder)) rmSync(folder, { recursive: true, force: true });
            if (branchExists(checkout.top, branch, env)) gitRun(checkout.top, ["branch", "-D", branch], { env });
            return { error: `the worktree could not be made: ${gitError(added)}` };
        }
        const links = linkIgnored(checkout.top, folder, job.links ?? [], env);
        const state = {
            v: 1, id, label: job.label, command: commandKey(job.command), branch, worktree: folder, base: checkout.head,
            baseBranch: checkout.branch, top: checkout.top, common: checkout.common, prefix: checkout.prefix, links,
            linkPaths: job.links ?? [], pid: job.pid, born: job.born ?? BORN, ...(job.pid === process.pid && job.born === undefined ? MARKS : {}),
            createdAt: job.now, outcome: "running", exit: null, endedAt: null,
        };
        try {
            writeState(home, state);
        } catch (e) {
            removeWorktree(checkout.top, folder, links, { force: true, env });
            gitRun(checkout.top, ["branch", "-D", branch], { env });
            return { error: `the state file of the worktree could not be written: ${e.message}` };
        }
        return { state, cwd: join(folder, checkout.prefix) };
    }
    return { error: `no free id for the worktree after ${ID_TRIES} tries` };
}

/** The isolate field of the job's journal line. */
export const journalFacts = (s) => ({ id: s.id, branch: s.branch, worktree: s.worktree, base: s.base, baseBranch: s.baseBranch });

/** The outcome kept in the state file for a journal line. */
export function outcomeOf(row) {
    if (!row) return "ended";
    if (row.outcome === "ran") return row.exit === 0 ? "passed" : "failed";
    return row.outcome;
}

/** The last step of `run --isolate`, once the job has ended. After exit 0 the changes the command left uncommitted
 *  are committed on the job's branch as "dotime: <label>" (not when git holds no name and e-mail, or a hook refuses;
 *  they stay uncommitted then, and a line says so; without the name and e-mail a second line gives the steps to
 *  integrate them, in order, with the folder quoted for a POSIX shell where it needs it), and otherwise a line names
 *  the folder, the branch and the integrate command. After anything else the worktree is kept as it is, and a line
 *  says how to remove it. The state file gets the outcome. Returns the lines to print. */
export function finishIsolate(state, row, exit, { home, env, now }) {
    const lines = [];
    const outcome = exit === 0 ? "passed" : outcomeOf(row);
    let committed = null;
    if (exit === 0) {
        const out = [...(state.links ?? []), ...(state.linkPaths ?? [])];
        const left = changesIn(state.worktree, out, env);
        if (left === null) lines.push(`could not read git status in ${state.worktree}; changes there stay uncommitted`);
        else if (left.length && !hasIdentity(state.worktree, env)) {
            const one = left.length === 1;
            lines.push(`not committed: git has no user.name and user.email for ${state.top}; the ${left.length} `
                + `${one ? "change stays" : "changes stay"} uncommitted in ${state.worktree}`);
            // The merge commit of integrate needs them too, so they are set for the repository, not only the worktree.
            // The folder is one shell word, so a pasted command also works for a folder with a space or a quote.
            const config = (key, value) => `git -C ${shellWord(state.top)} config ${key} "${value}"`;
            lines.push(`to integrate ${one ? "it" : "them"}: 1. ${config("user.name", "<name>")} and `
                + `${config("user.email", "<e-mail>")}; 2. commit the ${one ? "change" : "changes"} in ${state.worktree} `
                + `on branch ${state.branch}; 3. dotime-queue integrate ${state.id} -- <check>`);
            return endIsolate(state, outcome, exit, null, home, now, lines);
        } else if (left.length) {
            const added = gitRun(state.worktree, ["add", "-A", "--", ...leftOutSpecs(out)], { env, timeout: NO_LIMIT });
            const made = added.ok
                ? gitRun(state.worktree, ["-c", "user.useConfigOnly=true", "commit", "-q", "-m", `dotime: ${state.label}`], { env, timeout: NO_LIMIT })
                : added;
            if (made.ok) {
                committed = gitRun(state.worktree, ["rev-parse", "HEAD"], { env }).stdout.trim();
                lines.push(`committed: ${left.length} ${left.length === 1 ? "change" : "changes"} on branch `
                    + `${state.branch} as ${committed.slice(0, 8)} "dotime: ${state.label}"`);
            } else {
                lines.push(`not committed: ${gitError(made)}; the changes stay uncommitted in ${state.worktree}`);
            }
        }
        lines.push(`isolated in ${state.worktree} on branch ${state.branch}; integrate with: `
            + `dotime-queue integrate ${state.id} -- <check>`);
    } else {
        lines.push(`kept ${state.worktree} on branch ${state.branch} for a look; remove it with: `
            + `dotime-queue discard ${state.id}`);
    }
    return endIsolate(state, outcome, exit, committed, home, now, lines);
}

/** Writes the outcome to the state file and returns lines, with a line added when the file cannot be written. */
function endIsolate(state, outcome, exit, committed, home, now, lines) {
    try {
        writeState(home, { ...state, outcome, exit, endedAt: now, ...(committed ? { committed } : {}) });
    } catch (e) {
        lines.push(`the state file ${stateFile(home, state.id)} could not be written: ${e.message}`);
    }
    return lines;
}
