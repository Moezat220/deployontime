// The `run` command, in four steps: planJob decides the limit and whether the job is refused, skipFor whether a check
// that already passed on this code is skipped, waitForSlot waits in line until a slot is taken (for a nested run,
// waitForPlace waits until a place under its parent job is), and runJob runs the job in its own process group under
// the limit. runCommand chains them and returns the exit code; it never ends the process itself. These come in
// through deps, so tests can drive each step: the clock, sleeping and timers, the watching of the folders a waiting job
// depends on, the health reading, the commit read when the job is queued and again when it starts, the current folder,
// starting the job, signals sent to it and signals received, messages, notifications and stored notices, and the
// environment in which a nested run finds the marker of its parent job. The rest is done directly: the slot, line,
// nested, place and journal files in the folders named by files, the git calls for the project name and the code
// fingerprint, the process table read by snapshot and killTree, and this process's own pid and node binary.
import { spawn as spawnProcess } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRunArgs, USAGE, USAGE_EXIT } from "./args.mjs";
import { minutesSince } from "./clock.mjs";
import { CANCEL_EXIT, cancelAsked, dropCancel } from "./cancel.mjs";
import { failStop } from "./failstop.mjs";
import { fingerprint } from "./fingerprint.mjs";
import { flakyNoteFor } from "./flaky.mjs";
import {
    blockReason, blockText, decide, extraInQuestion, gateBlocks, shouldGiveUp, slotRoom, startCrowded,
} from "./gate.mjs";
import { gitState as readGitState } from "./git.mjs";
import { RERUN_MARKER, rerunOfEnv } from "./lost.mjs";
import { healthVerdict } from "./health.mjs";
import { GROUP_FILE, NO_START_EXIT, readReason, readStartFailure, wrapperEnd } from "./job-wrapper.mjs";
import { failReason } from "./failreason.mjs";
import { isFailure } from "./reasons.mjs";
import { cmdString } from "./commands.mjs";
import { addWait, append, isFailedRun, jobEnd, record, SKIPPABLE_KINDS, skipStamp } from "./journal.mjs";
import { journalWarning, readWindow, runWindowMs } from "./journal-window.mjs";
import { alsoBuilds, cmdStem, kindOf, UNSTAMPED_KINDS } from "./kinds.mjs";
import { decideLimit, kindStats, stemStats } from "./limits.mjs";
import { addNotice as storeNotice, doneAlert, longRunAlert } from "./notices.mjs";
import {
    JOB_MARKER, markerOf, NO_SKIP_MARKER, PARENT_MARKER, parentJob, placeKey, slotMarkerOf, stillRunning,
} from "./nested.mjs";
import { startMarks } from "./linux.mjs";
import { killTree, signalGroup, stopLeftGroup } from "./proctree.mjs";
import { folderProject, jobProject } from "./project.mjs";
import { commandHash, commandKey, hasSecret, printable, redactedCommand } from "./redact.mjs";
import { capacityOf } from "./settings.mjs";
import { addNested, enqueue, OWNER, releaseSlot, slotNumber, snapshot, takePlace, takeSlot, updateSlot } from "./slots.mjs";
import { afterMs, MAX_TIMER_MS, sleepMs, wakeableSleep } from "./timer.mjs";
import { watchChanges } from "./wake.mjs";
import { DAY, HOUR, MINUTE } from "./units.mjs";
import { SCHEDULED_MARKER } from "./tick.mjs";
import { finishIsolate, journalFacts, makeWorktree, prepareIsolate } from "./worktree.mjs";

/** The exit codes of dotime-queue itself; a job that ran passes its own code on. */
export const EXIT = {
    usage: USAGE_EXIT, refused: 3, cancelled: CANCEL_EXIT, gaveUp: 75, timedOut: 124, noStart: NO_START_EXIT, left: 130,
};
const REPEAT_WAIT_LINE_MS = MINUTE;
const WRAPPER = fileURLToPath(new URL("./job-wrapper.mjs", import.meta.url));
// The queue's own jobs of the kinds whose failures never stop the next run: the scan of `dotime-queue security` and
// the job of `dotime-queue release`, as security.mjs and release.mjs start them.
const OWN_JOBS = Object.freeze({
    security: fileURLToPath(new URL("./security-scan.mjs", import.meta.url)),
    release: fileURLToPath(new URL("./release-job.mjs", import.meta.url)),
});

/** Is the command the queue's own job of that kind: this node running the queue's scanner or release job? */
export const ownJobOf = (kind, cmd) => Object.hasOwn(OWN_JOBS, kind) && cmd[0] === process.execPath && cmd[1] === OWN_JOBS[kind];
// Signals that take a waiting job out of the line, and signals that are passed on to a running job.
const LEAVE_SIGNALS = ["SIGINT", "SIGTERM"];
const FORWARD_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

/** Decides the run limit of a job and whether it is refused, from the journal rows alone; reads and changes
 *  nothing. request: { label, command (the command line as text), kind (given with --kind, or undefined), maxRun,
 *  priority, afterFix, project, cwd, head, fingerprint, cmdKey (the keyed hash of the raw command, or null), rawCommand
 *  (the command line as typed, used only by the repeated-failure stop and never stored), queuedAt, tz }.
 *  Returns { kind, stem, limit, refusal, afterFixUsed, details }: refusal is null or { reason }; afterFixUsed is true
 *  when --after-fix let through a run that would have been refused; details go into the journal line, with the
 *  fingerprint as fp. */
export function planJob(request, settings, journalRows) {
    const { label, command, maxRun, priority, afterFix, project, cwd, head, queuedAt, tz } = request;
    const limits = settings.limits;
    const kind = kindOf(label, command, request.kind);
    const stem = cmdStem(command);
    const window = { project, now: queuedAt, windowDays: limits.windowDays };
    const stats = kindStats(journalRows, { ...window, kind });
    const stemRuns = stemStats(journalRows, { ...window, stem });
    const limit = decideLimit({ maxRun, kind, stats, stem: stemRuns, priority }, limits);
    const { cmdKey } = request;
    const check = { label, cmd: command, cmdKey, raw: request.rawCommand, project, cwd, head, fingerprint: request.fingerprint, at: queuedAt, kind };
    // A security scan can find something new on the same code tomorrow, and a release depends on the live target, so
    // their failures never stop the next one: only when the command is the queue's own scan or release job
    // (request.ownJob). Any other command given such a kind keeps the repeated-failure stop.
    const verdict = UNSTAMPED_KINDS.includes(kind) && request.ownJob ? { refuse: false } : failStop(journalRows, check, limits, tz);
    const details = {
        kind,
        ...(stem ? { stem } : {}),
        limitMin: limit.limitMin,
        limitBasis: limit.basis,
        // Stored as fp, the name every copy of the queue that shares the journal reads.
        fp: request.fingerprint,
        ...(cmdKey ? { cmdKey } : {}),
        ...(afterFix ? { afterFix } : {}),
    };
    return {
        kind,
        stem,
        limit,
        refusal: verdict.refuse && !afterFix ? { reason: verdict.reason } : null,
        afterFixUsed: verdict.refuse && !!afterFix,
        details,
    };
}

/** Could a job of this kind and these words ever be skipped? Only a kind in SKIPPABLE_KINDS, and on a guessed kind
 *  only when neither the label nor the command also names a build or a deploy. job: { kind, kindGiven, label,
 *  command }. A job that could not is run, and so is everything nested in it. */
