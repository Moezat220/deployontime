// The notice book of the scheduled-job tick: one notice for a problem that would otherwise come back every minute.
// Its own module because it keeps its own file, apart from what the tick decides for each job.
import { readJson, writeJsonAtomic } from "./files.mjs";
import { OWNER_ONLY } from "./timetable.mjs";

/** The notices the tick sends for a problem that would otherwise come back every minute, kept in a file by a key:
 *  once(key, value, title, message) sends one only when the key had another value, and only once that is saved, so
 *  it is never sent each minute; clear(key) forgets it when the problem is gone. When even that file cannot be saved,
 *  as on a full disk, the notice goes out on the tick in minute 0 of each hour only, so it is still told, at most
 *  once an hour. now: the time of this tick in ms. */
export function noticeBook(file, notify, now = Date.now()) {
    const kept = readJson(file, {}) ?? {};
    const save = () => {
        try { writeJsonAtomic(file, kept, undefined, OWNER_ONLY); return true; } catch { return false; }
    };
    return {
        once(key, value, title, message) {
            if (kept[key] === value) return;
            kept[key] = value;
            if (!save()) {
                delete kept[key];
                if (new Date(now).getUTCMinutes() !== 0) return;
            }
            try { notify(title, message); } catch { /* a notice that fails changes nothing */ }
        },
        clear(key) {
            if (!(key in kept)) return;
            delete kept[key];
            save();
        },
    };
}
