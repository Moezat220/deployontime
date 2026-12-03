// The git calls of isolated runs that may change a repository, and the reads of a checkout they rely on: its facts,
// its changes, its untracked files, its identity, branches and worktrees. Its own module because it holds only git.
import { spawnSync } from "node:child_process";
import { porcelainClean, readOnlyGit, repoName } from "./git.mjs";

/** The timeout of a git step that runs the repository's hooks or changes files: none, as a step stopped halfway
 *  could leave a half-made commit, merge or worktree behind. */
export const NO_LIMIT = 0;

/** Runs `git -C <cwd> <args>` and returns { ok, code, stdout, stderr }; unlike git() in git.mjs it may change the
 *  repository and it keeps git's own error text. No watcher program named in the repository's settings is started. */
export function gitRun(cwd, args, { env = process.env, timeout = 120_000 } = {}) {
    try {
        const limit = timeout > 0 ? { timeout } : {};
        const ran = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...limit, env: readOnlyGit(env) });
        const stderr = (ran.stderr ?? "").trim() || (ran.error ? ran.error.message : "");
        return { ok: ran.status === 0, code: ran.status, stdout: ran.stdout ?? "", stderr };
    } catch (e) {
        return { ok: false, code: null, stdout: "", stderr: e.message };
    }
}

/** The first line of git's error text, for a message. */
export const gitError = (ran) => ran.stderr.split("\n").find((line) => line.trim()) ?? `git exit ${ran.code}`;

/** The facts about the checkout a folder is in: { top, prefix (the folder below top, "" or ending in "/"), common
 *  (the shared git folder), head, branch (null on a detached HEAD), repo }, or { error } outside git or before the
 *  first commit. */
export function checkoutOf(cwd, env) {
    const top = gitRun(cwd, ["rev-parse", "--show-toplevel"], { env, timeout: 10_000 });
    if (!top.ok) return { error: "outside git" };
    const head = gitRun(cwd, ["rev-parse", "--verify", "-q", "HEAD"], { env, timeout: 10_000 });
    if (!head.ok) return { error: "no commits" };
    const prefix = gitRun(cwd, ["rev-parse", "--show-prefix"], { env, timeout: 10_000 }).stdout.trim();
    const common = gitRun(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], { env, timeout: 10_000 });
    const branch = gitRun(cwd, ["symbolic-ref", "--short", "-q", "HEAD"], { env, timeout: 10_000 });
    return {
        top: top.stdout.trim(), prefix, common: common.stdout.trim(), head: head.stdout.trim(),
        branch: branch.ok ? branch.stdout.trim() || null : null, repo: repoName(cwd) || "repo",
    };
}

/** The pathspecs of what the queue never commits for a job: every node_modules folder, also one git does not ignore,
 *  and the given paths (the links it made and the paths of isolateLinks). */
export const leftOutSpecs = (paths = []) => [
    ":/", ...[...new Set(paths.map((p) => String(p).replace(/\/+$/, "")))].map((p) => `:(top,exclude,literal)${p}`),
    ":(top,exclude,glob)**/node_modules", ":(top,exclude,glob)**/node_modules/**",
];

/** The entries of `git status --porcelain` in a folder, without the untracked paths the queue leaves out of a commit
 *  (see leftOutSpecs; paths: the links it made and the paths of isolateLinks); null when git has no answer. A change
 *  to a tracked file is always listed, also one inside node_modules. */
export function changesIn(folder, paths = [], env) {
    const all = gitRun(folder, ["status", "--porcelain", "--", ...leftOutSpecs(paths)], { env, timeout: 30_000 });
    const tracked = gitRun(folder, ["status", "--porcelain", "--untracked-files=no"], { env, timeout: 30_000 });
    if (!all.ok || !tracked.ok) return null;
    const entries = new Set([...all.stdout.split("\n"), ...tracked.stdout.split("\n")]);
    return [...entries].filter((entry) => entry && !porcelainClean(entry));
}

/** The files in a folder git does not track, ignored ones included, without the links in it; null when git has no
 *  answer. Links are files to git, so what they point to is never listed. */
export function untrackedFiles(folder, links = [], env) {
    const ran = gitRun(folder, ["ls-files", "-z", "--others"], { env, timeout: 60_000 });
    if (!ran.ok) return null;
    const own = new Set(links.map((link) => String(link).replace(/\/+$/, "")));
    return ran.stdout.split("\0").filter((path) => path && !own.has(path));
}

/** Does git hold a name and an e-mail for commits in this folder, from the repository's settings or from the
 *  GIT_AUTHOR_ and GIT_COMMITTER_ variables? The queue never lets git make one up from the computer's name. */
export function hasIdentity(folder, env = process.env) {
    const config = (key) => gitRun(folder, ["config", "--get", key], { env, timeout: 10_000 }).stdout.trim();
    const name = config("user.name"), email = config("user.email");
    const author = (env.GIT_AUTHOR_NAME || name) && (env.GIT_AUTHOR_EMAIL || env.EMAIL || email);
    const committer = (env.GIT_COMMITTER_NAME || name) && (env.GIT_COMMITTER_EMAIL || env.EMAIL || email);
    return !!(author && committer);
}

/** Does the branch exist? */
export const branchExists = (top, branch, env) =>
    gitRun(top, ["rev-parse", "--verify", "-q", `refs/heads/${branch}`], { env, timeout: 10_000 }).ok;

/** The folders git knows as worktrees of the repository, as real paths. */
export function knownWorktrees(top, env) {
    const ran = gitRun(top, ["worktree", "list", "--porcelain"], { env, timeout: 10_000 });
    return ran.stdout.split("\n").filter((line) => line.startsWith("worktree ")).map((line) => line.slice(9));
}