export function canSkip(job) {
    return SKIPPABLE_KINDS.includes(job.kind) && (job.kindGiven || !alsoBuilds(job.label, job.command));
}

/** The pass stamp on which a job is skipped, or null when it must run. Only a job of a kind in SKIPPABLE_KINDS is
 *  ever skipped, and only on a stamp from skipStamp: a run of the same project, label and command, in the same folder
 *  and with the same code fingerprint, that passed on this commit with a clean tree, while the tree is still clean
 *  now, with no failure of it on the commit since. A job whose label or command also names a build or a deploy is
 *  never skipped on a guessed kind, since its output may be needed; only --kind test or --kind lint allows it.
 *  job: { kind, kindGiven (true when --kind was given), label, command, cmdKey, cwd, fingerprint, folderProject (the
 *  project of the folder, as journal lines store it in project), commit ({ head, clean }, read when the job was
 *  queued), noSkip, at, tz }. rows: the journal rows. */
export function skipFor(job, rows) {
    if (job.noSkip || !canSkip(job)) return null;
    const folder = { project: job.folderProject, ...job.commit };
    const check = { label: job.label, cmd: job.command, cmdKey: job.cmdKey, cwd: job.cwd, fp: job.fingerprint, kind: job.kind };
    return skipStamp(rows, folder, check, { tz: job.tz, at: job.at });
}

/** The advice for a wait held by low memory or disk, as "hint: …": free some, or lower the limit in config.json.
 *  Empty for other reasons to wait. */
export function roomHint(blocks, configFile) {
    const keys = { memory: "health.minFreeMemPct", disk: "health.minFreeDiskGB" };
    const low = blocks.filter((b) => keys[b.gate]);
    if (!low.length) return "";
    const what = low.map((b) => b.gate).join(" or ");
    return `hint: the job starts once there is more free ${what}; to start with less, lower `
        + `${low.map((b) => keys[b.gate]).join(" and ")} in ${configFile}`;
}

/** roomHint() as the end of a line that waits: "; hint: …", or empty. */
export function lowRoomHint(blocks, configFile) {
    const hint = roomHint(blocks, configFile);
    return hint ? `; ${hint}` : "";
}

/** Waits in line until this job holds a slot. job: { pid, label, maxWait, slotMeta, settings, capacity, files,
 *  waitFrom, tally }; capacity is the plan of capacityPlan(), capacityOf(settings) when not given. waitFrom and
 *  tally, when given, carry on an earlier wait, so the wait limit counts from its start and the time is booked with
 *  it. Priority plays no part in here: it is in the job's ticket, which orders the line, and in
 *  slotMeta. Once the base slots are taken, the first in line may take an extra slot as slotRoom() allows, judged on
 *  the live CPU reading of the same health reading; the health gate applies to it as to any slot. Only then is the
 *  health reading asked for the live CPU reading, which can take a second; a job that finds a base slot free never
 *  waits for it. A slot taken as an extra one is given back when startCrowded() finds that another job started
 *  first inside the settle time. The slot counts as extra when its number is beyond the base slots, so a job that
 *  took a base slot freed a moment earlier is not marked extra.
 *  deps: { now, sleep, readHealth, say, leaving, watchFolders }; leaving() names a signal that asked the job to leave,
 *  or null. watchFolders(dirs), when given, watches the slots and the line (see watchChanges in wake.mjs), so a change
 *  there ends the wait before its poll; the poll stays, and every watcher is closed on every way out of the wait.
 *  Returns { slot, tally, waitFrom, extra }, { gaveUp: true, tally } or { left: signal, tally }; tally is the waiting
 *  time per gate in ms, and extra is true when the slot is an extra one. */
export async function waitForSlot(job, deps) {
    const { pid, label, maxWait, settings, files } = job;
    const plan = job.capacity ?? capacityOf(settings);
    const base = plan.base;
    const tally = { ...job.tally };
    const waitFrom = job.waitFrom ?? deps.now();
    let shownPosition = 0;
    let shownAt = 0;
    let hinted = false;
    // The slots and the line decide the turn; the health reading is written elsewhere, so it wakes no one.
    const changes = deps.watchFolders?.([files.slots, files.waitingLine]) ?? null;
    try {
        for (;;) {
            const signal = deps.leaving?.() ?? null;
            if (signal) return { left: signal, tally };
            // Counted before the look, so a change during it ends the next wait at once.
            const seen = changes?.mark();
            // What the look frees or writes itself wakes no one (own in wake.mjs).
            const snap = snapshot({ dirs: files, prune: true, graceMs: settings.limits.killGraceMs, freed: (file) => changes?.own(file) });
            // One reading per poll, taken only when something needs it; the extra-slot rule and the message reuse it.
            let reading = null;
            let verdict = null;
            const extraNext = extraInQuestion(snap.holders, plan);
            const liveCpu = extraNext && decide(snap, pid, Infinity).go ? { liveCpu: true } : {};
            const read = () => (reading ??= deps.readHealth(liveCpu));
            const health = () => (verdict ??= healthVerdict(read(), settings.health));
            const busyCpuPct = extraNext ? read().busyCpuPct : null;
            const room = slotRoom({ holders: snap.holders, nested: snap.nested, busyCpuPct, now: deps.now() }, plan);
            const max = room.max;
            const turn = decide(snap, pid, max);
            const ahead = turn.position - 1;
            // Only full slots make the health reading irrelevant to a waiter.
            const slotFree = snap.holders.length < max;
            const gateHealth = turn.go || slotFree ? health() : null;
            if (turn.go && gateHealth.ok) {
                const meta = (n) => (n >= base ? { ...job.slotMeta, extra: true } : job.slotMeta);
                const slot = takeSlot(pid, label, room.limit ?? max, meta, files);
                const crowded = slot && room.extra
                    && startCrowded({ ...snapshot({ dirs: files }), mine: slot, now: deps.now() }, plan);
                if (crowded) {
                    releaseSlot(slot, pid);
                    changes?.own(slot);
                }
                else if (slot) return { slot, tally, waitFrom, ...(slotNumber(slot) >= base ? { extra: true } : {}) };
            }
            const heldBy = blockReason({ holders: snap.holders, health: gateHealth, ahead, room, base }, max);
            const now = deps.now();
            const giveUp = shouldGiveUp({ startedAt: waitFrom, now, maxWaitMin: maxWait });
            if (giveUp || turn.position !== shownPosition || now - shownAt > REPEAT_WAIT_LINE_MS) {
                const all = gateBlocks({ holders: snap.holders, health: health(), ahead, room, base }, max);
                const why = blockText(all) || "slot lost: another job took it a moment ago";
                const waited = `${minutesSince(waitFrom, now)} min waited`;
                if (giveUp) {
                    deps.say(`gave up: exit ${EXIT.gaveUp}, position ${turn.position}, ${waited}; ${why}; `
                        + "hint: --max-wait 0 waits without limit");
                    return { gaveUp: true, tally };
                }
                const limitText = maxWait ? `wait limit ${maxWait} min` : "no wait limit";
                // Low memory or disk does not pass by itself as a busy CPU does, so the first time it holds the job,
                // the line says what to do about it.
                const hint = hinted ? "" : lowRoomHint(all, files.config);
                if (hint) hinted = true;
                deps.say(`in line: position ${turn.position}, ${waited}, ${limitText}; ${why}${hint}`);
                shownPosition = turn.position;
                shownAt = now;
            }
            const sleptFrom = deps.now();
            // The first in line, held back from an extra slot only by the settle time, looks again as soon as it has passed.
            const nap = turn.position === 1 && room.waitMs > 0 ? Math.min(settings.pollMs, room.waitMs) : settings.pollMs;
            await (changes ? changes.sleep(nap, seen, deps.sleep) : deps.sleep(nap));
            // A poll that ends with a signal pending is not booked: the job leaves at the top of the loop.
            if (deps.leaving?.()) continue;
            addWait(tally, heldBy, deps.now() - sleptFrom);
        }
    } finally { changes?.close(); }
}

