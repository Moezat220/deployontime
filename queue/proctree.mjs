// Process trees and signals: which processes make up a job, and how a job or a process group is told to stop.
// Every walk over a process table and every group signal of the queue goes through here.
import { probeProcessAges, probeProcessState, probeProcessTree } from "./probes.mjs";
import { parseElapsed, psRows } from "./ps.mjs";
import { bootId, startTicks } from "./linux.mjs";

// The longest chain of parents followed, so a damaged table can never keep a walk going.
const MAX_DEPTH = 64;
// How far apart two start times may be and still name the same process.
const SAME_START_MS = 5000;

/** True while a process with this pid exists. EPERM: it exists but belongs to another user. */
export function alive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) { return e.code === "EPERM"; }
}

/** True when the process with this pid has ended and only waits for its parent to reap it: a zombie, which alive()
 *  still finds. False when ps has no answer. state: the ps reading of a pid (probeProcessState). */
export const zombie = (pid, { state = probeProcessState } = {}) => String(state(pid) ?? "").trim().startsWith("Z");

/** Whether the process with this pid started at the given clock tick since boot (see startTicks) of the given boot
 *  (see bootId): false when the given boot and this one are both known and differ, since a process of another boot
 *  has ended (a pid and its ticks may come again after a restart); else true or false, or null when ticks or boot is
 *  not given, when this boot cannot be read, or when the pid's own ticks cannot be read, as on macOS. */
export function sameTicks(pid, { ticks, boot } = {}, { readTicks = startTicks, readBoot = bootId } = {}) {
    const known = (id) => typeof id === "string" && id !== "";
    const here = readBoot();
    if (known(boot) && known(here) && here !== boot) return false;
    if (!Number.isInteger(ticks) || !known(boot) || !known(here)) return null;
    const own = readTicks(pid);
    return Number.isInteger(own) ? own === ticks : null;
}

/** True while the process with this pid is the one that wrote startedAt (ms) when it began: a pid that a later
 *  process was given counts as gone. ages: pid to seconds run, as `ps` reports it. strict: when the start time or the
 *  age cannot be read, answer false instead of true; used before sending a signal, so a stranger is never stopped.
 *  group: the process group the process belongs to. On Linux `ps` counts an age from the boot, so after the wall
 *  clock is set by more than a few seconds every live process seems to have started at another time; without strict,
 *  a live pid whose age alone disagrees still counts as the same while its group has a member (hasGroup). ticks: the
 *  start of the process in clock ticks since boot, kept on Linux (startTicks), and boot the boot they count from
 *  (bootId); when both are given, the boot is this one (readBoot) and the pid's own ticks can be read (readTicks), the
 *  ticks alone decide, whatever the wall clock says. A process kept with another boot than this one is gone, also when
 *  strict and whatever its age; only when either boot is unknown does the age decide. */
export function sameProcess(pid, startedAt, {
    isAlive = alive, ages = (pids) => parseElapsed(probeProcessAges(pids)), strict = false, group, hasGroup = (pgid) => alive(-pgid), now = Date.now(),
    ticks, boot, readTicks = startTicks, readBoot = bootId,
} = {}) {
    if (!Number.isInteger(pid) || pid <= 1 || !isAlive(pid)) return false;
    const same = sameTicks(pid, { ticks, boot }, { readTicks, readBoot });
    if (same !== null) return same;
    if (!Number.isFinite(startedAt)) return !strict;
    const seconds = ages([pid]).get(pid);
    if (seconds === undefined && strict) return false;
    // ps counts whole seconds, and the runner writes its start a moment after it began.
    if (seconds === undefined || Math.abs(now - seconds * 1000 - startedAt) <= SAME_START_MS + 1000) return true;
    return !strict && Number.isInteger(group) && group > 1 && hasGroup(group);
}

/** An index over process rows ({ pid, ppid }): byPid and children (parent pid to child pids). Build it once to walk
 *  a large table many times; every walk below also takes the rows themselves. */
export function treeIndex(rows) {
    const byPid = new Map();
    const children = new Map();
    for (const row of rows) {
        byPid.set(row.pid, row);
        (children.get(row.ppid) ?? children.set(row.ppid, []).get(row.ppid)).push(row.pid);
    }
    return { byPid, children };
}
const indexOf = (table) => (table instanceof Array ? treeIndex(table) : table);

/** The root pids and every process below them by parent pid, as a Set. */
export function descendants(table, rootPids) {
    const { children } = indexOf(table);
    const found = new Set(rootPids);
    const todo = [...found];
    while (todo.length) {
        for (const child of children.get(todo.pop()) ?? []) {
            if (found.has(child)) continue;
            found.add(child);
            todo.push(child);
        }
    }
    return found;
}

/** The row of pid and the rows of its parents, nearest first. Stops at a pid missing from the table, at a pid seen
 *  before, and after MAX_DEPTH rows. */
export function ancestors(table, pid) {
    const { byPid } = indexOf(table);
    const chain = [];
    const seen = new Set();
    for (let row = byPid.get(pid); row && !seen.has(row.pid) && chain.length < MAX_DEPTH; row = byPid.get(row.ppid)) {
        seen.add(row.pid);
        chain.push(row);
    }
    return chain;
}

// The pids of a job: its group members, then everything below them by parent pid, which also catches children
// that started a group of their own.
function jobPids(leader, rows) {
    const members = rows.filter((row) => row.pgid === leader).map((row) => row.pid);
    return descendants(rows, [leader, ...members]);
}

/** The pids of a job, from the given `ps` text or a fresh listing. */
export function treePids(leader, ps = null) {
    return [...jobPids(leader, psRows(ps ?? probeProcessTree()))];
}

