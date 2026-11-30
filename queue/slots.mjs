// Slots, the waiting line, the nested runs and their places, stored as small JSON files in the state folder so
// unrelated processes can share them without a server. A slot, and a nested run's place under its parent job, is
// claimed with a hard link, which only one process can win. Every file is written under a temporary name and then
// moved into place, so a reader never meets half a file.
import { linkSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { PRIVATE_DIR, PRIVATE_FILE } from "./statedir.mjs";
import { join } from "node:path";
import { probeGroupUsers, probeProcessAges } from "./probes.mjs";
import { parseElapsed } from "./ps.mjs";
import { alive, sameProcess, sameTicks } from "./proctree.mjs";
import { bootId, startMarks, startTicks } from "./linux.mjs";
import { dropOldTemp, readJson, tempName, writeJsonAtomic } from "./files.mjs";
import { claimBase, claimHolder, finishAbandoned, freeBroken, GROUP_END, recordLost } from "./lost.mjs";
import { DEFAULTS } from "./settings.mjs";

// When this process started (wall clock, ms). Its own entries carry it, so a reader can tell this process from a newer
// one that was given the same pid after it ended without cleaning up.
export const BORN = Math.round(Date.now() - process.uptime() * 1000);
/** On Linux, when this process started in clock ticks since boot and the boot they count from, { ticks, boot }
 *  (startMarks); an empty object elsewhere. Its own entries carry them, which a change of the wall clock cannot move. */
export const MARKS = startMarks(process.pid);
const SAME_START_MS = 5000;
const bornOf = (pid) => (pid === process.pid ? { born: BORN, ...MARKS } : {});
/** The identity fields of this process, { pid, born, ticks?, boot? }, as its entries and the schedule lock carry them. */
export const OWNER = { pid: process.pid, ...bornOf(process.pid) };
// Only a pid above 1 can name a holder: 0 and 1 are never a job, and a kill sent to 0 reaches the sender's own group.
const holderPid = (pid) => Number.isInteger(pid) && pid > 1;

/** Seconds each of the given processes has run, by pid. */
const processAges = (pids) => parseElapsed(probeProcessAges(pids));
const isEntryName = (name) => name.endsWith(".json");
// dirs: the slots and waitingLine folders, as paths() names them.
function makeDirs(dirs) {
    mkdirSync(dirs.slots, { recursive: true, mode: PRIVATE_DIR });
    mkdirSync(dirs.waitingLine, { recursive: true, mode: PRIVATE_DIR });
}
/** True while a process group with this id has a member. */
export const groupAlive = (pgid) => alive(-pgid);
// An entry whose pid now belongs to a process that started at another time than the entry says. On Linux `ps` counts
// a process's age from the boot, so after the wall clock is set by more than a few seconds every live process seems
// to have started at another time: an entry of a job that started its command (it has the job's process group, pgid)
// counts as reused only once that group is gone too. An entry that keeps ticks and their boot (Linux) is judged by the
// ticks alone while the boot is this one and the pid's own can be read: equal ticks are the same process whatever the
// clock says, other ticks a reused pid. read: { readTicks, readBoot }.
function pidReused(data, seconds, now, hasGroup = groupAlive, read = {}) {
    const same = sameTicks(data.pid, data, read);
    if (same !== null) return !same;
    if (seconds === undefined || Math.abs(now - seconds * 1000 - data.born) <= SAME_START_MS) return false;
    return !(Number.isInteger(data.pgid) && data.pgid > 1 && hasGroup(data.pgid));
}
/** True when the process an entry ({ pid, born, ticks?, boot?, pgid? }) names has ended, or its pid now names a process that
 *  started at another time (see pidReused). A pid that is not a whole number above 1 names no process. */
export function processGone(entry, {
    isAlive = alive, ages = processAges, now = Date.now(), hasGroup = groupAlive, readTicks = startTicks, readBoot = bootId,
} = {}) {
    if (!holderPid(entry?.pid) || !isAlive(entry.pid)) return true;
    const same = sameTicks(entry.pid, entry, { readTicks, readBoot });
    if (same !== null) return !same;
    return Number.isFinite(entry.born) && pidReused(entry, ages([entry.pid]).get(entry.pid), now, hasGroup, { readTicks: () => null, readBoot });
}
// Frees the file of a holder that is gone through the same claim as a lost run (lost.mjs), so a reader with an old
// reading never removes the file of a newer holder; a file that could not be read is freed by freeBroken(). Without a
// claims folder the file is just removed.
function freeHolder(file, data, dirs, now) {
    if (!dirs.lost) return rmSync(file, { force: true });
    if (!data) return freeBroken(file, dirs.lost, now);
    const won = claimHolder(file, data, dirs.lost);
    if (won) rmSync(won.claim, { force: true });
}
/** The rows of `ps -Ao pid=,pgid=,uid=,stat=` text, as { pid, pgid, uid }. A zombie, which has ended and only waits to
 *  be reaped, is left out, as are lines that do not start with three numbers. */
export function parseGroupUsers(text) {
    const rows = [];
    for (const line of String(text).split("\n")) {
        const [pid, pgid, uid, stat = ""] = line.trim().split(/\s+/);
        const row = { pid: Number(pid), pgid: Number(pgid), uid: Number(uid) };
        if (Object.values(row).every(Number.isInteger) && !stat.startsWith("Z")) rows.push(row);
    }
    return rows;
}

/** The pids of this user's processes still in the process group of a slot holder that is gone, but only while that
 *  group is provably the one its job ran in; else none. entry: the slot entry, with pgid and leader ({ born, ticks?,
 *  boot? }, the start of the wrapper that led the group). While a group has a member no new process can be given its
 *  id, so with the leader gone the members are the job's own. A live process with the leader's pid counts only when
 *  its start is the leader's (sameProcess, strict); any other is a new process, and a group it leads is a new group
 *  that is never signalled. deps: { isAlive, ages, now, readTicks, readBoot, readGroup, uid }: readGroup gives the
 *  rows of parseGroupUsers(), uid is this user's. */
export function oldGroupMembers(entry, { isAlive, ages, now, readTicks, readBoot, readGroup, uid }) {
    const pgid = entry?.pgid;
    if (!holderPid(pgid)) return [];
    if (isAlive(pgid)) {
        const leader = entry.leader;
        if (!leader || !Number.isFinite(leader.born)) return [];
        const same = sameProcess(pgid, leader.born, { isAlive, ages, now, strict: true, ticks: leader.ticks, boot: leader.boot, readTicks, readBoot });
        if (!same) return [];
    }
    return readGroup().filter((row) => row.pgid === pgid && row.uid === uid && row.pid !== process.pid).map((row) => row.pid);
}

const signalEach = (pids, signal, kill) => {
    for (const pid of pids) {
        try { kill(pid, signal); } catch { /* gone already */ }
    }
};

// What `status` shows of a stop under way: { termAt, killAt } once KILL was sent, else { termAt, killDue }, in ms.
function stopTimes(note, graceMs) {
    const termAt = Number.isFinite(note.termAt) ? note.termAt : null;
    if (Number.isFinite(note.killAt)) return { termAt, killAt: note.killAt };
    return { termAt, killDue: termAt === null ? null : termAt + graceMs };
}

/** Stops what a slot holder that is gone left in its process group, one step for each look (see snapshot): TERM to
 *  the members first, KILL once graceMs have passed, and the slot is held until the group is empty. The steps are
 *  noted in the claims folder under the run's claim name with GROUP_END, created by one finder only. Returns { hold:
 *  true, stop } while the slot stays held, stop from stopTimes(), else { hold: false } with leftInGroup when something was stopped: { stoppedBy }
 *  with the last signal sent, or { stoppedBy: null, refused } when members are still there graceMs after KILL. */
function stopLeftInGroup(data, dirs, now, deps) {
    const pids = oldGroupMembers(data, deps);
    const note = join(dirs.lost, `${claimBase(data)}${GROUP_END}`);
    const seen = readJson(note);
    if (!pids.length) {
        if (!seen) return { hold: false };
        return { hold: false, note, leftInGroup: { stoppedBy: seen.killAt ? "SIGKILL" : "SIGTERM" } };
    }
    if (!seen) {
        try {
            mkdirSync(dirs.lost, { recursive: true, mode: PRIVATE_DIR });
            writeFileSync(note, JSON.stringify({ pgid: data.pgid, termAt: now }), { flag: "wx", mode: PRIVATE_FILE });
        } catch {
            // Another finder noted it a moment ago, or the note cannot be made.
            return { hold: true, stop: stopTimes(readJson(note) ?? { termAt: now }, deps.graceMs) };
        }
        signalEach(pids, "SIGTERM", deps.kill);
        return { hold: true, stop: stopTimes({ termAt: now }, deps.graceMs) };
    }
    if (!Number.isFinite(seen.killAt)) {
        if (now - seen.termAt >= deps.graceMs) {
            try { writeJsonAtomic(note, { ...seen, killAt: now }); } catch { /* the KILL is sent all the same */ }
            signalEach(pids, "SIGKILL", deps.kill);
            return { hold: true, stop: stopTimes({ ...seen, killAt: now }, deps.graceMs) };
        }
        return { hold: true, stop: stopTimes(seen, deps.graceMs) };
    }
    if (now - seen.killAt < deps.graceMs) return { hold: true, stop: stopTimes(seen, deps.graceMs) };
    return { hold: false, note, leftInGroup: { stoppedBy: null, refused: `KILL did not end pid ${pids.join(", ")} of group ${data.pgid}` } };
}

const lineOrder = (a, b) => Number(!!b.priority) - Number(!!a.priority) || a.at - b.at || a.pid - b.pid;

/** Returns { holders, queue }: the jobs holding a slot, and the line in start order; each entry carries the path of
 *  its file. When dirs names a nested folder, nested lists the nested runs too, and when it names a places folder,
 *  places lists the places nested runs hold. Entries of dead processes, and
 *  entries whose pid now belongs to a process that started later, are left out. Only with prune are their files, and
 *  abandoned temporary files, deleted and the slot and line folders created: a job that waits for a slot prunes, so
 *  the slot of a dead job comes free; `status` and other readers change nothing else. The one exception is a slot
 *  whose holder is gone after its command had started: with lost (by default when dirs names the lost and journal
 *  files, as paths() does) its run is recorded as lost, once, and its slot file goes (see lost.mjs). Slot and place
 *  files are freed through the same claim, so an old reading never frees the file of a newer holder. Before that, what
 *  such a holder left running in its process group is stopped (stopLeftInGroup): TERM, then KILL graceMs later, and
 *  the slot stays held, its entry among the holders with stopping and stop (the times of stopTimes), until the group
 *  is empty; its lost line then gets
 *  leftInGroup. readGroup, kill and uid are the process table, the signal sender and this user, for tests. hasGroup: whether
 *  a process group still has a member, readTicks the start of a pid in clock ticks and readBoot this boot's id (see
 *  pidReused). An entry
 *  whose pid is not a whole number above 1 names no holder and is freed like one that is gone. freed(file) is called
 *  for each entry this reading frees, so a waiting job knows the change was its own. */
export function snapshot({
    dirs, isAlive = alive, ages = processAges, now = Date.now(), prune = false, lost = !!(dirs.lost && dirs.journal), hasGroup = groupAlive,
    readTicks = startTicks, readBoot = bootId, readGroup = () => parseGroupUsers(probeGroupUsers()), kill = (pid, signal) => process.kill(pid, signal),
    graceMs = DEFAULTS.limits.killGraceMs, uid = process.getuid(), freed = () => {},
}) {
    const groupDeps = { isAlive, ages, now, readTicks, readBoot, readGroup, kill, graceMs, uid };
    if (prune) makeDirs(dirs);
    if (lost) finishAbandoned(dirs, now);
    const liveEntries = (dir) => {
        let names = [];
        try { names = readdirSync(dir); } catch { /* no folder yet */ }
        const found = [];
        for (const name of names) {
            const file = join(dir, name);
            // A temporary name is a write in progress by another process: leave it alone unless it was abandoned.
            if (!isEntryName(name)) {
                if (prune) dropOldTemp(file, now);
                continue;
            }
            const data = readJson(file);
            found.push({ file, data, ok: holderPid(data?.pid) && isAlive(data.pid) });
        }
        // An entry that names its start time is compared with the age of the process that has its pid now.
        const known = ages(found.filter((e) => e.ok && Number.isFinite(e.data.born)).map((e) => e.data.pid));
        const entries = [];
        for (const { file, data, ok } of found) {
            const seconds = ok && Number.isFinite(data.born) ? known.get(data.pid) : undefined;
            if (ok && !pidReused(data, seconds, now, hasGroup, { readTicks, readBoot })) entries.push({ file, ...data });
            else if (lost && dir === dirs.slots && Number.isFinite(data?.startedAt)) {
                // What the job left running in its group is stopped first, and its slot held until then.
                const left = stopLeftInGroup(data, dirs, now, groupDeps);
                if (left.hold) entries.push({ file, ...data, stopping: true, stop: left.stop });
                else {
                    freed(file);
                    recordLost(file, data, dirs, now, { fields: left.leftInGroup ? { leftInGroup: left.leftInGroup } : undefined });
                    if (left.note) rmSync(left.note, { force: true });
                }
            }
            // A slot and a place are taken again under the same name, so they are freed through a claim.
            else if (prune && (dir === dirs.slots || dir === dirs.places)) { freed(file); freeHolder(file, data, dirs, now); }
            else if (prune) { freed(file); rmSync(file, { force: true }); }
        }
        return entries;
    };
    const holders = liveEntries(dirs.slots);
    const queue = liveEntries(dirs.waitingLine).sort(lineOrder);
    return {
        holders, queue,
        ...(dirs.nested ? { nested: liveEntries(dirs.nested) } : {}),
        ...(dirs.places ? { places: liveEntries(dirs.places) } : {}),
    };
}

/** Notes a nested run, one that runs inside another job and takes no slot itself. outer: { marker, pid, born, slot },
 *  the marker of the job it runs in, its direct parent (a slot holder or another nested run), and that job's pid and
 *  start time, stored as outer, outerPid and outerBorn so the note is never taken for one of a later job with the same
 *  marker; slot, when given, is the marker of the outermost job's slot, which the run hands its own job. waiting:
 *  the run waits for a place under that job, which updateSlot(file, pid, { waiting: undefined }) ends. The file is
 *  named nested-<pid>.json, and its name without the ending is the marker of the direct parent the run hands its own
 *  job. Returns the file; deleting it removes the note. */
export function addNested(pid, label, outer, dirs, { waiting = false, now = Date.now() } = {}) {
    mkdirSync(dirs.nested, { recursive: true, mode: PRIVATE_DIR });
    const file = join(dirs.nested, `nested-${pid}.json`);
    const from = { outer: outer.marker, outerPid: outer.pid, outerBorn: outer.born, ...(outer.slot ? { slot: outer.slot } : {}) };
    writeJsonAtomic(file, { pid, label, ...from, at: now, ...(waiting ? { waiting: true } : {}), ...bornOf(pid) });
    return file;
}

/** Claims one of the max places under a parent job for a nested run. parent: the key of that job, from placeKey().
 *  Returns the place file, or null when all are taken. releaseSlot() frees it. */
export function takePlace(pid, label, parent, max, dirs, now = Date.now()) {
    mkdirSync(dirs.places, { recursive: true, mode: PRIVATE_DIR });
    for (let n = 0; n < max; n++) {
        const place = join(dirs.places, `${parent}.${n}.json`);
        const temp = tempName(place);
        writeFileSync(temp, JSON.stringify({ pid, label, parent, at: now, ...bornOf(pid) }), { mode: PRIVATE_FILE });
        try {
            linkSync(temp, place);
            return place;
        } catch { /* another nested run holds this place */ } finally { rmSync(temp, { force: true }); }
    }
    return null;
}

/** Joins the line. Returns the ticket file; deleting it leaves the line. */
export function enqueue(pid, label, priority, dirs, now = Date.now()) {
    makeDirs(dirs);
    const ticket = join(dirs.waitingLine, `${now}-${pid}.json`);
    writeJsonAtomic(ticket, { pid, label, at: now, ...(priority ? { priority: true } : {}), ...bornOf(pid) });
    return ticket;
}

/** Claims a free slot, the lowest numbered one. Returns the slot file, or null when all are taken. meta: the fields
 *  the slot file carries, or a function that gives them for a slot number, so they can depend on the slot claimed. */
export function takeSlot(pid, label, max, meta, dirs) {
    makeDirs(dirs);
    for (let n = 0; n < max; n++) {
        const slot = join(dirs.slots, `slot-${n}.json`);
        const temp = tempName(slot);
        const fields = typeof meta === "function" ? meta(n) : meta;
        writeFileSync(temp, JSON.stringify({ pid, label, at: Date.now(), ...fields, ...bornOf(pid) }), { mode: PRIVATE_FILE });
        try {
            linkSync(temp, slot);
            return slot;
        } catch { /* another process holds this slot */ } finally { rmSync(temp, { force: true }); }
    }
    return null;
}

/** The number of a slot file, as takeSlot() names it, or NaN for another name. */
export const slotNumber = (file) => Number(/slot-(\d+)\.json$/.exec(String(file))?.[1] ?? NaN);

/** Frees a slot or a place, but only for the pid that holds it. */
export function releaseSlot(slot, pid) {
    if (slot && readJson(slot)?.pid === pid) rmSync(slot, { force: true });
}

/** Merges `fields` into `slot` if `pid` owns it; false otherwise, and false when the write fails. It never throws:
 *  `run` calls it for a nested run that has its place, before the job is started, and again once the job's wrapper
 *  is running, and a throw there would end `run` and leave the wrapper on its own. What a false means is the
 *  caller's to decide: when the job's process group could not be noted, runJob stops the wrapper, which starts no
 *  command without that note (job-wrapper.mjs), and ends the job as one that could not start. */
export function updateSlot(slot, pid, fields) {
    const current = slot && readJson(slot);
    if (current?.pid !== pid) return false;
    try {
        writeJsonAtomic(slot, { ...current, ...fields });
    } catch {
        return false;
    }
    return true;
}