/** Waits until a nested run holds one of the settings.nestedPerJob places under its parent job. Only the parent's
 *  places count: no slot, no line and no health gate, so a nested run can never wait for its own outer job. Nested
 *  runs that wait under the same parent take the places in the order their notes were written. job: { pid, label,
 *  parent, maxWait, settings, files }, where parent is the job from outerJob(). deps: { now, sleep, say, leaving,
 *  watchFolders }, as for waitForSlot; the places, the nested notes and the slots are watched. Returns { place, tally,
 *  waitFrom, atOnce }, where atOnce is true when the first look found a place, { gaveUp: true, tally },
 *  { left: signal, tally }, or { parentGone: true, tally, waitFrom } once the parent has ended: the run is then no
 *  longer inside a job, and must not start without a slot. The parent is checked on every poll, and once more after a
 *  place was taken. */
export async function waitForPlace(job, deps) {
    const { pid, label, parent, maxWait, settings, files } = job;
    const max = settings.nestedPerJob;
    const key = placeKey(parent);
    const marker = markerOf(parent.file);
    const under = (n) => n.outer === marker && n.outerPid === parent.pid && n.outerBorn === parent.born;
    const tally = {};
    const waitFrom = deps.now();
    let shownPosition = 0;
    let shownAt = 0;
    // The places taken, the order of the nested notes, and the parent's own slot or note decide the turn.
    const changes = deps.watchFolders?.([files.places, files.nested, files.slots]) ?? null;
    try {
        for (;;) {
            const signal = deps.leaving?.() ?? null;
            if (signal) return { left: signal, tally };
            const seen = changes?.mark();
            // What the look frees or writes itself wakes no one (own in wake.mjs).
            const snap = snapshot({ dirs: files, prune: true, graceMs: settings.limits.killGraceMs, freed: (file) => changes?.own(file) });
            if (!stillRunning(parent, snap)) return { parentGone: true, tally, waitFrom };
            const taken = snap.places.filter((p) => p.parent === key).length;
            const waiters = snap.nested.filter((n) => n.waiting && under(n)).sort((a, b) => a.at - b.at || a.pid - b.pid);
            const index = waiters.findIndex((n) => n.pid === pid);
            const position = index < 0 ? waiters.length + 1 : index + 1;
            if (position <= max - taken) {
                const place = takePlace(pid, label, key, max, files);
                if (place && !stillRunning(parent, snapshot({ dirs: files }))) {
                    releaseSlot(place, pid);
                    return { parentGone: true, tally, waitFrom };
                }
                if (place) return { place, tally, waitFrom, atOnce: shownPosition === 0 && !Object.keys(tally).length };
            }
            const ahead = position - 1;
            const why = taken >= max
                ? `no free nested place: ${taken} of ${max} taken under "${parent.label}", pid ${parent.pid}`
                : ahead > 0 ? `not first in line under "${parent.label}": ${ahead} ahead`
                    : "place lost: another nested run took it a moment ago";
            const now = deps.now();
            const giveUp = shouldGiveUp({ startedAt: waitFrom, now, maxWaitMin: maxWait });
            if (giveUp || position !== shownPosition || now - shownAt > REPEAT_WAIT_LINE_MS) {
                const waited = `${minutesSince(waitFrom, now)} min waited`;
                if (giveUp) {
                    deps.say(`gave up: exit ${EXIT.gaveUp}, nested position ${position}, ${waited}; ${why}; `
                        + "hint: --max-wait 0 waits without limit, and nestedPerJob in config.json sets the places");
                    return { gaveUp: true, tally };
                }
                const limitText = maxWait ? `wait limit ${maxWait} min` : "no wait limit";
                deps.say(`in line for a nested place: position ${position}, ${waited}, ${limitText}; ${why}`);
                shownPosition = position;
                shownAt = now;
            }
            const sleptFrom = deps.now();
            await (changes ? changes.sleep(settings.pollMs, seen, deps.sleep) : deps.sleep(settings.pollMs));
            if (deps.leaving?.()) continue;
            addWait(tally, [{ gate: "nested" }], deps.now() - sleptFrom);
        }
    } finally { changes?.close(); }
}

/** Runs the job in a slot it holds and resolves with the exit code for `run`. job: { pid, label, project, cwd, cmd
 *  (the words), priority, kind, limit, waitFrom, settings, files, tz, journal, handOver, slotMarker, runIn, isolate },
 *  where runIn, when given, is the folder the command starts in in place of the current one, isolate, when given,
 *  makes the worktree of an isolated run with isolate.start() before anything else, which gives { cwd } to run in or
 *  { error }, after which the job is journalled as could-not-start, and journal
 *  is the writer from journalWriter() and handOver(), when given, is called as soon as the job's own signal handlers
 *  are in place, so the caller can remove the ones it had until then without a moment in which a signal finds none.
 *  The job finds the marker of its slot in JOB_MARKER and in PARENT_MARKER. A nested run passes its note in place of
 *  a slot and the marker of the outermost job's slot as slotMarker, so its job finds that slot in JOB_MARKER and the
 *  note in PARENT_MARKER, and the note gets the job's process group and is removed at the end the same way. The
 *  wrapper is told that file in GROUP_FILE and starts the command only once the process group is in it, so a run of
 *  the queue inside the job never reads a slot or note that does not name the group yet. When the process group
 *  cannot be noted there, the wrapper is stopped at once and the job ends as could-not-start, with noNoteText(). With
 *  job.noSkip (given for --no-skip, and for a job that could not be skipped itself) the job finds "1" in
 *  NO_SKIP_MARKER, so the runs nested in it are never skipped; without it the variable is left out.
 *  deps: { now, spawn, say, after, later, kill, notify, addNotice, gitState, signals }: after(minutes, fn) is the long
 *  timer, later(ms, fn) a short one, each returning a function that cancels it, kill(pid, signal) sends a signal,
 *  addNotice(key, entry, file) stores a notice, gitState(cwd) reads the commit, and signals is the process whose INT,
 *  TERM, HUP and exit events are watched. Every handler and timer it adds is removed at the end. A run limit whose last
 *  KILL is refused is reported, and journalled with stopFailed, as a stop that failed. A TERM that comes with a request
 *  of `dotime-queue cancel` (job.cancelAsked() gives its time) is not passed on: the job is stopped the way the run limit
 *  stops it, TERM, KILL after the grace and the same backstop, and journalled as cancelled with exit 8; whichever of
 *  the two stops comes first decides. job.extraEnv, when given, is
 *  added to the job's environment, and job.endFields({ exit, outcome, head }), when given, gives fields for the journal
 *  line of a job that ran and ended, which win over the reason worked out here; head is the commit the line names. An
 *  `exit` among them is no field: for a job that ended by itself it is the code the line gets and the run ends with,
 *  so one of the queue's own jobs whose result cannot be trusted is never recorded as a pass or as a failure; when
 *  endFields throws, that code is 4, not checked (see ownFields). */