/** Returns null for a holder whose leader process is not listed, else the CPU seconds of all its processes. */
export function jobCpu(holder, rows) {
    const leader = holder.pgid ?? holder.pid;
    if (!rows.some((row) => row.pid === leader)) return null;
    const pids = jobPids(leader, rows);
    return Math.round(rows.reduce((sum, row) => sum + (pids.has(row.pid) ? row.cpu : 0), 0) * 100) / 100;
}

const sendSignal = (pid, signal) => process.kill(pid, signal);

/** Sends a signal to a whole process group. Returns { sent: true }, or { sent: false, code } with the error code:
 *  ESRCH when the group is gone, EPERM when it belongs to another user. */
export function signalGroup(pgid, signal, kill = sendSignal) {
    try {
        kill(-pgid, signal);
        return { sent: true };
    } catch (e) { return { sent: false, code: e.code ?? String(e.message) }; }
}

/** Signals a job: the group as a whole first, then each process of the job. A group or process that is gone
 *  already is passed over. Returns { pids, refused }: the pids it signalled, and one text for each signal that was
 *  refused, such as "pid 4101 (EPERM)". opts: ps, the `ps` text to walk instead of a fresh listing; kill. */
export function killTree(leader, signal, { ps = null, kill = sendSignal } = {}) {
    const pids = treePids(leader, ps);
    const refused = [];
    const group = signalGroup(leader, signal, kill);
    if (!group.sent && group.code !== "ESRCH") refused.push(`group ${leader} (${group.code})`);
    for (const pid of pids) {
        try {
            kill(pid, signal);
        } catch (e) {
            if (e.code !== "ESRCH") refused.push(`pid ${pid} (${e.code ?? e.message})`);
        }
    }
    return { pids, refused };
}

/** The start time of each pid in ms, from ages in seconds as parseElapsed gives them. */
const startTimes = (ages, now) => new Map([...ages].map(([pid, seconds]) => [pid, now - seconds * 1000]));

/** Sends TERM to a process group, waits graceMs, then sends KILL to the listed processes that are still there.
 *  The start time of each process is read when the stop begins and again after the grace: a pid that now has
 *  another start time is another process that was given the same number, and gets no KILL. A pid still alive that has
 *  no reading at the start, or when ps gives no answer at all after the grace, gets no KILL either: it cannot be told apart
 *  from another process, so the stop counts as failed. Returns { stopped: true }, or { stopped: false, why } when a
 *  signal was refused or a pid was left for want of a reading. A group that is already gone counts as stopped. ages(pids): a Map of pid to age in seconds. */
export async function stopGroup(pgid, procs, {
    graceMs, isAlive = alive, kill = sendSignal, ages = (pids) => parseElapsed(probeProcessAges(pids)), now = Date.now,
}) {
    const pids = procs.map((proc) => proc.pid);
    const before = startTimes(ages(pids), now());
    const term = signalGroup(pgid, "SIGTERM", kill);
    if (!term.sent && term.code !== "ESRCH") return { stopped: false, why: `TERM refused (${term.code})` };
    await new Promise((done) => setTimeout(done, graceMs));
    const checked = pids.filter((pid) => before.has(pid));
    const after = startTimes(checked.length ? ages(checked) : new Map(), now());
    // ps counts whole seconds, and the two readings are a grace apart.
    const samePid = (pid) => after.has(pid) && Math.abs(after.get(pid) - before.get(pid)) <= 2000;
    // An empty second reading is no answer from ps, not a sign that every process is gone.
    const noSecond = checked.length > 0 && after.size === 0;
    const refused = [], unread = [];
    for (const proc of procs) {
        if (!isAlive(proc.pid)) continue;
        if (!before.has(proc.pid) || noSecond) { unread.push(proc.pid); continue; }
        if (!samePid(proc.pid)) continue;
        try {
            kill(proc.pid, "SIGKILL");
        } catch (e) {
            if (e.code !== "ESRCH") refused.push(`${proc.pid} (${e.code ?? e.message})`);
        }
    }
    const why = [
        refused.length ? `KILL refused for pid ${refused.join(", ")}` : null,
        unread.length ? `no start time could be read for pid ${unread.join(", ")}, so no KILL was sent` : null,
    ].filter(Boolean);
    return why.length ? { stopped: false, why: why.join("; ") } : { stopped: true };
}

/** Stops what is left in a job's process group once the wrapper that led it has ended: TERM to the group, then KILL
 *  once graceMs have passed with a member still there. The group is looked at every stepMs with sleep(ms). Returns
 *  null when the group had no member left, else { stoppedBy } with the signal that ended it, or { stoppedBy: null,
 *  refused } with the text of the signal that was refused. A group of another user counts as having members. */
export async function stopLeftGroup(pgid, { graceMs, sleep, kill = sendSignal, stepMs = 50 }) {
    const present = () => {
        const probe = signalGroup(pgid, 0, kill);
        return probe.sent || probe.code === "EPERM";
    };
    if (!present()) return null;
    const term = signalGroup(pgid, "SIGTERM", kill);
    if (!term.sent && term.code !== "ESRCH" && term.code !== "EPERM") return { stoppedBy: null, refused: `TERM refused for group ${pgid} (${term.code})` };
    for (let waited = 0; waited < graceMs && present(); waited += stepMs) await sleep(Math.min(stepMs, graceMs - waited));
    if (!present()) return { stoppedBy: "SIGTERM" };
    const last = signalGroup(pgid, "SIGKILL", kill);
    if (!last.sent && last.code !== "ESRCH") return { stoppedBy: null, refused: `KILL refused for group ${pgid} (${last.code})` };
    return { stoppedBy: "SIGKILL" };
}
