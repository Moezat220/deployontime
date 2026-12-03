// The links of an isolated job: the paths of isolateLinks linked from the checkout into its worktree, and their
// removal. Its own module because a link must be made and removed without ever touching what it points to.
import { existsSync, lstatSync, mkdirSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { gitRun } from "./worktree-git.mjs";

/** Links each path of isolateLinks from the checkout at top into folder, when it exists there, git ignores it, and
 *  the folder has nothing at that path yet. Returns the paths it linked. */
export function linkIgnored(top, folder, paths, env) {
    const linked = [];
    for (const path of paths) {
        const source = join(top, path), target = join(folder, path);
        if (!existsSync(source) || existsSync(target) || isLink(target)) continue;
        if (!gitRun(top, ["check-ignore", "-q", "--", path], { env, timeout: 10_000 }).ok) continue;
        try {
            mkdirSync(dirname(target), { recursive: true });
            symlinkSync(source, target);
            linked.push(path);
        } catch { /* a link that cannot be made is left out */ }
    }
    return linked;
}
const isLink = (path) => { try { return lstatSync(path).isSymbolicLink(); } catch { return false; } };

/** Removes the links linkIgnored made, only the links themselves: what they point to is never touched. */
export function unlinkAll(folder, links = []) {
    // unlinkSync removes the link itself; rmSync refuses a link that points to a folder.
    for (const path of links) if (isLink(join(folder, path))) unlinkSync(join(folder, path));
}
