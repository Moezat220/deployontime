// The job of `run` once it holds its slot or its place: runJob starts it in its own process group under the run
// limit, passes signals on, stops it at the limit or on a cancel request, and writes its journal line.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { minutesSince } from "./clock.mjs";
import { RERUN_MARKER } from "./lost.mjs";
import { GROUP_FILE, readStartFailure, wrapperEnd } from "./job-wrapper.mjs";
import { failReason } from "./failreason.mjs";
import { jobEnd } from "./journal.mjs";
import { longRunAlert } from "./notices.mjs";
import { JOB_MARKER, markerOf, NO_SKIP_MARKER, PARENT_MARKER } from "./nested.mjs";
import { killTree, signalGroup, stopLeftGroup } from "./proctree.mjs";
import { startMarks } from "./linux.mjs";
import { releaseSlot, snapshot, updateSlot } from "./slots.mjs";
import { MAX_TIMER_MS, sleepMs } from "./timer.mjs";
import { SCHEDULED_MARKER } from "./tick.mjs";
import { EXIT, leftText, noNoteText, ownFields, reasonOf, viaNested } from "./run-end.mjs";

const WRAPPER = fileURLToPath(new URL("./job-wrapper.mjs", import.meta.url));

// Signals that are passed on to a running job; run-deps.mjs holds the ones that take a waiting job out of the line.
const FORWARD_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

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
 *  stops it, TERM, KILL after the grace and the same backstop, and journalled as cancelled with the cancelled exit; whichever of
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