export function runJob(job, slot, deps) {
    const { pid, label, project, limit, settings, files, tz, journal } = job;
    const killGraceMs = settings.limits.killGraceMs;
    const { say, signals } = deps;
    let runIn = job.runIn;
    if (job.isolate) {
        const made = job.isolate.start();
        if (made.error) {
            journal.finish("could-not-start", EXIT.noStart);
            say(`start failed: exit ${EXIT.noStart}, ${made.error}`);
            return Promise.resolve(EXIT.noStart);
        }
        runIn = made.cwd;
    }
    // The commit is read at this point because it is what a pass stamp will vouch for.
    const commit = deps.gitState(runIn ?? job.cwd);
    const startedAt = deps.now();
    journal.note({ commit, startedAt });
    if (startedAt - job.waitFrom > 5000) say(`started: ${minutesSince(job.waitFrom, startedAt)} min in line`);
    // File descriptor 3 is a pipe on which the wrapper reports a command that could not be started. Whether the
    // job inherits it depends on the system, so the run ends when the wrapper exits and not when the pipe closes.
    const stdio = ["inherit", "inherit", "inherit", "pipe"];
    const env = {
        ...process.env, ...job.extraEnv, [JOB_MARKER]: job.slotMarker ?? markerOf(slot), [PARENT_MARKER]: markerOf(slot),
        // For the wrapper alone, which waits for the process group noted below before it starts the command.
        [GROUP_FILE]: slot,
    };
    // Only this job's own --no-skip, or the one it was handed as a nested run, reaches the runs nested in it.
    delete env[NO_SKIP_MARKER];
    if (job.noSkip) env[NO_SKIP_MARKER] = "1";
    // The runs nested in a scheduled job, or in the re-run of a lost MCP job, were not started that way themselves.
    delete env[SCHEDULED_MARKER];
    delete env[RERUN_MARKER];
    const where = runIn ? { cwd: runIn } : {};
    const child = deps.spawn(process.execPath, [WRAPPER, String(pid), ...job.cmd], { stdio, detached: true, env, ...where });
    // The journal fields so far go into the slot, so a run cut off by a restart can still be recorded (lost.mjs).
    // The group leader's own start, so a finder can tell it from a later process given the same pid (slots.mjs).
    const leader = { born: Date.now(), ...startMarks(child.pid) };
    const noted = updateSlot(slot, pid, { pgid: child.pid, leader, startedAt, ...(journal.draft ? { run: journal.draft() } : {}) });
    const signalJob = (signal) => {
        if (signalGroup(child.pid, signal, deps.kill).sent) return;
        try { child.kill(signal); } catch { /* already gone */ }
    };

    // Why the queue stops the job: "timed-out" at the run limit, "cancelled" for dotime-queue cancel; null until then.
    let stopping = null;
    let cancelledAt = null;
    // INT, TERM and HUP go on to the job; the first one received is kept for the journal.
    let received = null;
    let receivedAt = null;
    const forwarders = FORWARD_SIGNALS.map((signal) => [signal, () => {
        const cancelAt = signal === "SIGTERM" ? job.cancelAsked?.() ?? null : null;
        if (cancelAt !== null) {
            if (!stopping) cancelledAt = cancelAt;
            stopJob("cancelled");
            return;
        }
        if (!received) {
            received = signal;
            receivedAt = deps.now();
        }
        signalJob(signal);
    }]);
    const onExit = () => { if (child.exitCode === null && child.signalCode === null) signalJob("SIGTERM"); };
    for (const [signal, handler] of forwarders) signals.on(signal, handler);
    signals.on("exit", onExit);
    job.handOver?.();

    let longRunAt = null;
    let warnedAt = null;
    let ended = false;
    const timers = [];
    const after = (minutes, fn) => { timers.push(deps.after(minutes, fn)); };
    const later = (ms, fn) => { timers.push(deps.later(ms, fn)); };
    let done;
    const result = new Promise((resolve) => { done = resolve; });
    const end = (exit) => {
        if (ended) return;
        ended = true;
        releaseSlot(slot, pid);
        for (const [signal, handler] of forwarders) signals.off(signal, handler);
        // Safe to drop: the wrapper has exited, or the backstop ended a run whose last KILL was refused, and a TERM
        // at exit would be refused the same way.
        signals.off("exit", onExit);
        for (const cancel of timers) cancel();
        done(exit);
    };
    const stamps = () => ({
        ...(longRunAt ? { longRunAt: new Date(longRunAt).toISOString() } : {}),
        ...(warnedAt ? { warnedAt: new Date(warnedAt).toISOString() } : {}),
    });
    const killJob = (signal) => killTree(child.pid, signal, { kill: deps.kill });
    // The last KILL decides: a process it cannot signal is still there, so the stop failed. A TERM refused earlier
    // to a process that has ended since does not count.
    const endTimedOut = () => {
        if (ended) return;
        const refused = killJob("SIGKILL").refused;
        const why = refused.length ? `KILL refused for ${refused.join(", ")}` : null;
        const reason = failReason({ outcome: "timed-out", runLimitHit: true });
        journal.finish("timed-out", EXIT.timedOut, { ...stamps(), ...(why ? { stopFailed: why } : {}), reason });
        const how = why ? `stop failed after ${limit.killMin} min, ${why}` : `stopped after ${limit.killMin} min`;
        say(`timed out: exit ${EXIT.timedOut}, ${how}; hint: the kind was taken as `
            + `${job.kind} (--kind <name> overrides it), and --max-run <min> sets the limit directly`);
        end(EXIT.timedOut);
    };
    // A cancel ends the same way, with its own outcome and line, and no failure reason: it is no failure of the code.
    const endCancelled = () => {
        if (ended) return;
        const refused = killJob("SIGKILL").refused;
        const why = refused.length ? `KILL refused for ${refused.join(", ")}` : null;
        journal.finish("cancelled", EXIT.cancelled, {
            ...stamps(), cancelledAt: new Date(cancelledAt).toISOString(), ...(why ? { stopFailed: why } : {}),
        });
        const ran = `${minutesSince(startedAt, deps.now())} min run`;
        say(`cancelled: exit ${EXIT.cancelled}, ${why ? `stop failed after ${ran}, ${why}` : `stopped after ${ran}`}, `
            + "as dotime-queue cancel asked; journalled as cancelled and not as failed");
        end(EXIT.cancelled);
    };
    const endStopped = () => (stopping === "cancelled" ? endCancelled() : endTimedOut());
    // The one stop of the queue, for the run limit and for a cancel: TERM to the job, KILL after the grace, and a
    // backstop for a wrapper that never exits. A second stop asked while one is under way changes nothing.
    const stopJob = (why) => {
        if (stopping || ended) return;
        stopping = why;
        killJob("SIGTERM");
        later(killGraceMs, () => killJob("SIGKILL"));
        later(Math.min(killGraceMs + 5000, MAX_TIMER_MS), endStopped);
    };
    after(limit.killMin, () => {
        if (stopping) return;
        say(`run limit: stopping "${label}", KILL follows TERM after ${killGraceMs / 1000} s; ran ${limit.killMin} min `
            + `against a limit of ${limit.limitMin} min, set by ${limit.basis}`);
        stopJob("timed-out");
    });
    if (job.priority) {
        after(limit.limitMin, () => {
            warnedAt = deps.now();
            say(`priority warning: hard stop at ${limit.killMin} min, the ${limit.limitMin} min limit `
                + `(set by ${limit.basis}) was passed by "${label}"`);
        });
    }
    if (limit.notifyLongRun) {
        after(limit.longRunMin, () => {
            longRunAt = deps.now();
            try {
                const alert = longRunAlert({
                    label, project, pid, minutes: minutesSince(startedAt, longRunAt), longRunBasis: limit.longRunBasis,
                    limitMin: limit.limitMin, killMin: limit.killMin, startedAt,
                    waiting: snapshot({ dirs: files }).queue, now: longRunAt, tz,
                });
                say(alert.message);
                deps.notify(alert.title, alert.message);
                deps.addNotice(alert.key, alert.entry, files.notices);
            } catch { /* a notice that fails must not disturb the job */ }
        });
    }
    // Without the note the wrapper would wait for it, start no command and give up after its limit, with the slot
    // held all that time. So it is stopped at once, and the job ends as one that could not start.
    if (!noted && Number.isInteger(child.pid)) killJob("SIGKILL");
    wrapperEnd(child, child.stdio[3]).then(async ({ code, signal, report }) => {
        if (!noted) {
            if (ended) return;
            journal.finish("could-not-start", EXIT.noStart, stamps());
            say(`start failed: exit ${EXIT.noStart}, ${noNoteText(slot)}`);
            return end(EXIT.noStart);
        }
        if (stopping) return endStopped();
        // A wrapper that ended by a signal, as one killed with KILL, can leave the job's command running in the group
        // with nothing to stop it: what is left there is stopped before the slot is freed, so it never runs on outside
        // the slots and the run limit. A job that exited by itself may leave a process on purpose, such as a dev
        // server, or nested runs that go on alone once their parent ended; those are left alone.
        const left = signal ? await stopLeftGroup(child.pid, { graceMs: killGraceMs, sleep: deps.sleep ?? sleepMs, kill: deps.kill }) : null;
        if (stopping) return endStopped();
        if (ended) return;
        if (left) say(leftText(left, label, killGraceMs));
        const leftInGroup = left ? { leftInGroup: left } : {};
        const startFailed = readStartFailure(report);
        if (startFailed !== null) {
            journal.finish("could-not-start", EXIT.noStart, { ...stamps(), ...leftInGroup });
            say(`start failed: exit ${EXIT.noStart}, ${startFailed}`);
            return end(EXIT.noStart);
        }
        const exit = code ?? (signal ? 1 : 0);
        const how = jobEnd({ code, signal, received });
        const endedBy = { code, signal: signal ?? received, report };
        const stoppedAt = new Date(receivedAt ?? deps.now()).toISOString();
        const stopped = how.signal ? { signal: how.signal, stoppedAt } : {};
        const reason = viaNested(reasonOf(how, endedBy), { pid, startedAt, journalFile: files.journal });
        const { exit: ownExit, ...own } = ownFields(job, { exit, outcome: how.outcome, head: commit.head });
        const endExit = how.outcome === "ran" && Number.isInteger(ownExit) ? ownExit : exit;
        journal.finish(how.outcome, endExit, { ...stamps(), ...stopped, ...reason, ...leftInGroup, ...own });
        if (how.signal) {
            say(`stopped: signal ${how.signal}, ${minutesSince(startedAt, deps.now())} min run, `
                + "journalled as stopped and not as failed");
        }
        end(endExit);
    });
    // The wrapper is node itself, so this happens only when the folder to start in is gone, which the system's own
    // message does not name, or when the system cannot start a process at all.
    child.on("error", (e) => {
        journal.finish("could-not-start", EXIT.noStart);
        say(`start failed: exit ${EXIT.noStart}, ${runIn && !existsSync(runIn) ? `the folder ${runIn} is gone` : e.message}`);
        end(EXIT.noStart);
    });
    return result;
}

