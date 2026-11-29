// The `cancel` command: takes a job out of the queue at once, by the pid `status` shows for it. It writes a request
// file in the cancel folder, naming the `run` process by its pid and start, and sends that process TERM. A waiting run
// that finds its request leaves the line; a running one stops its job the way the run limit does (see run.mjs). Both
// journal the job as cancelled and exit with CANCEL_EXIT. A run that finds no request takes the TERM as before, so a
// TERM from anywhere else still means what it did. The MCP tool queue_cancel cancels through cancelJob() as well.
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

/** How a run ended, from its journal row: "<outcome>, exit <n>, at <time>". */
export const endedHow = (row, tz) => `${row.outcome}${row.exit == null ? "" : `, exit ${row.exit}`}, at ${clockTime(Date.parse(row.endedAt), tz)}`;

/** Cancels the waiting or running job of this state folder that pid names, and waits until its run has ended. Gives
 *  { exit, line, out, end, label?, state?, freed? }: line is the one line to show, on stdout when out is true, else on
 *  stderr; end is "cancelled", "ended" (the job had already ended: exit 0), "refused" (exit 2, the line starts with
 *  `refused:`) or "failed" (exit 1: the run could not be signalled or still runs after the grace and the run's own
 *  backstop). Before the TERM, and while it waits, the pid must still be the entry's own process by strictlySame(): an
 *  entry with no start is refused, and a pid that belongs to another process now is reported as ended, with nothing
 *  signalled. ctx: { settings, files, tz }. deps: { now, sleep, kill, isGone, isSame, owns, lister }: owns(entry), when
 *  given, must be true of the entry the pid names before anything is signalled, else the answer is end "other" with
 *  no line; lister is the command a refusal points to for the list of jobs. Both `dotime-queue cancel` and the MCP
 *  tool queue_cancel cancel through this. */
export async function cancelJob(pid, { settings, files, tz }, {
    now = Date.now, sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
    kill = (pid, signal) => process.kill(pid, signal), isGone = (entry) => processGone(entry), isSame = strictlySame,
    owns = null, lister = "dotime-queue status",
} = {}) {
    const graceMs = settings.limits.killGraceMs;
    const found = findJob(snapshot({ dirs: files, graceMs }), pid);
    const ended = (label, line) => ({ exit: 0, out: true, end: "ended", label, line });
    const refused = (label, line) => ({ exit: USAGE_EXIT, out: false, end: "refused", ...(label === null ? {} : { label }), line });
    const failed = (label, line) => ({ exit: 1, out: false, end: "failed", label, line });
    if (!found || found.ended) {
        const row = found ? null : lastRowOf(pid, files.journal, now());
        if (found || row) {
            const how = row ? endedHow(row, tz) : "what it left in its process group is being stopped";
            const label = (found?.entry ?? row).label;
            return ended(label, `cancel: "${label}", pid ${pid}, already ended: ${how}; nothing to cancel`);
        }
        return refused(null, `refused: cancel: pid ${pid} is no running or waiting job in the state folder ${files.home}; `
            + `${lister} lists the jobs and their pids`);
    }
    const { entry, state, freed } = found;
    if (owns && !owns(entry)) return { exit: 0, out: true, end: "other", label: entry.label, line: "" };
    if (!Number.isFinite(entry.born)) {
        return refused(entry.label, `refused: cancel: the entry of "${entry.label}", pid ${pid}, keeps no start time, so its process `
            + "cannot be told from a later one with the same pid; nothing was signalled");
    }
    if (!isSame(entry)) {
        return ended(entry.label, `cancel: "${entry.label}", pid ${pid}, already ended: its run process is gone and pid ${pid} belongs to `
            + "another process now; nothing was signalled, and its entry in the queue is freed once what it left in its process group has ended");
    }
    dropStale(files, isGone);
    askCancel(entry, files, now());
    try {
        kill(pid, "SIGTERM");
    } catch (e) {
        rmSync(requestFile(files, pid), { force: true });
        if (e.code === "ESRCH") return ended(entry.label, `cancel: "${entry.label}", pid ${pid}, already ended; nothing to cancel`);
        return failed(entry.label, `cancel: could not signal "${entry.label}", pid ${pid} (${e.code ?? e.message})`);
    }
    const gone = () => isGone(entry) || !isSame(entry);
    const until = now() + graceMs + END_WAIT_MS;
    while (!gone() && now() < until) await sleep(STEP_MS);
    if (!gone()) {
        return failed(entry.label, `cancel: asked "${entry.label}", pid ${pid}, to stop, but it still runs `
            + `${Math.round((graceMs + END_WAIT_MS) / 1000)} s later`);
    }
    rmSync(requestFile(files, pid), { force: true });
    return { exit: 0, out: true, end: "cancelled", label: entry.label, state, freed, line: `cancelled: "${entry.label}", pid ${pid}, was ${state}; ${freed}` };
}

/** `cancel <pid>`: cancelJob() for the pid in the words, with its line printed. Exits 0 once the run has ended, and
 *  also for a job that had already ended; 2 for a usage error and, with a `refused:` line, for a pid that names no job
 *  of this state folder or an entry with no start; 1 when the run could not be signalled or still runs after the grace
 *  and the run's own backstop. ctx: { settings, files, tz }. deps: { print, say } and those of cancelJob(). */
export async function cmdCancel(args, ctx, { print, say, ...deps } = {}) {
    const read = cancelPid(args.slice(1));
    if (read.error) {
        say(read.error);
        return USAGE_EXIT;
    }
    const done = await cancelJob(read.pid, ctx, deps);
    (done.out ? print : say)(done.line);
    return done.exit;
}

// The last journal line of the run process pid that ended in the last day, or null.
function lastRowOf(pid, journal, at) {
    let rows = [];
    try { rows = readWindow(journal, { since: at - DAY }).rows; } catch { return null; }
    return rows.filter((row) => row.pid === pid && row.endedAt).at(-1) ?? null;
}
