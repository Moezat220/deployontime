// Long timers, and a sleep that can be ended early. Node fires a timer longer than about 24 days after 1 ms, so a
// longer wait is made of several timers in a row.
import { MINUTE } from "./units.mjs";

/** The longest wait one Node timer can hold, in ms. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** An unref'd timer measured in minutes. Returns a function that cancels it, also when the wait is made of several
 *  timers in a row. schedule and unschedule stand in for setTimeout and clearTimeout. */
export function afterMinutes(min, fn, schedule = setTimeout, unschedule = clearTimeout) {
    let current = null;
    const step = (ms) => {
        const next = () => (ms > MAX_TIMER_MS ? step(ms - MAX_TIMER_MS) : fn());
        current = schedule(next, Math.min(ms, MAX_TIMER_MS)).unref();
    };
    step(min * MINUTE);
    return () => unschedule(current);
}

/** An unref'd timer in ms. Returns a function that cancels it. */
export function afterMs(ms, fn) {
    const timer = setTimeout(fn, ms).unref();
    return () => clearTimeout(timer);
}

/** A sleep of ms on a timer that keeps the process waiting. It ends early, and clears its timer, when options.signal
 *  is aborted; a signal aborted already sets no timer. schedule and unschedule stand in for setTimeout and
 *  clearTimeout. */
export function sleepMs(ms, { signal } = {}, schedule = setTimeout, unschedule = clearTimeout) {
    return new Promise((resolve) => {
        if (signal?.aborted) return resolve();
        const finish = () => {
            unschedule(timer);
            signal?.removeEventListener("abort", finish);
            resolve();
        };
        const timer = schedule(finish, ms);
        signal?.addEventListener("abort", finish, { once: true });
    });
}

/** Wraps sleep(ms, options) so that wake() ends the current sleeps and makes every later one end at once; options
 *  are handed on. A sleep that has ended, either way, is dropped from the list of sleeps to wake, so many sleeps in a
 *  row keep nothing. pending() is the number of sleeps that have not ended. */
export function wakeableSleep(sleep) {
    const sleeping = new Set();
    let woken = false;
    return {
        sleep(ms, options) {
            if (woken) return Promise.resolve();
            return new Promise((resolve) => {
                const finish = () => { if (sleeping.delete(finish)) resolve(); };
                sleeping.add(finish);
                sleep(ms, options).then(finish);
            });
        },
        wake() {
            woken = true;
            for (const finish of [...sleeping]) finish();
        },
        pending: () => sleeping.size,
    };
}
