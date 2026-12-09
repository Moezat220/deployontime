// The `cancel` command: takes a job out of the queue at once, by the pid `status` shows for it. It writes a request
// file in the cancel folder, naming the `run` process by its pid and start, and sends that process TERM. A waiting run
// that finds its request leaves the line; a running one stops its job the way the run limit does (see run.mjs). Both
// journal the job as cancelled and exit with CANCEL_EXIT. A run that finds no request takes the TERM as before, so a
// TERM from anywhere else still means what it did. The MCP tool queue_cancel cancels through cancelJob() as well.
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { clockTime } from "./clock.mjs";
import { CANCEL_EXIT } from "./exit-codes.mjs";
import { dropOldTemp, readJson, writeJsonAtomic } from "./files.mjs";
import { readWindow } from "./journal-window.mjs";
import { bootId, startTicks } from "./linux.mjs";
import { alive, sameProcess, sameTicks } from "./proctree.mjs";
import { parseElapsed } from "./ps.mjs";
import { probeProcessAges } from "./probes.mjs";
import { PRIVATE_DIR } from "./statedir.mjs";
import { snapshot } from "./slots.mjs";
import { DAY } from "./units.mjs";

/** The exit code of a `run` whose job was cancelled, waiting or running: the one in force, see exit-codes.mjs. */
export { CANCEL_EXIT };
const USAGE_EXIT = 2;
// How long after the grace a cancel waits for the run to end: the run's own backstop comes 5 s after the grace.
const END_WAIT_MS = 10_000;
// How long a cancel looks again, before its TERM, while the process list cannot be read.
const BEFORE_WAIT_MS = 2_000;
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

// Removes the requests named for a pid that no process has any more, without reading them, so the folder holds no
// more than the runs being cancelled. A request named for a live pid is left: it is either that run's own, or one for
// an earlier process with the same pid, which cancelAsked() never matches and the next cancel of that pid replaces.
// The temporary file of a request, <pid>.json.tmp-<writer pid>, goes once it is older than STALE_TEMP_MS, as a cancel
// killed between its write and its rename leaves it behind; a younger one is a write still in progress and stays.
// Any other name is left as well.
function dropStale(dirs, isAlive, now) {
    let names = [];
    try { names = readdirSync(dirs.cancels); } catch { return; }
    for (const name of names) {
        if (/^[1-9]\d*\.json\.tmp-[1-9]\d*$/.test(name)) {
            dropOldTemp(join(dirs.cancels, name), now);
            continue;
        }
        const pid = /^([1-9]\d*)\.json$/.exec(name)?.[1];
        if (pid && !isAlive(Number(pid))) rmSync(join(dirs.cancels, name), { force: true });
    }
}

/** What one look at the process of an entry ({ pid, born, ticks?, boot? }) tells, before a cancel's TERM and while it
 *  waits for the run to end: "gone" when no process has its pid, "other" when its pid names a process with another
 *  start, "same" while it is the entry's own process, and null when that is not known yet: a reading of ps that failed
 *  or came back empty is never taken for the end of the run, nor for another process. It judges strictly: its start in
 *  clock ticks on Linux, else its age within a few seconds of the entry's born. Unlike the readers of the slots, a live
 *  process group of the job never makes up for a start that does not match: a `run` that was killed may leave its
 *  job's group behind while its pid goes to an unrelated process. deps: { isAlive, ages, readTicks, readBoot,
 *  now }, ages(pids) giving a Map of pid to seconds run. */
export function lookAt(entry, {
    isAlive = alive, ages = (pids) => parseElapsed(probeProcessAges(pids)), readTicks = startTicks, readBoot = bootId,
    now = Date.now(),
} = {}) {
    if (!isAlive(entry.pid)) return "gone";
    const ticks = sameTicks(entry.pid, entry, { readTicks, readBoot });
    if (ticks !== null) return ticks ? "same" : "other";
    const read = ages([entry.pid]);
    if (!read.has(entry.pid)) return null;
    const same = sameProcess(entry.pid, entry.born, { strict: true, isAlive: () => true, ages: () => read, readTicks: () => null, now });
    return same ? "same" : "other";
}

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
 *  `refused:`) or "failed" (exit 1: the process list could not be read before the TERM, the run could not be
 *  signalled, or it still runs after the grace and the run's own backstop; its request is removed then, so a run that
 *  has not taken the TERM as a cancel takes a later TERM as a plain stop, while a running job that did goes on
 *  stopping as cancelled). Before the TERM, lookBefore(entry) must say "same": an entry with no start is refused, a
 *  pid that is gone or belongs to another process now is reported as ended, with nothing signalled, and a look that
 *  gives null is asked again for up to 2 s, then exits 1 with nothing signalled. While it waits, the run has ended
 *  once look(entry) says "gone" or "other"; a look that gives null is not known yet. ctx: { settings, files, tz }.
 *  deps: { now, sleep, kill, isAlive, lookBefore, look, owns, lister }: isAlive(pid) says which requests of ended runs to drop; owns(entry), when
 *  given, must be true of the entry the pid names before anything is signalled, else the answer is end "other" with
 *  no line; lister is the command a refusal points to for the list of jobs. Both `dotime-queue cancel` and the MCP
 *  tool queue_cancel cancel through this. */
export async function cancelJob(pid, { settings, files, tz }, {
    now = Date.now, sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
    kill = (pid, signal) => process.kill(pid, signal), isAlive = alive, lookBefore = (entry) => lookAt(entry), look = (entry) => lookAt(entry),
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
    let first = lookBefore(entry);
    for (const until = now() + BEFORE_WAIT_MS; first === null && now() < until;) {
        await sleep(STEP_MS);
        first = lookBefore(entry);
    }
    if (first === null) {
        return failed(entry.label, `cancel: could not tell whether pid ${pid} is still the run of "${entry.label}", `
            + "as the process list could not be read; nothing was signalled");
    }
    if (first === "gone") return ended(entry.label, `cancel: "${entry.label}", pid ${pid}, already ended; nothing to cancel`);
    if (first !== "same") {
        return ended(entry.label, `cancel: "${entry.label}", pid ${pid}, already ended: its run process is gone and pid ${pid} belongs to `
            + "another process now; nothing was signalled, and its entry in the queue is freed once what it left in its process group has ended");
    }
    dropStale(files, isAlive, now());
    askCancel(entry, files, now());
    try {
        kill(pid, "SIGTERM");
    } catch (e) {
        rmSync(requestFile(files, pid), { force: true });
        if (e.code === "ESRCH") return ended(entry.label, `cancel: "${entry.label}", pid ${pid}, already ended; nothing to cancel`);
        return failed(entry.label, `cancel: could not signal "${entry.label}", pid ${pid} (${e.code ?? e.message})`);
    }
    const over = () => ["gone", "other"].includes(look(entry));
    const until = now() + graceMs + END_WAIT_MS;
    let done = over();
    while (!done && now() < until) {
        await sleep(STEP_MS);
        done = over();
    }
    if (!done) {
        dropCancel(startOf(entry), files);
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