/** What `run` says when it could not note a job's process group in file, the job's slot or nested note. */
export const noNoteText = (file) => `the job's process group could not be noted in ${basename(file)}: `
    + "the file is gone, held by another process or could not be written; the command was not started";

/** The line that says what stopLeftGroup() did with the processes a job left in its group. */
export function leftText(left, label, graceMs) {
    const head = `left behind: processes of "${label}" were still in its group after it ended`;
    if (!left.stoppedBy) return `${head}; stop failed, ${left.refused}`;
    return left.stoppedBy === "SIGTERM" ? `${head}; stopped with TERM`
        : `${head}; stopped with KILL, ${graceMs / 1000} s after TERM`;
}

/** The code `security` and `review`, the queue's own jobs with end fields, give for not checked. */
const NOT_CHECKED_EXIT = 4;

/** The fields job.endFields({ exit, outcome, head }) adds to the journal line of a job that ran and ended, or {}
 *  without it. When it throws, the result of a job that ended by itself could not be confirmed, so it must not stand
 *  as it is, least of all as a pass: the fields are then exit 4 and the reason class not-checked, the same as for a
 *  result that was read and found untrusted. A job that was stopped gets no fields from one that throws. */
function ownFields(job, ended) {
    try { return job.endFields?.(ended) ?? {}; } catch {
        return ended.outcome === "ran" ? { exit: NOT_CHECKED_EXIT, reason: { class: "not-checked" } } : {};
    }
}

/** The reason field of a job that ran and ended: { reason } for a failure or a stop, {} for a pass. how: from
 *  jobEnd(); code, signal and report: from wrapperEnd(), with signal also a signal the queue received. */
export function reasonOf(how, { code, signal, report }) {
    if (how.outcome === "ran" && code === 0) return {};
    const sent = readReason(report);
    const seen = sent ? (sent.seen ? { found: sent.found } : { source: sent.source ?? "lost" }) : { source: "lost" };
    return { reason: failReason({ ...seen, exit: code, signal, stoppedBy: how.signal, outcome: how.outcome }) };
}

/** The reason field of reasonOf(), with via: "nested" added to the reason when a run nested in this job, the queue
 *  process pid, failed after startedAt: that run's own line holds the failure, so `reasons` counts it there only. */
export function viaNested(field, { pid, startedAt, journalFile, rows }) {
    if (!field.reason) return field;
    let lines = rows;
    try { lines ??= readWindow(journalFile, { since: startedAt }).rows; } catch { return field; }
    const inner = lines.some((row) => row.nested === true && row.parentPid === pid && isFailure(row)
        && Date.parse(row.endedAt) >= startedAt);
    return inner ? { reason: { ...field.reason, via: "nested" } } : field;
}

/** The writer of a job's one journal line. note({ startedAt, commit, tally, details, extra }) fills in any of those
 *  as the job goes, where extra holds fields written after the details; addDetails(fields) adds to the details;
 *  finish() writes the line once and ignores later calls, and written() gives that line, or null before. draft() gives
 *  the fields of the line known so far, in the form record() takes, without endedAt, outcome and exit.
 *  pid, when given, is the pid of the `run` process, kept with the line so a caller that started that process can
 *  find its own line. The command is kept with its secret values hidden in both, as the draft goes into the slot file.
 */
