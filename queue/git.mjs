// The queue's own git calls. They only look at a repository: no index lock is taken, and no watcher program named
// in a repository's settings is started. Every call has a time limit, and a call that fails answers null.
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute } from "node:path";

/** The variables that name a repository, its work tree, index or objects. A git hook sets them for its own git; every
 *  call of the queue names its folder with -C, so they are never passed on. */
export const REPO_LOCATION_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES"];

/** The PATH of a tool call whose PATH had no absolute entry. */
export const FALLBACK_PATH = ["/usr/bin", "/bin"].join(delimiter);

/** env with only the absolute entries of its PATH: an entry such as "." or "node_modules/.bin" is read against the
 *  folder a tool starts in, so a program named git or ps put in a repository would run in place of the real one.
 *  For the queue's own tool calls; a job's own environment is left as it is. */
export function absolutePath(env = process.env) {
    if (env.PATH === undefined) return { ...env };
    const kept = String(env.PATH).split(delimiter).filter((dir) => dir && isAbsolute(dir)).join(delimiter);
    // An empty PATH is searched as the current folder, so with nothing absolute left the system's own folders stand in.
    return { ...env, PATH: kept || FALLBACK_PATH };
}

/** The environment for the queue's git calls. GIT_OPTIONAL_LOCKS=0: the index lock is never taken, so an agent's
 *  own `git add` or `git commit` at the same moment cannot fail because of the queue. core.fsmonitor=false: a
 *  watcher program named in a repository's settings is not started. The variables of REPO_LOCATION_ENV are left
 *  out, so the folder given with -C is the one git reads. PATH keeps only its absolute entries (absolutePath). */
export function readOnlyGit(env = process.env) {
    const n = Number(env.GIT_CONFIG_COUNT) || 0;
    const kept = Object.fromEntries(Object.entries(absolutePath(env)).filter(([name]) => !REPO_LOCATION_ENV.includes(name)));
    return {
        ...kept,
        GIT_OPTIONAL_LOCKS: "0",
        GIT_CONFIG_COUNT: String(n + 1),
        [`GIT_CONFIG_KEY_${n}`]: "core.fsmonitor",
        [`GIT_CONFIG_VALUE_${n}`]: "false",
    };
}

/** The output of `git -C <cwd> <args>`, or null when git is missing, fails, or runs out of time or buffer.
 *  opts: timeout in ms (10 s), maxBuffer in bytes, encoding "utf8" or "buffer". Without maxBuffer the key is left
 *  out, so Node's default of 1 MB applies: a maxBuffer of undefined would mean no limit at all. */
export function git(cwd, args, { timeout = 10_000, maxBuffer, encoding = "utf8" } = {}) {
    const options = { encoding, timeout, ...(maxBuffer === undefined ? {} : { maxBuffer }), env: readOnlyGit() };
    try {
        const ran = spawnSync("git", ["-C", cwd, ...args], options);
        return ran.status === 0 ? ran.stdout : null;
    } catch { return null; }
}

/** Does the repository of cwd hold the commit with this full hash? False as well when git does not answer. */
export const hasCommit = (cwd, sha) => /^[0-9a-f]{40,64}$/.test(String(sha)) && git(cwd, ["cat-file", "-e", `${sha}^{commit}`]) !== null;

/** Is `git status --porcelain` output free of changes? The one line it forgives is a link named `node_modules`
 *  that git lists as untracked: a `node_modules/` ignore rule matches folders only, and that link is no source. */
export function porcelainClean(status) {
    return String(status).split("\n").filter(Boolean).every((entry) => /^\?\? (.*\/)?node_modules$/.test(entry));
}

/** The `git status --porcelain` call of the queue. A repository's own settings cannot hide a change from it: new files
 *  are listed whatever status.showUntrackedFiles says, and a changed submodule whatever its ignore setting says. */
export const STATUS_ARGS = ["-c", "status.showUntrackedFiles=normal", "status", "--porcelain", "--untracked-files=normal",
    "--ignore-submodules=none"];

/** The tag `git ls-files -v` gives a tracked file git is told not to look at: S for skip-worktree, a lower-case
 *  letter for assume-unchanged. */
export const HIDDEN_TAG_RE = /^([a-z]|S) /;

/** The tracked files git is told not to look at: marked skip-worktree (tag S in `git ls-files -v`) or assume-unchanged
 *  (a lower-case tag). git status and git diff show no edit of such a file, so the queue counts each one as a change.
 *  Names are from the top folder, sorted; null when git has no answer. */
export function hiddenFiles(cwd) {
    const listed = git(cwd, ["ls-files", "-v", "-z", "--full-name", "--", ":/"], { timeout: 15_000, maxBuffer: 256 * 1024 * 1024 });
    if (listed === null) return null;
    return listed.split("\0").filter((entry) => HIDDEN_TAG_RE.test(entry)).map((entry) => entry.slice(2)).sort();
}

/** Returns { head, clean }, each null when git has no answer. Clean means git status shows no change (see
 *  STATUS_ARGS) and no tracked file is hidden from it (see hiddenFiles). */
export function gitState(cwd) {
    const head = git(cwd, ["rev-parse", "HEAD"])?.trim() || null;
    const status = head ? git(cwd, STATUS_ARGS) : null;
    const hidden = status == null ? null : hiddenFiles(cwd);
    return { head, clean: hidden == null ? null : porcelainClean(status) && hidden.length === 0 };
}

/** Is the folder inside a git repository? True also for a repository that has no commits yet. */
export function isRepository(cwd) {
    return git(cwd, ["rev-parse", "--git-dir"], { timeout: 3000 }) !== null;
}

/** The folder name of the repository a folder belongs to, or null outside git. A linked worktree reports its main
 *  repository. */
export function repoName(cwd) {
    const gitDir = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], { timeout: 3000 })?.trim();
    if (!gitDir) return null;
    return basename(gitDir.endsWith("/.git") ? dirname(gitDir) : gitDir);
}

/** The top folder of the repository a folder belongs to (the worktree's own, for a linked worktree), or null outside
 *  git. */
export function repoTop(cwd) {
    return git(cwd, ["rev-parse", "--show-toplevel"], { timeout: 3000 })?.trim() || null;
}

/** The top folder like repoTop, or why there is none: { top } in git, { slow: true } when git did not answer within
 *  `timeout` ms (a busy computer, not a folder outside git), { outside: true } otherwise. */
export function repoTopOrWhy(cwd, { timeout = 10_000, run = spawnSync } = {}) {
    const options = { encoding: "utf8", timeout, env: readOnlyGit() };
    let ran;
    try { ran = run("git", ["-C", cwd, "rev-parse", "--show-toplevel"], options); } catch { return { outside: true }; }
    const top = ran.status === 0 ? String(ran.stdout ?? "").trim() : "";
    if (top) return { top };
    if (ran.error?.code === "ETIMEDOUT" || (ran.status === null && ran.signal)) return { slow: true };
    return { outside: true };
}

/** What names one repository whatever worktree a folder is in: the real path of its common git folder, the same for
 *  the main worktree and every linked one, or null outside git. A separate clone has a git folder of its own and so is
 *  another repository. */
export function repoKey(cwd) {
    const gitDir = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], { timeout: 3000 })?.trim();
    if (!gitDir) return null;
    try { return realpathSync(gitDir); } catch { return null; }
}

/** Whether git tracks the file (a path from the folder): it is in the index. */
export function isTracked(cwd, file) {
    return git(cwd, ["ls-files", "--error-unmatch", "--", file], { timeout: 3000 }) !== null;
}
