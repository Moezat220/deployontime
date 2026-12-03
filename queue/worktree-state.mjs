// The state file of an isolated job in $DOTIME_HOME/worktrees: its id, its path, the checks on one read back, and
// the start fields that tell its process apart. Its own module because integrate, discard and run share it.
import { randomBytes } from "node:crypto";
import { lstatSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { readJson, writeJsonAtomic } from "./files.mjs";
import { startMarks } from "./linux.mjs";

export const ID_RE = /^[0-9a-f]{8}$/;

// When this process started (wall clock, ms), kept with a job so a later process given the same pid is told apart.
export const BORN = Math.round(Date.now() - process.uptime() * 1000);
/** On Linux its start in clock ticks and the boot they count from, { ticks, boot } (startMarks), kept next to BORN so a
 *  change of the wall clock cannot make it look gone; an empty object elsewhere. */
export const MARKS = startMarks(process.pid);
/** The start fields of a state or owner file that sameProcess takes besides the pid and the start time. */
export const marksOf = (data) => ({ ticks: data?.ticks, boot: data?.boot });

/** A fresh id: 8 hex digits. */
export const newId = (bytes = randomBytes) => bytes(4).toString("hex");

/** The folder that holds the worktrees and their state files. */
export const worktreesDir = (home) => join(home, "worktrees");
export const stateFile = (home, id) => join(worktreesDir(home), `${id}.json`);

const realOrNull = (path) => { try { return realpathSync(path); } catch { return null; } };
/** True when something is at path but it is a link, or its real path is not the path in its parent's real folder: such
 *  a job folder could lead a removal into another worktree. Nothing at path is fine: a folder deleted by hand. */
export function notOwnFolder(path) {
    let info;
    try { info = lstatSync(path); } catch { return false; }
    return info.isSymbolicLink() || realOrNull(path) !== join(realOrNull(dirname(path)) ?? "", basename(path));
}
/** True for a path kept in a state file as a link of the job: relative, with no ".." part. */
const insidePath = (path) => typeof path === "string" && path !== "" && !isAbsolute(path)
    && !path.split(/[\\/]+/).includes("..");

/** Why a state file read back cannot be the queue's own, or null when it can: discard and integrate remove the folder,
 *  branch and links it names, so each must be one the queue would have made. worktree: a folder
 *  <name>-<id> right in the worktrees folder of this state folder (compared by real path, so a linked or moved state
 *  folder still finds its jobs); branch dotime/<label>-<id>; base a full commit id; baseBranch none or a name that is
 *  no option; links and linkPaths relative paths inside the job's folder. */
export function checkState(home, state) {
    const id = state?.id;
    if (typeof id !== "string" || !ID_RE.test(id)) return "it has no valid id";
    const folder = state.worktree;
    const folderRe = new RegExp(`^[A-Za-z0-9._-]+-${id}$`);
    if (typeof folder !== "string" || !isAbsolute(folder) || !folderRe.test(basename(folder))) {
        return `its folder ${JSON.stringify(folder ?? null)} is not a <name>-${id} job folder`;
    }
    const dir = realOrNull(worktreesDir(home));
    if (!dir || realOrNull(dirname(folder)) !== dir) return `its folder ${folder} is not in ${worktreesDir(home)}`;
    if (notOwnFolder(folder)) return `its folder ${folder} is a link, not a folder the queue made`;
    if (typeof state.branch !== "string" || !new RegExp(`^dotime/[a-z0-9-]+-${id}$`).test(state.branch)) {
        return `its branch ${JSON.stringify(state.branch ?? null)} is not a dotime/<label>-${id} branch`;
    }
    if (typeof state.base !== "string" || !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(state.base)) return "its base is not a commit id";
    if (state.baseBranch != null && (typeof state.baseBranch !== "string" || state.baseBranch.startsWith("-"))) {
        return "its base branch is not a branch name";
    }
    for (const key of ["links", "linkPaths"]) {
        const list = state[key] ?? [];
        if (!Array.isArray(list) || !list.every(insidePath)) return `its ${key} leave the job's folder`;
    }
    return null;
}

/** The state file of an isolated job as it was read, or null when there is none or it does not name this id. */
export function readRawState(home, id) {
    if (!ID_RE.test(id)) return null;
    const state = readJson(stateFile(home, id));
    return state && state.id === id ? state : null;
}

/** The state of an isolated job, or null, also for one that checkState refuses. */
export function readState(home, id) {
    const state = readRawState(home, id);
    return state && checkState(home, state) === null ? state : null;
}
export const writeState = (home, state) => writeJsonAtomic(stateFile(home, state.id), state, 2);
export const dropState = (home, id) => rmSync(stateFile(home, id), { force: true });

/** Every kept isolated job, oldest first. */
export function listStates(home) {
    let names = [];
    try { names = readdirSync(worktreesDir(home)); } catch { return []; }
    return names.filter((name) => /^[0-9a-f]{8}\.json$/.test(name))
        .map((name) => readState(home, name.slice(0, 8))).filter(Boolean)
        .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
}