export function journalWriter({ label, folder, cwd, priority, queuedAt, command: given, details, file, now, pid }) {
    const command = commandKey(given);
    const known = { startedAt: null, commit: { head: null, clean: null }, tally: {}, details, extra: {} };
    let written = null;
    return {
        written: () => written,
        draft: () => ({
            label, project: folder, cwd, priority, queuedAt, startedAt: known.startedAt, cmd: command,
            head: known.commit.head, clean: known.commit.clean, tally: known.tally,
            extra: { ...(pid ? { pid } : {}), ...known.details, ...known.extra },
        }),
        note(fields) {
            for (const name of Object.keys(known)) if (fields[name] !== undefined) known[name] = fields[name];
        },
        addDetails(fields) {
            known.details = { ...known.details, ...fields };
        },
        finish(outcome, exit, more = {}) {
            if (written) return;
            const { head, clean } = known.commit;
            written = record({
                label, project: folder, cwd, priority, queuedAt, startedAt: known.startedAt, endedAt: now(), outcome,
                exit, tally: known.tally, cmd: command, head, clean, extra: { ...(pid ? { pid } : {}), ...known.details, ...known.extra, ...more },
            });
            append(written, file);
        },
    };
}

/** The deps of the real command. readHealth, notify and after(minutes, fn) come from the entry point. */
export function realDeps({ readHealth, notify, after }) {
    return {
        now: Date.now,
        sleep: sleepMs,
        watchFolders: watchChanges,
        readHealth,
        spawn: spawnProcess,
        say: (text) => process.stderr.write(`dotime-queue: ${printable(text)}\n`),
        usage: (text) => process.stderr.write(`${text}\n`),
        after,
        later: afterMs,
        kill: (pid, signal) => process.kill(pid, signal),
        notify,
        addNotice: storeNotice,
        gitState: readGitState,
        signals: process,
        cwd: () => process.cwd(),
        env: process.env,
    };
}

/** The folder the job runs in: ctx.cwd when given, else the current folder, read through deps.cwd(). Returns
 *  { cwd } or { error } when the current folder was removed. */
export function jobFolder(ctx, deps) {
    if (ctx.cwd !== undefined) return { cwd: ctx.cwd };
    try {
        return { cwd: deps.cwd() };
    } catch (e) {
        if (e.code !== "ENOENT") throw e;
        return { error: "the current folder was removed; start the job from a folder that exists" };
    }
}

/** Reads the journal window of a run (runWindowMs) and judges the run from it: the plan of planJob(), the pass stamp
 *  of skipFor() it is skipped on, or null, and for a refused run the flaky note, or null. Only those come back, so the
 *  rows are dropped before the job waits or runs. A journal that cannot be read, or whose window is larger than the
 *  bytes read at most, gives one warning line through say: no run is skipped on it, and the line says when the
 *  repeated-failure stop could not be judged, because the rows read do not reach back over its window. request: as
 *  planJob takes it; skipAsk: the job of skipFor() without its kind, or null when the run is never skipped; check and
 *  flakyOptions: as flakyNoteFor() takes them. ctx.journalRead, for tests, holds options for readWindow(). */
export function judgeFromJournal(request, skipAsk, { check, flakyOptions }, ctx, say) {
    const { settings, files, tz } = ctx;
    const read = readWindow(files.journal, { since: request.queuedAt - runWindowMs(settings), ...ctx.journalRead });
    const rows = read.rows;
    const failFrom = request.queuedAt - settings.limits.failWindowHours * HOUR;
    const failJudged = !read.problem && (read.complete || (read.reachedAt !== null && read.reachedAt <= failFrom));
    const what = `no run is skipped on a pass stamp${failJudged ? "" : ", and the repeated-failure stop could not be judged"}`;
    const warning = journalWarning(read, files.journal, { tz, what });
    if (warning) say(warning);
    const plan = planJob(request, settings, rows);
    const refusalNote = plan.refusal ? flakyNoteFor(rows, check, flakyOptions) : null;
    const trusted = !warning && skipAsk && !plan.refusal;
    const stamp = trusted ? skipFor({ ...skipAsk, kind: plan.kind }, rows) : null;
    return { plan, stamp, refusalNote };
}

/** Runs `dotime-queue run <args>` and resolves with its exit code. ctx: { settings, files, tz, cwd, runIn, capacity,
 *  jobEnv, endFields, ownKind }, where jobEnv and endFields are handed to runJob as extraEnv and endFields, and ownKind
 *  is the kind of one of the queue's own jobs that --kind does not take, such as review;
 *  capacity is the plan of capacityPlan(), capacityOf(settings) when not given; without
 *  cwd the current folder is read, and only after the arguments were found valid, so a usage error is reported the
 *  same way in a folder that was removed; a cwd that is given is also the folder the command starts in, whatever the
 *  current folder is, unless runIn names another one. A signal while the job waits takes it out of the line and resolves with 130
 *  instead of ending the process. A run whose deps.env holds a genuine marker of the job it runs in, in
 *  PARENT_MARKER or JOB_MARKER, is nested: once past the refusal check it runs with no slot, no place in line and no
 *  health gate, as soon as a place under that job is free. A test or lint check that already passed on the same clean
 *  commit is not run at all, nested or not, unless --no-skip is given: see skipFor. It takes no slot or place, is
 *  journalled as skipped with the stamp it relied on, and resolves with 0. A failed run of a flaky check (see
 *  flaky.mjs), and a repeated-failure refusal of one, also print the flaky note; it changes no exit code. A job that
 *  ran at least settings.notifyDoneMin minutes sends a done notice after its journal line is written. With --isolate
 *  (see worktree.mjs) the folder must be a clean git checkout, else exit 2 before anything is journalled; the job is
 *  never skipped, its worktree is made once it holds its slot, so a job that is refused, gives up or leaves the line
 *  leaves none, and the command runs there. The check stays the one of the folder the run was started in, so the
 *  repeated-failure stop and the flaky flag see isolated runs as runs of that folder. A run that the schedule tick started
 *  (see tick.mjs) finds its job id in deps.env and keeps it as `scheduled` in its journal line; nothing else about it
 *  differs. With ctx.redact, as a release gives its steps, the command is journalled with its secret values hidden
 *  (see redact.mjs), and a command that has one is never skipped. */
