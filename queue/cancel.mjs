// The `cancel` command: takes a job out of the queue at once, by the pid `status` shows for it. It writes a request
// file in the cancel folder, naming the `run` process by its pid and start, and sends that process TERM. A waiting run
// that finds its request leaves the line; a running one stops its job the way the run limit does (see run.mjs). Both
// journal the job as cancelled and exit with CANCEL_EXIT. A run that finds no request takes the TERM as before, so a
// TERM from anywhere else still means what it did.
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { clockTime } from "./clock.mjs";
import { readJson, writeJsonAtomic } from "./files.mjs";
import { readWindow } from "./journal-window.mjs";
import { sameProcess } from "./proctree.mjs";
import { PRIVATE_DIR } from "./statedir.mjs";
import { processGone, snapshot } from "./slots.mjs";
import { DAY } from "./units.mjs";

/** The exit code of a `run` whose job was cancelled, waiting or running. */
export const CANCEL_EXIT = 8;
const USAGE_EXIT = 2;
// How long after the grace a cancel waits for the run to end: the run's own backstop comes 5 s after the grace.
const END_WAIT_MS = 10_000;
const STEP_MS = 50;
const PID_HINT = "give the pid of a running or waiting job, as dotime-queue status shows it";

const requestFile = (dirs, pid) => join(dirs.cancels, `${pid}.json`);
const startOf = (entry) => ({
    pid: entry.pid, born: entry.born, ...(entry.ticks !== undefined ? { ticks: entry.ticks, boot: entry.boot } : {}),
});

/** Asks the run process an entry ({ pid, born, ticks?, boot? }) names to cancel its job, by its request file. */
export function askCancel(entry, dirs, now = Date.now()) {
    mkdirSync(dirs.cancels, { recursive: true, mode: PRIVATE_DIR });
    writeJsonAtomic(requestFile(dirs, entry.pid), { ...startOf(entry), at: now });
}

/** The time in ms at which a cancel was asked of this process, owner ({ pid, born, ticks?, boot? }), or null: a request
 *  that names another start is one for an earlier process that had the same pid. */
export function cancelAsked(owner, dirs) {
    if (!dirs.cancels) return null;
    const asked = readJson(requestFile(dirs, owner.pid));
    if (asked?.pid !== owner.pid || asked.born !== owner.born) return null;
    if (asked.ticks !== undefined && owner.ticks !== undefined && asked.ticks !== owner.ticks) return null;
    return Number.isFinite(asked.at) ? asked.at : null;
}

/** Removes the request of this process, owner, and only one that names it. */
export function dropCancel(owner, dirs) {
    if (cancelAsked(owner, dirs) !== null) rmSync(requestFile(dirs, owner.pid), { force: true });
}

// Removes the requests of processes that are gone, so the folder holds no more than the runs being cancelled.
function dropStale(dirs, isGone) {
    let names = [];
    try { names = readdirSync(dirs.cancels); } catch { return; }
    for (const name of names) {
        const file = join(dirs.cancels, name);
        const asked = readJson(file);
        if (!asked || isGone(asked)) rmSync(file, { force: true });
    }
}

/** Whether the process with an entry's pid is still the one that wrote it, judged strictly, as before any signal: its
 *  start in clock ticks on Linux, else its age within a few seconds of the entry's born. Unlike the readers of the
 *  slots, a live process group of the job never makes up for a start that does not match: a `run` that was killed may
 *  leave its job's group behind while its pid goes to an unrelated process. */
export const strictlySame = (entry) => Number.isFinite(entry?.born)
    && sameProcess(entry.pid, entry.born, { strict: true, ticks: entry.ticks, boot: entry.boot });

/** The pid in the words after `cancel`, as { pid }, or { error }. */
export function cancelPid(words) {
    if (!words.length) return { error: "cancel: needs the pid of a running or waiting job, as dotime-queue status shows it" };
    const option = words.find((word) => word.startsWith("-"));
    if (option) return { error: `cancel: takes no options, not ${option.split("=")[0]}` };
    if (words.length > 1) return { error: `cancel: takes one pid, not ${words.length} words` };
    const pid = /^[1-9]\d*$/.test(words[0]) ? Number(words[0]) : NaN;
    if (!Number.isSafeInteger(pid) || pid <= 1) return { error: `cancel: ${JSON.stringify(words[0])} is not a pid; ${PID_HINT}` };
    return { pid };
}

/** The job a pid names in a snapshot: { entry, state, freed } with what it was doing and what cancelling it frees, or
 *  { ended: true, entry } for a slot whose holder is gone and whose group is being stopped, or null. */
