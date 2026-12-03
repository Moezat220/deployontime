// The direct steps of a release job (deploy, verify, rollback): how each is run in a process group of its own under a
// run limit, how a stop reaches it, and when a stop is not passed on because the `release` process is gone.
import { spawn as spawnProcess } from "node:child_process";
import { RELAY_NO_START, relayWords } from "./step-relay.mjs";
import { MINUTE } from "./units.mjs";

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

export const minutes = (ms) => Math.round((ms / MINUTE) * 10) / 10;

/** How a direct step ended, as a few words, or null when it exited 0. ran: from runDirect(). */
export function stepFailure(name, ran) {
    if (ran.startFailed) return `${name} could not start: ${ran.startFailed}`;
    if (ran.timedOut) {
        const limit = ran.limitSec !== undefined && ran.limitSec < 60 ? `${ran.limitSec} s` : `${ran.limitMin} min`;
        return `${name} was cut off at its run limit of ${limit}`;
    }
    if (ran.stopped) return `${name} was stopped by ${ran.stopped}`;
    if (ran.signal) return `${name} ended by ${ran.signal}`;
    return ran.code === 0 ? null : `${name} exited ${ran.code}`;
}

/** Runs the words directly, in a process group of their own, and resolves with { code, signal, timedOut, stopped,
 *  startFailed, limitMin, limitSec }. After limitMs the group gets TERM, and KILL graceMs later. With watch, a stop
 *  signal that the release job receives is passed on the same way and named in stopped, and a stop that was received
 *  already starts nothing at all. onSpawn(child) is called once the child is started. stdin is closed, so a step can
 *  never wait for input. With relay ({ holder, checkMs }), the step runs through step-relay.mjs, which leads its group
 *  and keeps its output flowing once the `release` process (holder) is gone, so a step left to finish never dies of a
 *  broken pipe. */
export function runDirect(argv, { cwd, env, limitMs, graceMs, watch = null, onSpawn = null, relay = null }, spawn = spawnProcess) {
    return new Promise((resolve) => {
        const limitMin = minutes(limitMs), limitSec = Math.round(limitMs / 1000);
        const already = watch?.stopped?.() ?? null;
        if (already) {
            resolve({ code: null, signal: null, timedOut: false, stopped: already, limitMin, limitSec });
            return;
        }
        let child;
        try {
            const words = relay ? relayWords(argv, relay) : argv;
            const stdio = ["ignore", "inherit", "inherit", ...(relay ? ["pipe"] : [])];
            child = spawn(words[0], words.slice(1), { cwd, env, stdio, detached: true });
        } catch (e) {
            resolve({ startFailed: e.message, limitMin, limitSec });
            return;
        }
        try { onSpawn?.(child); } catch { /* the step runs all the same */ }
        let timedOut = false, stopped = null, done = false, killer = null;
        const group = (signal) => {
            try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch { /* gone */ } }
        };
        const stop = () => {
            group("SIGTERM");
            killer ??= setTimeout(() => group("SIGKILL"), graceMs);
        };
        const timer = setTimeout(() => { timedOut = true; stop(); }, Math.min(limitMs, 2 ** 31 - 1));
        const unwatch = watch?.onStop((signal) => { stopped ??= signal; stop(); }) ?? (() => {});
        const finish = (result) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (killer) clearTimeout(killer);
            unwatch();
            resolve({ ...result, limitMin, limitSec });
        };
        // The relay names on descriptor 3 a step it could not start.
        let notStarted = "";
        child.stdio?.[3]?.on("data", (chunk) => { notStarted += chunk; });
        child.on("error", (e) => finish({ startFailed: e.message }));
        child.on(relay ? "close" : "exit", (code, signal) => {
            // A step that was cut off may have left processes in its group behind.
            if (timedOut || stopped) group("SIGKILL");
            if (relay && code === RELAY_NO_START && notStarted.trim()) finish({ startFailed: notStarted.trim() });
            else finish({ code, signal, timedOut, stopped });
        });
    });
}

/** Watches the stop signals for the whole release: stopped() names the first one, or gives null; onStop(fn) calls fn
 *  on each and returns a function that ends that; drop() removes the handlers. fn gets the signal and an object made
 *  for this one signal and handed to every fn of it, which goneAt() keeps the answer of the reading in. */
export function stopWatch(signals = process) {
    let first = null;
    const subscribers = new Set();
    const handler = (signal) => {
        first ??= signal;
        const stop = {};
        for (const fn of [...subscribers]) fn(signal, stop);
    };
    for (const signal of STOP_SIGNALS) signals.on(signal, handler);
    return {
        stopped: () => first,
        onStop(fn) {
            subscribers.add(fn);
            return () => subscribers.delete(fn);
        },
        drop: () => { for (const signal of STOP_SIGNALS) signals.off(signal, handler); },
    };
}

/** The watch a direct step is given (see runDirect): the stops of watch, but only those that arrive while the
 *  `release` process lives. A stop that arrives once it has died (orphaned() is true) is the queue clearing up after
 *  it, not a person's choice: a deploy stopped halfway is the worst state the live target can be left in, so the step
 *  is left to finish, and the claim stays held while it runs. */
export function stepWatch(watch, orphaned) {
    return {
        stopped: () => (orphaned() ? null : watch.stopped()),
        onStop: (fn) => watch.onStop((signal, stop) => { if (!goneAt(stop, orphaned)) fn(signal); }),
    };
}

/** Whether the `release` process is gone, for one stop signal: stop is the object stopWatch() made for it. The first
 *  handler of that signal reads orphaned() and the others get the same answer, so the release job and the step it runs
 *  never act on two answers for one signal: the job's "not gone" and then the step's "gone" would leave the deploy
 *  running and no end line written. Without stop, it reads anew. */
export const goneAt = (stop, orphaned) => (stop ? (stop.gone ??= !!orphaned?.()) : !!orphaned?.());

/** Whether the `release` process is gone, from up to three readings: gone() (processGone() of its claim entry), then
 *  zombie() (it has died and its parent has not reaped it yet), then gone() once more. A process only goes from alive
 *  to dead and not reaped to reaped, so gone at the third reading means it was reaped between the first two, which
 *  would each have said no. A reading that already said gone ends it. */
export function releaseGone({ gone, zombie }) {
    return gone() || zombie() || gone();
}

/** Runs verify up to its tries, everySec apart: { ok, tries }, ok at the first exit 0. after is "deploy" or
 *  "rollback", and expected the commit that should be live by then: verify alone gets both, as DOTIME_VERIFY_AFTER and
 *  DOTIME_VERIFY_COMMIT, since after a rollback the commit to find is the previous release, not the release commit. */
export async function verifyLoop(verify, deps, env, after, expected) {
    const when = `after the ${after}`;
    const verifyEnv = { ...env, DOTIME_VERIFY_COMMIT: expected, DOTIME_VERIFY_AFTER: after };
    for (let n = 1; n <= verify.tries; n++) {
        const limitMs = verify.timeoutSec * 1000;
        const ran = await deps.spawnStep(verify.command, { env: verifyEnv, limitMs, name: "verify" });
        const failed = stepFailure("verify", ran);
        if (!failed) {
            deps.say(`release: verify ${when}: passed on try ${n} of ${verify.tries}`);
            return { ok: true, tries: n };
        }
        deps.say(`release: verify ${when}: try ${n} of ${verify.tries} failed, ${failed}`);
        if (n < verify.tries) await deps.sleep(verify.everySec * 1000);
    }
    return { ok: false, tries: verify.tries };
}
