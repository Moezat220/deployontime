// The file helpers of the modules that keep state on disk: a JSON read that tells a missing file from a broken one,
// a JSON write that no reader ever sees half done, the removal of temporary files a dead process left behind, and an
// append that creates the folder first. A read follows a link (a settings file may be linked from elsewhere) but
// takes only a regular file, so a FIFO in its place cannot block the queue; an append never writes through a link,
// and the read of a file another program wrote for the queue (readOwnFile) never follows one.
// The files they create are private to the user (PRIVATE_FILE) and so are the
// folders (PRIVATE_DIR): they all live in the state folder.
import {
    appendFileSync, closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync,
    rmSync, statSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { PRIVATE_DIR, PRIVATE_FILE } from "./statedir.mjs";
import { MINUTE } from "./units.mjs";

/** How old a temporary file must be before it counts as abandoned by a process that died while writing it. */
export const STALE_TEMP_MS = MINUTE;

/** The name a file is written under before it is moved into place. It does not end in ".json", so a reader that
 *  lists entries by that ending skips it. */
export const tempName = (file) => `${file}.tmp-${process.pid}`;

/** Removes a temporary file that is older than STALE_TEMP_MS; a younger one is a write still in progress. */
export function dropOldTemp(file, now = Date.now()) {
    try {
        if (now - statSync(file).mtimeMs > STALE_TEMP_MS) rmSync(file, { force: true });
    } catch { /* already gone */ }
}

/** Removes the abandoned temporary files of one file, the ones tempName() gave it in any process. */
export function dropOldTemps(file, now = Date.now()) {
    const prefix = `${basename(file)}.tmp-`;
    let names = [];
    try { names = readdirSync(dirname(file)); } catch { return; }
    for (const name of names) if (name.startsWith(prefix)) dropOldTemp(join(dirname(file), name), now);
}

const { O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_RDWR } = constants;
const closeQuietly = (fd) => { if (fd !== undefined) try { closeSync(fd); } catch { /* already closed */ } };

/** The text of a file that another program wrote for the queue, read only when it is a regular file of this user, at
 *  most maxBytes long: { text }, or { problem } with one of "missing", "not a regular file" (a link, which is never
 *  followed, a FIFO, which is opened without waiting, a device or a folder), "another user's", "too large" or the
 *  error code. uid: this process's user, undefined where the system has none. anyOwner: true to read a file of any
 *  user, such as one the system keeps under /sys; the other rules still hold. */
export function readOwnFile(file, maxBytes, { uid = process.getuid?.(), anyOwner = false } = {}) {
    let fd;
    try { fd = openSync(file, O_RDONLY | O_NONBLOCK | O_NOFOLLOW); } catch (e) {
        if (e.code === "ENOENT") return { problem: "missing" };
        return { problem: e.code === "ELOOP" || e.code === "EMLINK" ? "not a regular file" : e.code ?? e.message };
    }
    try {
        const info = fstatSync(fd);
        if (!info.isFile()) return { problem: "not a regular file" };
        if (!anyOwner && uid !== undefined && info.uid !== uid) return { problem: "another user's" };
        if (info.size > maxBytes) return { problem: "too large" };
        const buffer = Buffer.alloc(maxBytes + 1);
        let length = 0;
        for (let n; length <= maxBytes && (n = readSync(fd, buffer, length, maxBytes + 1 - length, null)) > 0;) length += n;
        if (length > maxBytes) return { problem: "too large" };
        return { text: buffer.subarray(0, length).toString("utf8") };
    } catch (e) {
        return { problem: e.code ?? e.message };
    } finally { closeQuietly(fd); }
}

/** The parsed content of a JSON file, or fallback when there is none. A missing file is silent. For a file that
 *  exists but cannot be read, problem("unreadable", code) is called; for one that is not JSON, problem("invalid").
 *  Anything but a regular file (a folder, a FIFO, a device) is unreadable: it is opened without blocking and never
 *  read. */
export function readJson(file, fallback = null, problem = null) {
    let text, fd;
    try {
        fd = openSync(file, O_RDONLY | O_NONBLOCK);
        const info = fstatSync(fd);
        if (!info.isFile()) {
            problem?.("unreadable", info.isDirectory() ? "EISDIR" : "not a regular file");
            return fallback;
        }
        text = readFileSync(fd, "utf8");
    } catch (e) {
        if (e.code !== "ENOENT") problem?.("unreadable", e.code ?? e.message);
        return fallback;
    } finally { closeQuietly(fd); }
    try {
        return JSON.parse(text);
    } catch {
        problem?.("invalid");
        return fallback;
    }
}

/** Writes JSON under a temporary name and then moves it into place, creating the folder first. Throws when the
 *  file cannot be written; the temporary file is removed again in that case. mode: the permissions of the new file,
 *  PRIVATE_FILE by default (the umask can only take bits away). */
export function writeJsonAtomic(file, value, space = undefined, mode = PRIVATE_FILE) {
    mkdirSync(dirname(file), { recursive: true, mode: PRIVATE_DIR });
    const temp = tempName(file);
    try {
        rmSync(temp, { force: true });
        writeFileSync(temp, JSON.stringify(value, null, space), { mode });
        renameSync(temp, file);
    } catch (e) {
        rmSync(temp, { force: true });
        throw e;
    }
}

/** Appends text to a file, creating its folder first. A new file gets PRIVATE_FILE; one that a release before this
 *  rule left readable by the group or others is made private as well. The file must be a regular file and not a
 *  link. When its last line was cut off (no line feed at the end), a line feed is written first, so the new line is
 *  not glued onto the broken one. Returns false, without throwing, when that fails. */
export function appendLine(file, text) {
    let fd;
    try {
        mkdirSync(dirname(file), { recursive: true, mode: PRIVATE_DIR });
        fd = openSync(file, O_RDWR | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, PRIVATE_FILE);
        const info = fstatSync(fd);
        if (!info.isFile()) return false;
        if (info.mode & 0o077) fchmodSync(fd, PRIVATE_FILE);
        let start = "";
        if (info.size > 0) {
            const last = Buffer.alloc(1);
            if (readSync(fd, last, 0, 1, info.size - 1) === 1 && last[0] !== 0x0a) start = "\n";
        }
        appendFileSync(fd, start + text);
        return true;
    } catch { return false; } finally { closeQuietly(fd); }
}