export async function runCommand(args, ctx, deps) {
    const { settings, files, tz } = ctx;
    const { say, signals } = deps;
    const parsed = parseRunArgs(args, settings);
    if (parsed.error) {
        if (parsed.error === USAGE) deps.usage(USAGE);
        else say(parsed.error);
        return EXIT.usage;
    }
    if (parsed.kind === "release" && !ownJobOf("release", parsed.cmd)) {
        say("--kind release is kept for the queue's own release job; start a release with dotime-queue release");
        return EXIT.usage;
    }
    const folderRead = jobFolder(ctx, deps);
    if (folderRead.error) {
        say(folderRead.error);
        return EXIT.usage;
    }
    const { cwd } = folderRead;
    const isolated = parsed.isolate ? prepareIsolate(cwd) : null;
    if (isolated?.error) {
        say(isolated.error);
        return EXIT.usage;
    }
    const { label, cmd, priority, maxWait, maxRun, afterFix } = parsed;
    // A kind the queue gives its own job (ctx.ownKind, review for `dotime-queue review`) counts as given with --kind;
    // --kind itself cannot name it.
    const givenKind = parsed.kind ?? ctx.ownKind;
    const queuedAt = deps.now();
    const folder = folderProject(cwd);
    // Every command is journalled and kept in the slot file with its secret values hidden (journalWriter); a step of a
    // release is also planned and checked in that form. cmdKey, the keyed hash of the raw words, tells apart two
    // commands that differ only in a hidden value.
    const command = ctx.redact ? redactedCommand(cmd) : cmdString(cmd);
    const cmdKey = commandHash(files.home, cmdString(cmd));
    const project = jobProject({ label, project: folder, cwd });
    const before = deps.gitState(cwd);
    const print = fingerprint(cwd, cmd, settings.outputDirs);
    const request = { label, command, cmdKey, kind: givenKind, maxRun, priority, afterFix, project, cwd, queuedAt, tz };
    const pid = process.pid;
    const markers = deps.env?.[PARENT_MARKER] || deps.env?.[JOB_MARKER];
    const outer = markers ? parentJob({ env: deps.env, pid, ...snapshot({ dirs: files }) }) : null;
    // The check as the repeated-failure stop and the flaky flag know it.
    const check = { label, cmd: command, cmdKey, project, cwd };
    const flakyOptions = { now: queuedAt, windowDays: settings.flakyWindowDays };
    // --no-skip on the outer job reaches every run nested in it.
    // A command with a hidden value is never skipped: the journal does not keep the value a stamp would be compared on.
    const noSkip = parsed.noSkip || (!!outer && deps.env?.[NO_SKIP_MARKER] === "1") || (!!ctx.redact && hasSecret(cmd));
    const where = { cwd, fingerprint: print, folderProject: folder, commit: before };
    // An isolated run changes files, so a pass before it says nothing about it.
    const skipAsk = isolated ? null : { ...where, kindGiven: givenKind !== undefined, label, command, cmdKey, noSkip, at: queuedAt, tz };
    // The raw line goes only to the repeated-failure stop, to compare with journal lines written before redaction.
    const planAsk = { ...request, rawCommand: cmdString(cmd), head: before.head, fingerprint: print, ownJob: ownJobOf(givenKind, cmd) };
    const judged = judgeFromJournal(planAsk, skipAsk, { check, flakyOptions }, ctx, say);
    const { plan, stamp } = judged;
    // A run that `schedule tick` started names its job; a run started any other way gets no such field.
    const scheduled = scheduledBy(deps.env);
    // The re-run of a lost MCP job names that job; see lost.mjs.
    const rerunOf = rerunOfEnv(deps.env);
    const ownDetails = { ...plan.details, ...(scheduled ? { scheduled } : {}), ...(rerunOf ? { rerunOf } : {}) };
    // A nested run names the queue process of its job, so a failure is counted once, on the run nested in it.
    const details = outer ? { ...ownDetails, nested: true, parentPid: outer.pid } : ownDetails;
    const journal = journalWriter({
        label, folder, cwd, priority, queuedAt, command, details, file: files.journal, now: deps.now, pid,
    });
    if (plan.refusal) {
        journal.note({ commit: before });
        journal.finish("refused", EXIT.refused);
        const note = judged.refusalNote;
        say(`refused: exit ${EXIT.refused}; ${plan.refusal.reason}${note ? `; ${note}` : ""}`);
        return EXIT.refused;
    }
    const skipCheck = { kind: plan.kind, kindGiven: givenKind !== undefined, label, command, cmdKey };
    if (stamp) {
        const ago = Math.max(0, Math.round((deps.now() - Date.parse(stamp.endedAt)) / MINUTE));
        journal.note({ commit: before });
        // The stamp is kept with the line, so history can tell how much run time the skip saved.
        journal.finish("skipped", 0, { stamp: { head: stamp.head, endedAt: stamp.endedAt, runMin: stamp.runMin } });
        say(`skipped: "${label}" already passed on commit ${String(stamp.head).slice(0, 8)} (${ago} min ago); `
            + "--no-skip runs it anyway");
        return 0;
    }
    if (plan.afterFixUsed) {
        say(`--after-fix accepted: note "${afterFix}", the check had failed twice on unchanged code`);
    }
    const { limit, kind } = plan;
    // INT and TERM wake the wait, which then returns, so the one exit path in main() ends the process. The leave
    // handlers stay until runJob has added its own: with no listener at all, a signal would end the process at once,
    // with no journal line and the slot, place or note left behind. A signal that arrives while the job is being
    // started reaches the handlers of the job and is passed on to it.
    const watch = watchLeave(signals, deps.sleep);
    const job = {
        pid, label, project, cwd, cmd, priority, kind, limit, settings, files, tz, journal, maxWait, handOver: watch.drop,
        // A request of dotime-queue cancel is for this process only when it names its pid and start.
        cancelAsked: () => cancelAsked({ ...OWNER, pid }, files),
        // Nothing nested in a job that could not be skipped itself, such as a build, is ever skipped: the job may
        // need what its steps make.
        noSkip: noSkip || !canSkip(skipCheck),
        // A folder handed to run is the one the command starts in: the current folder may be in another repository.
        ...(ctx.runIn ?? ctx.cwd ? { runIn: ctx.runIn ?? ctx.cwd } : {}),
        ...(ctx.capacity ? { capacity: ctx.capacity } : {}),
        ...(ctx.jobEnv ? { extraEnv: ctx.jobEnv } : {}),
        ...(ctx.endFields ? { endFields: ctx.endFields } : {}),
    };
    let made = null;
    if (isolated) {
        job.isolate = {
            start() {
                const worktree = makeWorktree({
                    label, checkout: isolated.checkout, home: files.home, links: settings.isolateLinks, pid, command,
                    now: deps.now(),
                });
                if (worktree.state) {
                    made = worktree.state;
                    journal.note({ extra: { isolate: journalFacts(made) } });
                }
                return worktree;
            },
        };
    }
    // A TERM of a cancel that comes after the job has ended finds this listener, so it cannot end `run` before its
    // last steps: the flaky note, the worktree, the done notice and the removal of its own request.
    const lateTerm = () => {};
    signals.on("SIGTERM", lateTerm);
    const waitDeps = { ...deps, sleep: watch.sleep, leaving: watch.leaving };
    const runIt = async () => {
        if (!outer) return runInLine(job, waitDeps, deps);
        const nested = await runNested({ ...job, outer }, waitDeps, deps);
        if (!nested.parentGone) return nested.exit;
        say(`parent gone: "${outer.label}", pid ${outer.pid}, ended while this run waited for a nested place; `
            + "joins the line as a normal run");
        journal.note({ details: ownDetails });
        return runInLine({ ...job, waitFrom: nested.waitFrom, tally: nested.tally }, waitDeps, deps);
    };
    try {
        const exit = await runIt();
        const note = failedRunNote(journal.written(), check, files.journal, { ...flakyOptions, now: deps.now() });
        if (note) say(note);
        if (made) {
            const done = { home: files.home, now: new Date(deps.now()).toISOString() };
            for (const line of finishIsolate(made, journal.written(), exit, done)) say(line);
        }
        sendDone(journal.written(), settings.notifyDoneMin, deps.notify);
        return exit;
    } finally {
        watch.drop();
        dropCancel({ ...OWNER, pid }, files);
        signals.off("SIGTERM", lateTerm);
    }
}

/** The id of the scheduled job that started this run, from SCHEDULED_MARKER, or null; anything but 8 hex digits is
 *  no id. */
export function scheduledBy(env) {
    const id = env?.[SCHEDULED_MARKER];
    return typeof id === "string" && /^[0-9a-f]{8}$/.test(id) ? id : null;
}

