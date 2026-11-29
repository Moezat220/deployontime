// The windowed journal reader. The journal only grows, so nothing reads it whole: readWindow() reads it from the end,
// in chunks of a fixed size, only as far back as the rules that read it need, and never more than a byte cap. A run
// asks for the largest of its windows (runWindowMs): the run-limit window, the flaky window and the fail-stop window;
// `history`, `reasons` and `flaky` ask for their own --days. A journal that cannot be read, or whose window holds
// more than the cap, is reported by the result and never counts as an empty journal without a word (journalWarning).
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { dateTime } from "./clock.mjs";
import { DAY, HOUR } from "./units.mjs";

/** The bytes read at a time. */
export const READ_CHUNK = 1024 * 1024;
/** The most bytes read for one window. */
export const READ_MAX_BYTES = 32 * 1024 * 1024;
// Lines are written when a job ends, so they come in the order of their end time, give or take the clocks of the
// processes that write them. A line whose latest time lies this much before the window counts as far out of it, and
// reading stops only once such lines filling half a chunk were met in a row. Only lines close below the window count
// toward that stop: within one window length, or CLOCK_ERROR_MS when that is longer. A line older than that was
// written under a wrong clock; it is skipped and never ends the read, however many such lines come in a row, and only
// the byte cap ends a read through them. Lines in the slack itself are read on but not returned.
const ORDER_SLACK_MS = DAY;
const CLOCK_ERROR_MS = 365 * DAY;
const NEWLINE = 0x0a;

// The latest of the times a line holds; a line without one is always taken.
function rowTime(row) {
    const times = [row?.endedAt, row?.startedAt, row?.queuedAt].map((t) => Date.parse(t)).filter(Number.isFinite);
    return times.length ? Math.max(...times) : NaN;
}

/** The window a run reads: the largest of the run-limit window, the flaky window and the fail-stop window, in ms. A
 *  pass stamp is looked for in the same window. */
export function runWindowMs(settings) {
    const { windowDays, failWindowHours } = settings.limits;
    return Math.max(windowDays * DAY, settings.flakyWindowDays * DAY, failWindowHours * HOUR);
}

/** Reads the journal rows whose latest time is `since` (ms) or later, oldest first, from the end of the file, chunk
 *  bytes at a time and at most maxBytes in all; text that is not JSON is skipped. now: the end of the window, for its
 *  length. fs: the openSync, fstatSync,
 *  readSync and closeSync to use. Returns { rows, bytes, complete, reachedAt, problem }: bytes is how much was read;
 *  complete is false when the cap was reached before the window was; reachedAt is the latest time of the oldest line
 *  read that was not far out of the window; problem says why the file could not be read, or is null. A missing file
 *  is an empty journal, with no problem. A link, a FIFO or anything else that is no regular file is not read: it is
 *  opened without following a link and without waiting, and reported as a problem. */
