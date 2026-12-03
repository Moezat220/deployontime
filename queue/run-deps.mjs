// What `run` takes from the process: its real deps, the folder a job runs in, the id of the scheduled job that started
// it, and the signals that take a waiting job out of the line. Kept apart from the steps, which get them as deps.
import { spawn as spawnProcess } from "node:child_process";
import { gitState as readGitState } from "./git.mjs";
import { addNotice as storeNotice } from "./notices.mjs";
import { printable } from "./redact.mjs";
import { SCHEDULED_MARKER } from "./tick.mjs";
import { afterMs, sleepMs, wakeableSleep } from "./timer.mjs";
import { watchChanges } from "./wake.mjs";

// Signals that take a waiting job out of the line.
const LEAVE_SIGNALS = ["SIGINT", "SIGTERM"];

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

/** The id of the scheduled job that started this run, from SCHEDULED_MARKER, or null; anything but 8 hex digits is
 *  no id. */
export function scheduledBy(env) {
    const id = env?.[SCHEDULED_MARKER];
    return typeof id === "string" && /^[0-9a-f]{8}$/.test(id) ? id : null;
}

/** Watches INT and TERM while a run waits: the first one is kept, and each wakes the wait. Returns { leaving, sleep,
 *  drop }: leaving() names that signal or gives null, sleep is deps.sleep made wakeable, and drop() removes the
 *  handlers; calling it again does nothing. */
export function watchLeave(signals, sleep) {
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