export function findJob(snap, pid) {
    const holder = snap.holders.find((h) => h.pid === pid);
    if (holder?.stopping) return { ended: true, entry: holder };
    if (holder) return { entry: holder, state: "running", freed: "its slot is free" };
    const nested = (snap.nested ?? []).find((n) => n.pid === pid);
    if (nested?.waiting) return { entry: nested, state: "waiting for a nested place", freed: "it has left the wait" };
    if (nested) return { entry: nested, state: "running nested", freed: "its nested place is free" };
    const waiting = snap.queue.find((q) => q.pid === pid);
    return waiting ? { entry: waiting, state: "waiting in line", freed: "it has left the line" } : null;
}

/** `cancel <pid>`: cancels the waiting or running job of this state folder that pid names, and waits until its run
 *  has ended. Exits 0 once it has, and also for a job that had already ended; 2 for a usage error and, with a
 *  `refused:` line, for a pid that names no job of this state folder; 1 when the run could not be signalled or still
 *  runs after the grace and the run's own backstop. Before the TERM, and while it waits, the pid must still be the
 *  entry's own process by strictlySame(): an entry with no start is refused with exit 2, and a pid that belongs to
 *  another process now is reported as ended, exit 0, with nothing signalled. ctx: { settings, files, tz }. deps:
 *  { print, say, now, sleep, kill, isGone, isSame }. */
export async function cmdCancel(args, { settings, files, tz }, {
    print, say, now = Date.now, sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
    kill = (pid, signal) => process.kill(pid, signal), isGone = (entry) => processGone(entry), isSame = strictlySame,
} = {}) {
    const read = cancelPid(args.slice(1));
    if (read.error) {
        say(read.error);
        return USAGE_EXIT;
    }
    const { pid } = read;
    const graceMs = settings.limits.killGraceMs;
    const found = findJob(snapshot({ dirs: files, graceMs }), pid);
    if (!found || found.ended) {
        const row = found ? null : lastRowOf(pid, files.journal, now());
        if (found || row) {
            const how = row ? `${row.outcome}${row.exit == null ? "" : `, exit ${row.exit}`}, at ${clockTime(Date.parse(row.endedAt), tz)}`
                : "what it left in its process group is being stopped";
            print(`cancel: "${(found?.entry ?? row).label}", pid ${pid}, already ended: ${how}; nothing to cancel`);
            return 0;
        }
        say(`refused: cancel: pid ${pid} is no running or waiting job in the state folder ${files.home}; `
            + "dotime-queue status lists the jobs and their pids");
        return USAGE_EXIT;
    }
    const { entry, state, freed } = found;
    if (!Number.isFinite(entry.born)) {
        say(`refused: cancel: the entry of "${entry.label}", pid ${pid}, keeps no start time, so its process cannot be told `
            + "from a later one with the same pid; nothing was signalled");
        return USAGE_EXIT;
    }
    if (!isSame(entry)) {
        print(`cancel: "${entry.label}", pid ${pid}, already ended: its run process is gone and pid ${pid} belongs to `
            + "another process now; nothing was signalled, and its entry in the queue is freed once what it left in its process group has ended");
        return 0;
    }
    dropStale(files, isGone);
    askCancel(entry, files, now());
    try {
        kill(pid, "SIGTERM");
    } catch (e) {
        rmSync(requestFile(files, pid), { force: true });
        if (e.code === "ESRCH") {
            print(`cancel: "${entry.label}", pid ${pid}, already ended; nothing to cancel`);
            return 0;
        }
        say(`cancel: could not signal "${entry.label}", pid ${pid} (${e.code ?? e.message})`);
        return 1;
    }
    const gone = () => isGone(entry) || !isSame(entry);
    const until = now() + graceMs + END_WAIT_MS;
    while (!gone() && now() < until) await sleep(STEP_MS);
    if (!gone()) {
        say(`cancel: asked "${entry.label}", pid ${pid}, to stop, but it still runs ${Math.round((graceMs + END_WAIT_MS) / 1000)} s later`);
        return 1;
    }
    rmSync(requestFile(files, pid), { force: true });
    print(`cancelled: "${entry.label}", pid ${pid}, was ${state}; ${freed}`);
    return 0;
}

// The last journal line of the run process pid that ended in the last day, or null.
function lastRowOf(pid, journal, at) {
    let rows = [];
    try { rows = readWindow(journal, { since: at - DAY }).rows; } catch { return null; }
    return rows.filter((row) => row.pid === pid && row.endedAt).at(-1) ?? null;
}