export function readWindow(file, { since = -Infinity, now = Date.now(), maxBytes = READ_MAX_BYTES, chunk = READ_CHUNK, fs } = {}) {
    const io = { openSync, fstatSync, readSync, closeSync, ...fs };
    const found = [];
    let fd;
    try {
        fd = io.openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    } catch (e) {
        if (e.code === "ENOENT") return { rows: [], bytes: 0, complete: true, reachedAt: null, problem: null };
        return { rows: [], bytes: 0, complete: false, reachedAt: null, problem: `cannot be read (${e.code ?? e.message})` };
    }
    let regular = false;
    try { regular = io.fstatSync(fd).isFile?.() ?? true; } catch { /* judged below */ }
    if (!regular) {
        try { io.closeSync(fd); } catch { /* already closed */ }
        return { rows: [], bytes: 0, complete: false, reachedAt: null, problem: "cannot be read (it is not a regular file)" };
    }
    let bytes = 0;
    let reachedAt = null;
    let complete = false;
    try {
        let pos = io.fstatSync(fd).size;
        let carry = Buffer.alloc(0);
        const stop = since - ORDER_SLACK_MS;
        const clockError = stop - Math.max(now - since, CLOCK_ERROR_MS);
        // The bytes of the lines far out of the window met in a row, since the last line that was not.
        let outBytes = 0;
        // Gives true once lines far out of the window filling half a chunk were met in a row; lines with a wrong clock
        // neither count nor break the row.
        const take = (text, size) => {
            let row;
            try { row = JSON.parse(text); } catch { return false; }
            // A line of JSON that is not an object (null, a number, a list) is no row.
            if (typeof row !== "object" || row === null || Array.isArray(row)) return false;
            const at = rowTime(row);
            if (at < clockError) return false;
            if (at < stop) {
                outBytes += size;
                return outBytes >= chunk / 2;
            }
            outBytes = 0;
            if (Number.isFinite(at)) reachedAt = at;
            if (!(at < since)) found.push(row);
            return false;
        };
        for (;;) {
            if (pos === 0) {
                if (carry.length) take(carry.toString("utf8"), carry.length);
                complete = true;
                break;
            }
            if (bytes >= maxBytes) break;
            const size = Math.min(chunk, pos, maxBytes - bytes);
            const part = Buffer.alloc(size);
            let got = 0;
            while (got < size) {
                const n = io.readSync(fd, part, got, size - got, pos - size + got);
                if (n <= 0) break;
                got += n;
            }
            if (got < size) throw Object.assign(new Error("short read"), { code: "EIO" });
            pos -= size;
            bytes += size;
            const joined = carry.length ? Buffer.concat([part, carry]) : part;
            // Whole lines are taken from the end back; the text before the first newline may be the end of a line that
            // starts in the next chunk back, so it is kept for that one.
            let end = joined.length;
            let reached = false;
            for (let at = joined.lastIndexOf(NEWLINE, end - 1); at >= 0; at = at === 0 ? -1 : joined.lastIndexOf(NEWLINE, at - 1)) {
                if (end - at > 1 && take(joined.toString("utf8", at + 1, end), end - at)) { reached = true; break; }
                end = at;
            }
            if (reached) { complete = true; break; }
            carry = joined.subarray(0, end);
        }
    } catch (e) {
        return { rows: [], bytes, complete: false, reachedAt: null, problem: `cannot be read (${e.code ?? e.message})` };
    } finally {
        try { io.closeSync(fd); } catch { /* closed already */ }
    }
    return { rows: found.reverse(), bytes, complete, reachedAt, problem: null };
}

/** The rows of a report over the window from `since`, with the warning line of journalWarning() handed to warn when
 *  the read did not cover it. options: for readWindow(), as tests give them. Returns { rows, warning }. */
export function reportRows(file, since, { tz, warn = () => {}, options } = {}) {
    const read = readWindow(file, { since, ...options });
    const warning = journalWarning(read, file, { tz, what: "the counts leave out what was not read" });
    if (warning) warn(warning);
    return { rows: read.rows, warning };
}

/** The rows of the window a run reads (runWindowMs), for a reader that judges as `run` does, as `release` does for its
 *  run limits and its dry run: { rows, warning }, with the line of journalWarning() when the read did not cover the
 *  window, else null. what: as journalWarning() takes it; options: for readWindow(), as tests give them. */
export function runWindowRows(file, settings, { tz, now = Date.now(), what, options } = {}) {
    const read = readWindow(file, { since: now - runWindowMs(settings), now, ...options });
    return { rows: read.rows, warning: journalWarning(read, file, { tz, what }) };
}

/** The pass stamp shown by `passed` and queue_passed, from the window a run reads, as findStamp() gives it: a read
 *  that did not cover the window gives no stamp, as `run` then skips nothing. find(rows) calls findStamp(). Returns
 *  { stamp, text, warning }. */
export function stampFromWindow(file, settings, find, { tz, now = Date.now(), options } = {}) {
    const read = readWindow(file, { since: now - runWindowMs(settings), now, ...options });
    const warning = journalWarning(read, file, { tz, what: "no run is skipped on a pass stamp" });
    if (warning) return { stamp: null, text: "no stamp: the journal window could not be read whole", warning };
    return { ...find(read.rows), warning: null };
}

const MB = 1024 * 1024;
/** The one warning line for a read that did not cover its window, or null when it did. read: from readWindow(); what:
 *  what the reader goes without, as words that follow "; ". */
export function journalWarning(read, file, { tz, what = "" } = {}) {
    if (!read.problem && read.complete) return null;
    const tail = what ? `; ${what}` : "";
    if (read.problem) return `journal: ${file} ${read.problem}${tail}; hint: check the file, or move it away to start a new one`;
    const back = read.reachedAt === null ? "" : `, back to ${dateTime(read.reachedAt, tz)}`;
    const size = read.bytes >= MB ? `${Math.round(read.bytes / MB)} MB` : `${read.bytes} bytes`;
    return `journal: ${file} holds more in the window than the ${size} read at most; only its newest lines were read`
        + `${back}${tail}; hint: move the journal away to start a new one`;
}