/** Sends the done notice of a job that ran at least minMin minutes, once its journal line is written. A notice that
 *  fails is dropped: it never changes the exit code. */
function sendDone(row, minMin, notify) {
    try {
        const alert = doneAlert(row, minMin);
        if (alert) notify(alert.title, alert.message);
    } catch { /* best effort */ }
}

/** The flaky note for a job that ended as a failed run, or null: for a pass, a stop, a run limit or anything else that
 *  is not a failed run, and for a check that is not flaky. The flaky window of the journal is read again, so the run
 *  that just ended counts, as do runs that ended while it ran; its own line is added when the write of it failed. */
function failedRunNote(row, check, journalFile, options) {
    if (!row || !isFailedRun(row)) return null;
    const rows = readWindow(journalFile, { since: options.now - options.windowDays * DAY }).rows;
    const own = rows.some((r) => r.pid === row.pid && r.queuedAt === row.queuedAt && r.endedAt === row.endedAt);
    return flakyNoteFor(own ? rows : [...rows, row], check, options);
}

/** Watches INT and TERM while a run waits: the first one is kept, and each wakes the wait. Returns { leaving, sleep,
 *  drop }: leaving() names that signal or gives null, sleep is deps.sleep made wakeable, and drop() removes the
 *  handlers; calling it again does nothing. */
function watchLeave(signals, sleep) {
    let leaving = null;
    let dropped = false;
    const sleeps = wakeableSleep(sleep);
    const leavers = LEAVE_SIGNALS.map((signal) => [signal, () => {
        leaving ??= signal;
        sleeps.wake();
    }]);
    for (const [signal, handler] of leavers) signals.on(signal, handler);
    const drop = () => {
        if (dropped) return;
        dropped = true;
        for (const [signal, handler] of leavers) signals.off(signal, handler);
    };
    return { leaving: () => leaving, sleep: sleeps.sleep, drop };
}

/** Journals a wait that ended without a slot or place, and gives its exit code: 130 for a signal, 75 for the wait
 *  limit, 8 for a TERM that came with a request of `dotime-queue cancel`, which says so through say(). Gives null when
 *  the wait ended with a slot or place and no signal is pending. job: { label, waitFrom?, cancelAsked }; where: what
 *  the job left, for the line. */
function endOfWait(waited, journal, leaving, { job, say, now, where, waitFrom }) {
    journal.note({ tally: waited.tally });
    const signal = waited.left ?? leaving;
    const cancelAt = signal === "SIGTERM" ? job.cancelAsked?.() ?? null : null;
    if (cancelAt !== null) {
        journal.finish("cancelled", EXIT.cancelled, { cancelledAt: new Date(cancelAt).toISOString() });
        say(`cancelled: exit ${EXIT.cancelled}, "${job.label}" left ${where} after ${minutesSince(waitFrom, now())} min waited, `
            + "as dotime-queue cancel asked; journalled as cancelled and not as failed");
        return EXIT.cancelled;
    }
    if (waited.left || leaving) {
        journal.finish("left", EXIT.left, { signal: waited.left ?? leaving });
        return EXIT.left;
    }
    if (waited.gaveUp) {
        journal.finish("gave-up", EXIT.gaveUp);
        return EXIT.gaveUp;
    }
    return null;
}

/** Runs a job that waits in line for a slot. job is the one runJob takes, with maxWait, and with waitFrom and tally
 *  only when it carries on an earlier wait. waitDeps are deps with the wakeable sleep and leaving() of runCommand. */
async function runInLine(job, waitDeps, deps) {
    const { pid, label, priority, kind, limit, project, cwd, settings, files, journal, maxWait } = job;
    const { signals } = deps;
    const queuedFrom = deps.now();
    const ticket = enqueue(pid, label, priority, files);
    let slot = null;
    const leaveLine = () => {
        rmSync(ticket, { force: true });
        releaseSlot(slot, pid);
    };
    signals.on("exit", leaveLine);
    const slotMeta = {
        kind, limitMin: limit.limitMin, killMin: limit.killMin, longRunMin: limit.longRunMin, project, cwd,
        ...(priority ? { priority: true } : {}),
    };
    try {
        const { waitFrom, tally } = job;
        const { capacity } = job;
        const waited = await waitForSlot({ pid, label, maxWait, slotMeta, settings, capacity, files, waitFrom, tally }, waitDeps);
        slot = waited.slot ?? null;
        const ended = endOfWait(waited, journal, waitDeps.leaving(), {
            job, say: deps.say, now: deps.now, where: "the line", waitFrom: waitFrom ?? queuedFrom,
        });
        if (ended !== null) return ended;
        rmSync(ticket, { force: true });
        if (waited.extra) {
            journal.addDetails({ extraSlot: true });
            const { base } = capacity ?? capacityOf(settings);
            deps.say(`extra slot: starts beyond the ${base} base slot${base === 1 ? "" : "s"} while the CPU has room`);
        }
        return await runJob({ ...job, waitFrom: waited.waitFrom }, slot, deps);
    } finally {
        leaveLine();
        signals.off("exit", leaveLine);
    }
}

/** Runs a nested job: in no slot, but in one of the places under its parent job, the one in outer, waiting for one
 *  when all are taken. It is noted in the nested folder from the start, so `status` can show it under its parent, and
 *  the note is the marker its own job is handed. job is the one runJob takes, without waitFrom, and with outer and
 *  maxWait; waitDeps are as for runInLine. While it waits, INT and TERM take it out as they take a job out of the
 *  line; from the handlers runJob adds onwards everything is the same as for a job in a slot. Resolves with { exit },
 *  or with { parentGone: true, tally, waitFrom } when the parent ended while the run waited; its note is removed
 *  then, and the caller sends it to the line. */
async function runNested(job, waitDeps, deps) {
    const { pid, label, outer, files, journal, maxWait, settings } = job;
    const { signals, say } = deps;
    const intro = `nested: inside "${outer.label}", pid ${outer.pid}`;
    const parent = { marker: markerOf(outer.file), pid: outer.pid, born: outer.born, slot: slotMarkerOf(outer) };
    const noteFrom = deps.now();
    const note = addNested(pid, label, parent, files, { waiting: true });
    let place = null;
    const leave = () => {
        rmSync(note, { force: true });
        releaseSlot(place, pid);
    };
    signals.on("exit", leave);
    try {
        const waited = await waitForPlace({ pid, label, parent: outer, maxWait, settings, files }, waitDeps);
        place = waited.place ?? null;
        if (waited.parentGone && !waitDeps.leaving()) return waited;
        const ended = endOfWait(waited, journal, waitDeps.leaving(), {
            job, say, now: deps.now, where: "the wait for a nested place", waitFrom: noteFrom,
        });
        if (ended !== null) return { exit: ended };
        say(waited.atOnce ? `${intro}; starts at once: no slot, no place in line, no health gate`
            : `${intro}; starts now that a nested place is free: no slot, no place in line, no health gate`);
        // The start is noted with the end of the wait, so the settle time of extra slots counts this run at once.
        updateSlot(note, pid, { waiting: undefined, startedAt: deps.now() });
        return { exit: await runJob({ ...job, waitFrom: waited.waitFrom, slotMarker: parent.slot }, note, deps) };
    } finally {
        leave();
        signals.off("exit", leave);
    }
}
