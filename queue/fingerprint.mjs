// The code fingerprint: a hash that moves when the code under test moves. It runs read-only git commands and reads
// files, and is what the repeated-failure stop compares between runs.
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { git, hiddenFiles, STATUS_ARGS } from "./git.mjs";

// A hash that moves when the code under test moves. Tracked files always count. Small untracked files are hashed
// whole, big ones as size plus modification time. Untracked files in output folders, and untracked media, archive
// and log files, stay out of it: a check rewrites those on every run.

export const UNTRACKED = { maxFileBytes: 1024 * 1024, maxFiles: 2000, maxTotalBytes: 32 * 1024 * 1024 };
const SKIPPED_UNTRACKED_RE = /\.(png|jpe?g|gif|webp|avif|ico|bmp|mp4|webm|mov|pdf|zip|t?gz|log)$/i;
const SCRIPT_MAX_BYTES = 4 * 1024 * 1024;

function addUntracked(hash, cwd, ignoreDirs) {
    const top = git(cwd, ["rev-parse", "--show-toplevel"])?.trim();
    if (!top) return;
    const excludes = ignoreDirs.map((dir) => `:(top,exclude,glob)**/${dir}/**`);
    const listArgs = ["ls-files", "-o", "--exclude-standard", "-z", "--", ".", ...excludes];
    const listed = git(top, listArgs, { timeout: 15_000, maxBuffer: 64 * 1024 * 1024 });
    if (listed === null) {
        hash.update("untracked-unknown");
        return;
    }
    const counted = (name) => name && !SKIPPED_UNTRACKED_RE.test(name);
    const files = listed.split("\0").filter(counted).sort().slice(0, UNTRACKED.maxFiles);
    let bytesRead = 0;
    for (const name of files) {
        try {
            const path = join(top, name);
            const info = statSync(path);
            if (!info.isFile()) continue;
            hash.update(`\0${name}\0`);
            const whole = info.size <= UNTRACKED.maxFileBytes && bytesRead + info.size <= UNTRACKED.maxTotalBytes;
            if (whole) {
                hash.update(readFileSync(path));
                bytesRead += info.size;
            } else hash.update(`${info.size}:${info.mtimeMs}`);
        } catch { /* the file went away */ }
    }
}
// A tracked file marked skip-worktree or assume-unchanged shows no edit in git status or git diff, so its name and
// what is in it now are hashed here.
function addHidden(hash, cwd) {
    const hidden = hiddenFiles(cwd);
    const top = hidden?.length ? git(cwd, ["rev-parse", "--show-toplevel"])?.trim() : null;
    if (hidden === null || (hidden.length && !top)) {
        hash.update("hidden-unknown");
        return;
    }
    for (const name of hidden) {
        hash.update(`\0hidden\0${name}\0`);
        try {
            const info = statSync(join(top, name));
            hash.update(info.isFile() && info.size <= UNTRACKED.maxFileBytes ? readFileSync(join(top, name)) : `${info.size}:${info.mtimeMs}`);
        } catch { hash.update("gone"); }
    }
}

/** A short hash over uncommitted changes, hidden tracked files, untracked files and any file named in the command.
 *  ignoreDirs: the outputDirs setting. Never throws. */
export function fingerprint(cwd, command, ignoreDirs) {
    const hash = createHash("sha1");
    try {
        // --no-ext-diff --no-textconv: a diff program configured in the repository is never started by the queue
        for (const args of [STATUS_ARGS, ["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", "HEAD"]]) {
            const out = git(cwd, args, { encoding: "buffer", timeout: 15_000, maxBuffer: 256 * 1024 * 1024 });
            hash.update(out ?? Buffer.from("git-unknown"));
        }
        addHidden(hash, cwd);
        addUntracked(hash, cwd, ignoreDirs);
    } catch { hash.update("git-unknown"); }
    for (const arg of command) {
        try {
            const path = arg.startsWith("/") ? arg : join(cwd, arg);
            const info = statSync(path);
            if (info.isFile() && info.size < SCRIPT_MAX_BYTES) hash.update(readFileSync(path));
        } catch { /* not a file */ }
    }
    return hash.digest("hex").slice(0, 16);
}
