// Stand-ins for the tests, kept apart from testkit.mjs, which hands them on: Node options that make a started script
// see another platform, core count or clock, and stand-ins for fs.watch and for timers that fire only when asked.
import { EventEmitter } from "node:events";

/** Node options that make a started script see another process.platform, so a test can start the macOS or the
 *  Linux branch of a script on any machine. */
export function asPlatform(platform) {
    const preload = `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });`;
    return ["--import", `data:text/javascript,${encodeURIComponent(preload)}`];
}

/** Node options that make a started script see this many cores from os.availableParallelism(), so a test can start
 *  a script as on a computer of another size. With asPlatform("darwin") the script reads no control group either, so
 *  its CPU budget is exactly these cores on any machine. */
export function asCores(cores) {
    const preload = "import os from \"node:os\"; import { syncBuiltinESMExports } from \"node:module\"; "
        + `os.availableParallelism = () => ${Number(cores)}; syncBuiltinESMExports();`;
    return ["--import", `data:text/javascript,${encodeURIComponent(preload)}`];
}

/** Node options that make performance.now() in a started script run `times` as fast, so a wait it measures on that
 *  clock ends in a moment. Timers keep their real pace. */
export function fastClock(times = 1000) {
    const preload = "const real = performance.now.bind(performance), from = real(); "
        + `performance.now = () => from + (real() - from) * ${Number(times)};`;
    return ["--import", `data:text/javascript,${encodeURIComponent(preload)}`];
}

/** Node options that make a started script create `file` the first time it reads performance.now(), so a test can
 *  see that a wait measured on that clock has begun. Given after fastClock() when both are used, as that one reads
 *  the clock when it loads. */
export function clockSeen(file) {
    const preload = "import { writeFileSync } from \"node:fs\"; const real = performance.now.bind(performance); let seen = false; "
        + `performance.now = () => { if (!seen) { seen = true; writeFileSync(${JSON.stringify(file)}, ""); } return real(); };`;
    return ["--import", `data:text/javascript,${encodeURIComponent(preload)}`];
}

/** A stand-in for fs.watch(dir, options, listener): each watcher is an emitter with close(), and emit(dir, name)
 *  calls the listener of every open watcher of that folder. A folder in missing throws ENOENT, as fs.watch does for a
 *  folder that is not there; the set may be changed later. */
export function fakeWatch(missing = new Set()) {
    const made = [];
    const watch = (dir, options, listener) => {
        if (missing.has(dir)) throw Object.assign(new Error(`no such folder: ${dir}`), { code: "ENOENT" });
        const watcher = Object.assign(new EventEmitter(), { dir, options, listener, closed: false });
        watcher.close = () => { watcher.closed = true; };
        made.push(watcher);
        return watcher;
    };
    const live = () => made.filter((w) => !w.closed);
    const emit = (dir, name, event = "rename") => { for (const w of live()) if (w.dir === dir) w.listener(event, name); };
    return { watch, made, live, emit };
}

/** Timers as later(ms, fn) takes them, returning a function that cancels the timer; they fire only when fire() is
 *  called. pending lists the times of the timers not yet fired or cancelled, made counts every timer set. */
export function fakeTimers() {
    const waiting = new Set();
    let made = 0;
    return {
        later: (ms, fn) => {
            const timer = { ms, fn };
            waiting.add(timer);
            made++;
            return () => waiting.delete(timer);
        },
        fire() { for (const timer of [...waiting]) { waiting.delete(timer); timer.fn(); } },
        get pending() { return [...waiting].map((t) => t.ms); },
        get made() { return made; },
    };
}
