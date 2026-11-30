// Wakes a waiting job as soon as an entry of the folders its decision depends on changes, so it looks again at once
// instead of only when its poll time has passed. Watching is a hint, never the rule: the poll stays the fallback, a
// folder that cannot be watched (missing, or no watching on this system) is tried again at the next look, a watcher
// that fails is closed, and a change that no event reports is found by the next poll as before. Changes are counted,
// so one that comes between the look and the wait is not lost. Events close together give one look: each one starts
// the short settle time again. An event that names a temporary file (tempName in files.mjs) is no change: it is a
// write in progress, and the look itself writes such files when it tries a slot or place. Nor is an entry the look
// itself wrote or removed, such as an extra slot taken and given back or the ticket of a dead job pruned (own()): it
// would wake the job for a look that changes nothing, again and again while the look writes it.
import { watch as watchFolder } from "node:fs";
import { basename } from "node:path";
import { afterMs } from "./timer.mjs";

/** How long the folders must stay quiet after a change before the waiting job looks, in ms. */
export const SETTLE_MS = 25;

/** Is this name one that tempName() gives, a write still in progress? */
export const isTempName = (name) => String(name).includes(".tmp-");

/** Watches the folders dirs for changes. options: watch, as fs.watch(dir, options, listener) and returning an
 *  emitter with close(); later(ms, fn), a timer that returns a function to cancel it; settleMs. Returns { mark,
 *  own, sleep, close, watching }:
 *  - mark() opens the watchers that are not open yet, forgets the entries own() named, and gives the count of changes
 *    so far; call it before a look;
 *  - own(file) names an entry the look wrote or removed itself: an event that names it is no change until the next
 *    mark();
 *  - sleep(ms, since, fallback) waits until a change after the count since has settled, or until fallback(ms,
 *    { signal }) has ended, whichever comes first; the signal aborts the fallback once the wait is over;
 *  - close() closes every watcher and timer and ends a sleep that is still waiting; it can be called again;
 *  - watching() is the number of folders watched now.
 *  The watchers do not keep the process alive; while it sleeps, the fallback does. */
export function watchChanges(dirs, { watch = watchFolder, later = afterMs, settleMs = SETTLE_MS } = {}) {
    const open = new Map();
    const mine = new Set();
    let changes = 0;
    let waiting = null;
    let closed = false;
    const changed = (name) => {
        if (name !== null && name !== undefined && (isTempName(name) || mine.has(String(name)))) return;
        changes++;
        waiting?.poke();
    };
    const drop = (dir, watcher) => {
        if (open.get(dir) === watcher) open.delete(dir);
        try { watcher.close(); } catch { /* closed already */ }
    };
    const openAll = () => {
        for (const dir of dirs) {
            if (closed || open.has(dir)) continue;
            try {
                const watcher = watch(dir, { persistent: false }, (_event, name) => changed(name));
                watcher.on("error", () => drop(dir, watcher));
                open.set(dir, watcher);
            } catch { /* not there yet, or no watching here: the poll holds, and the next look tries again */ }
        }
    };
    openAll();
    return {
        mark() {
            mine.clear();
            openAll();
            return changes;
        },
        own(file) {
            mine.add(basename(String(file)));
        },
        sleep(ms, since, fallback) {
            return new Promise((resolve) => {
                const stop = new AbortController();
                let cancelSettle = null;
                const entry = {
                    poke() {
                        cancelSettle?.();
                        cancelSettle = later(settleMs, entry.finish);
                    },
                    finish() {
                        if (waiting !== entry) return;
                        waiting = null;
                        cancelSettle?.();
                        cancelSettle = null;
                        stop.abort();
                        resolve();
                    },
                };
                waiting = entry;
                fallback(ms, { signal: stop.signal }).then(entry.finish, entry.finish);
                if (closed) entry.finish();
                else if (changes !== since) entry.poke();
            });
        },
        close() {
            closed = true;
            for (const [dir, watcher] of [...open]) drop(dir, watcher);
            waiting?.finish();
        },
        watching: () => open.size,
    };
}
