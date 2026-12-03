// The removal of worktrees the queue made: one job's worktree, git's entry of one that is gone, and the temporary
// worktrees an integrate process left when it died. Its own module because each removal must touch no other worktree.
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { readJson } from "./files.mjs";
import { sameProcess } from "./proctree.mjs";
import { gitRun, NO_LIMIT } from "./worktree-git.mjs";
import { unlinkAll } from "./worktree-links.mjs";
import { marksOf, newId, notOwnFolder, worktreesDir } from "./worktree-state.mjs";

/** Removes a worktree the queue made, links first; force: also with changes in it. Returns the git result. */
export function removeWorktree(top, folder, links, { force = false, env } = {}) {
    unlinkAll(folder, links);
    return gitRun(top, ["worktree", "remove", ...(force ? ["--force"] : []), folder], { env, timeout: NO_LIMIT });
}

/** Makes git forget the one worktree at folder, a folder the queue made, also when the folder is gone already: by
 *  `git worktree remove --force`, and when git refuses that for a folder that is gone, by deleting only the entry under
 *  <git common dir>/worktrees whose gitdir file points into that folder. No other worktree is ever touched: unlike
 *  `git worktree prune`, which forgets every worktree whose folder is missing at that moment, also a user's own on a
 *  drive that is not mounted. Returns true when git no longer knows the folder. */
export function forgetWorktree(top, folder, env) {
    const removed = gitRun(top, ["worktree", "remove", "--force", folder], { env, timeout: NO_LIMIT });
    if (removed.ok) return true;
    if (existsSync(folder)) return false;
    const common = gitRun(top, ["rev-parse", "--path-format=absolute", "--git-common-dir"], { env, timeout: 10_000 });
    if (!common.ok) return false;
    const admin = join(common.stdout.trim(), "worktrees");
    const ours = new Set([join(folder, ".git"), join(real(dirname(folder)), basename(folder), ".git")]);
    let names = [];
    try { names = readdirSync(admin); } catch { return true; }
    for (const name of names) {
        let points;
        try { points = readFileSync(join(admin, name, "gitdir"), "utf8").trim(); } catch { continue; }
        if (ours.has(points)) rmSync(join(admin, name), { recursive: true, force: true });
    }
    return true;
}
const real = (path) => { try { return realpathSync(path); } catch { return path; } };

// A temporary worktree of integrate: <job id>-integrate-<pid of the integrate process>-<random>.
const TEMP_RE = /^([0-9a-f]{8})-integrate-(\d+)-([0-9a-f]{8})$/;
/** The name of a temporary integrate worktree, and the file next to it that names its owner. */
export const tempName = (id, pid = process.pid, bytes = randomBytes) => `${id}-integrate-${pid}-${newId(bytes)}`;
export const ownerFile = (home, name) => join(worktreesDir(home), `${name}.owner.json`);

/** Removes the temporary integrate worktrees whose integrate process is gone, as after a kill during the merge step:
 *  the process is gone when its pid is not alive or now names a process that started at another time than the owner
 *  file says. Each is removed from git with forgetWorktree, never with prune. Returns the folders removed. same:
 *  sameProcess(pid, born, { ticks, boot }). */
export function dropLeftovers(home, env, { same = sameProcess } = {}) {
    const dir = worktreesDir(home);
    let names = [];
    try { names = readdirSync(dir); } catch { return []; }
    const temps = new Set(names.map((name) => name.replace(/\.owner\.json$/, "")).filter((name) => TEMP_RE.test(name)));
    const dropped = [];
    for (const name of temps) {
        const owner = readJson(ownerFile(home, name));
        const [, id, pid] = TEMP_RE.exec(name);
        // Integrate writes the owner file before it makes the worktree, so a folder without one, or with one that names
        // another job, is not a temporary worktree: a job folder <repo>-<id> of a repo named like one stays.
        if (owner?.job !== id) continue;
        if (same(Number(pid), owner.born, marksOf(owner))) continue;
        const folder = join(dir, name);
        // A link named like a temporary worktree is never one: git would remove the worktree it points to.
        if (notOwnFolder(folder)) continue;
        const top = [owner?.top, gitDirOf(folder)].find((path) => path && existsSync(path));
        if (top) forgetWorktree(top, folder, env);
        if (existsSync(folder)) rmSync(folder, { recursive: true, force: true });
        rmSync(ownerFile(home, name), { force: true });
        dropped.push(folder);
    }
    return dropped;
}
// The common git folder a worktree folder belongs to, from its .git file, or null.
function gitDirOf(folder) {
    try {
        const line = readFileSync(join(folder, ".git"), "utf8").trim();
        return line.startsWith("gitdir: ") ? dirname(dirname(line.slice(8))) : null;
    } catch { return null; }
}
