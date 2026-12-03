// The claim that only one release of a repository runs at a time, in release-locks/, and the holders it names: the
// `release` process, its release job and the step that job runs. Its own module because claims outlive their holders.
import { createHash, randomBytes } from "node:crypto";
import { linkSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { PRIVATE_DIR, PRIVATE_FILE } from "./statedir.mjs";
import { readJson, tempName, writeJsonAtomic } from "./files.mjs";
import { claimHolder, freeBroken } from "./lost.mjs";
import { bootId, startMarks } from "./linux.mjs";
import { alive, sameProcess } from "./proctree.mjs";
import { groupAlive, OWNER, processGone } from "./slots.mjs";

// The claim that only one release of a repository runs at a time: one file per repository (its repoKey) in
// release-locks/, made with a hard link, which only one process can win, and naming the `release` process that holds
// it. The release job adds itself (job) and the process group of the step it runs (step), so the claim stays held
// while any of the three lives: a deploy or a rollback left running by a `release` process that died still holds it,
// and so does one left running by a release job that died, since its `release` process then only marks itself as left.
// A file whose holders are all gone is freed through the same claim as the slot of a cut-off run (lost.mjs), so two
// releases that find it at the same moment cannot both take it, and neither removes the file of a newer holder.
const lockFile = (dir, key) => join(dir, `${createHash("sha256").update(key).digest("hex").slice(0, 16)}.json`);

/** True when the step a claim names ({ pid, pgid, born, ticks?, boot? }: its group leader and that leader's start
 *  marks) has ended. While the leader's pid lives it decides: the same process by its start marks (sameProcess) holds
 *  the claim, a process that was given the pid later does not, so a reused group number never blocks a release. Once
 *  the leader has ended, a group with that number that still has a member is the step's own: the system never gives a
 *  new process the number of a group that still has members. A step kept on another boot is gone. A step without a
 *  start time (pid and born) is gone, since nothing could tell it from a stranger. */
export function stepGone(step, { hasGroup = groupAlive, readBoot = bootId, same = sameProcess, isAlive = alive } = {}) {
    const pid = step?.pid;
    if (!Number.isInteger(pid) || pid <= 1 || step.pgid !== pid || !Number.isFinite(step.born)) return true;
    const here = readBoot();
    if (typeof step.boot === "string" && step.boot && typeof here === "string" && here && here !== step.boot) return true;
    if (isAlive(pid)) return !same(pid, step.born, { ticks: step.ticks, boot: step.boot });
    return !hasGroup(step.pgid);
}

/** The identity of a step the release job has just started as the leader of its own process group, as the claim keeps
 *  it: { pid, pgid, born, ticks?, boot?, name, command, at }. command is the name of the program, never its words. */
export function stepEntry(child, name, argv, { now = Date.now(), marks = startMarks } = {}) {
    return { pid: child.pid, pgid: child.pid, born: now, ...marks(child.pid), name, command: basename(String(argv[0])), at: now };
}

/** True when every holder a claim names is gone: the `release` process, the release job (job) and the step it runs
 *  (step). Each process is judged by processGone(), with its start marks, and the step by stepGone(). */
export function releaseHolderGone(entry, { gone = processGone, groupGone = stepGone } = {}) {
    if (!entry?.left && !gone(entry)) return false;
    if (entry.job && !gone(entry.job)) return false;
    return !entry.step || groupGone(entry.step);
}

/** The holders of a claim that still live, as words for a refusal, such as "the release process pid 120, its deploy
 *  step pid 140 (node)"; the file of the claim is named too, so a claim that is stuck can be found. */
export function holderWords(entry, file, { gone = processGone, groupGone = stepGone } = {}) {
    const live = [];
    if (entry?.pid !== undefined && !entry.left && !gone(entry)) live.push(`the release process pid ${entry.pid}`);
    if (entry?.job && !gone(entry.job)) live.push(`its release job pid ${entry.job.pid}`);
    if (entry?.step && !groupGone(entry.step)) {
        live.push(`its ${entry.step.name ?? "running"} step pid ${entry.step.pid ?? entry.step.pgid}${entry.step.command ? ` (${entry.step.command})` : ""}`);
    }
    return `${live.length ? live.join(", ") : `pid ${entry?.pid ?? "unknown"}`}; the claim is ${file}`;
}

/** Takes the release claim of a repository: { file } when this process holds it now, or { held, claim } with the entry
 *  of the live holder and the path of its file. dirs: { releaseLocks, lost }. key: the repoKey. gone(entry) tells whether the holders have ended. */
export function takeReleaseLock(dirs, key, { now = Date.now(), gone = releaseHolderGone, owner = OWNER, top = key } = {}) {
    mkdirSync(dirs.releaseLocks, { recursive: true, mode: PRIVATE_DIR });
    const file = lockFile(dirs.releaseLocks, key);
    let held = null;
    for (let tries = 0; tries < 3; tries++) {
        const temp = `${tempName(file)}-${randomBytes(4).toString("hex")}`;
        writeFileSync(temp, JSON.stringify({ ...owner, at: now, repo: key, top }), { mode: PRIVATE_FILE });
        try {
            linkSync(temp, file);
            return { file };
        } catch { /* another release holds it, or held it */ } finally { rmSync(temp, { force: true }); }
        held = readJson(file);
        if (!held) {
            freeBroken(file, dirs.lost, now);
            continue;
        }
        if (!gone(held)) return { held, claim: file };
        const won = claimHolder(file, held, dirs.lost);
        if (won) rmSync(won.claim, { force: true });
    }
    return { held: held ?? {}, claim: file };
}

/** The entry of the process that holds the release claim of a repository (its repoKey), or null. */
export const releaseLockHolder = (dirs, key) => readJson(lockFile(dirs.releaseLocks, key));

/** Adds fields to the release claim of a repository, or with a value of null removes them, while the claim is still
 *  the one of the `release` process holder ({ pid, born }); the file is replaced whole, so a reader never meets half of
 *  it. Returns whether it was written. Never throws. */
export function updateReleaseLock(dirs, key, holder, fields) {
    const file = lockFile(dirs.releaseLocks, key);
    const entry = readJson(file);
    if (!entry || entry.pid !== holder?.pid || entry.born !== holder?.born) return false;
    const next = { ...entry };
    for (const [name, value] of Object.entries(fields)) {
        if (value === null) delete next[name];
        else next[name] = value;
    }
    try {
        writeJsonAtomic(file, next);
        return true;
    } catch { return false; }
}

/** Lets go of the release claim, but only while this process holds it. While the release job or the step it started
 *  still lives (a job that died mid-deploy leaves its relay and the deploy running), the file stays and this process
 *  only marks itself as left, so the claim is held by them alone and the next release frees it through
 *  releaseHolderGone() once they have ended. Otherwise the file is removed. The mark is written while this process
 *  still lives, so no other release can free the file in between. Never throws. */
export function dropReleaseLock(file, pid = process.pid, { gone = processGone, groupGone = stepGone } = {}) {
    const entry = file ? readJson(file) : null;
    if (entry?.pid !== pid) return;
    const others = (entry.job && !gone(entry.job)) || (entry.step && !groupGone(entry.step));
    if (!others) return void rmSync(file, { force: true });
    if (entry.left) return;
    try { writeJsonAtomic(file, { ...entry, left: true }); } catch { /* the holders it names still decide */ }
}
