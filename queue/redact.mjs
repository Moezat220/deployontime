// Redaction of command words before they are printed or stored. Each word is looked at part by part, split at spaces,
// so a shell string such as `sh -c "deploy --token X"` is redacted as well as a list of words. A value is hidden when
// it follows a flag whose name holds token, key, secret, pass, auth, bearer, credential, cookie or session, in both
// spellings (`--token x` and `--token=x`); when it follows `-t` or `-p`; when it is the password in the value of `-u`
// or `--user` (`<user>:<password>`); when it is the value of a NAME=value part with such a name; when it follows `Bearer`;
// when it is the value of an `Authorization:` or `Cookie:` header, or of a header whose name ends in key, token,
// secret or auth (`X-Api-Key:`); and when it is the user and password in a URL (the part between `://` and `@`). Only the
// words are looked at: the environment is never printed or stored, and the output of the commands is shown as it is.
import { createHmac, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dropOldTemp, tempName } from "./files.mjs";
import { join } from "node:path";
import { cmdString } from "./commands.mjs";
import { PRIVATE_FILE } from "./statedir.mjs";

/** What a hidden value is replaced with. */
export const REDACTED = "***";
const SECRET_NAME = /token|key|secret|pass|auth|bearer|credential|cookie|session/i;
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_.-]*)=/;
// A header whose value is a secret: Authorization, Cookie, and any name that ends in key, token, secret or auth, such
// as X-Api-Key or X-Auth-Token.
const HEADER_NAME = "(?:proxy-)?authorization|(?:set-)?cookie|[a-z0-9-]*(?:key|token|secret|auth)";
const HEADER = new RegExp(`\\b(${HEADER_NAME})(\\s*:)(\\s*)([^'"]*)`, "gi");
const HEADER_LAST = new RegExp(`\\b(?:${HEADER_NAME})\\s*:\\s*$`, "i");
// Flags whose value is a secret although the name does not say so: -p (a password), and -u and --user, whose value is
// user:password; of that only the part after the first colon is hidden.
const SHORT_SECRET = new Set(["-t", "-p"]);
const USER_FLAG = new Set(["-u", "--user"]);
const hideAfterColon = (value) => (value.includes(":") ? `${value.slice(0, value.indexOf(":") + 1)}${REDACTED}` : value);
const URL_USER = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@'"]+@/gi;
const QUOTES = /^['"]*/;

/** One part (a word, or a piece of one between spaces) with its secrets hidden: { text, hideNext }. hideNext says
 *  that the part after it is a value to hide. */
function redactPart(part) {
    const lead = QUOTES.exec(part)[0];
    const bare = part.slice(lead.length);
    if (/^bearer$/i.test(bare.replace(/['"]+$/, ""))) return { text: part, hideNext: true };
    if (bare.startsWith("-")) {
        const eq = bare.indexOf("=");
        const name = eq < 0 ? bare.replace(/['"]+$/, "") : bare.slice(0, eq);
        if (SECRET_NAME.test(name) || SHORT_SECRET.has(name)) {
            return eq < 0 ? { text: part, hideNext: true } : { text: `${lead}${name}=${REDACTED}`, hideNext: false };
        }
        if (USER_FLAG.has(name)) {
            return eq < 0 ? { text: part, hideNext: "user" } : { text: `${lead}${name}=${hideAfterColon(bare.slice(eq + 1))}`, hideNext: false };
        }
        return { text: part, hideNext: false };
    }
    const assigned = ASSIGNMENT.exec(bare);
    if (assigned && SECRET_NAME.test(assigned[1])) return { text: `${lead}${assigned[1]}=${REDACTED}`, hideNext: false };
    return { text: part.replace(URL_USER, `$1${REDACTED}@`), hideNext: false };
}

/** The words with every secret value replaced by REDACTED. A part that asks for the next one to be hidden hides it,
 *  whatever it is, also when it is the first part of the next word, and a header name at the end of a word hides the
 *  whole next word: hiding one too many is safer than showing one. */
export function redactArgs(args) {
    const out = [];
    let hideNext = false;
    for (const arg of args ?? []) {
        const word = String(arg);
        if (hideNext === "word") {
            out.push(REDACTED);
            hideNext = false;
            continue;
        }
        const headerLast = HEADER_LAST.test(word);
        const headed = word.replace(HEADER, (all, name, colon, gap, value) => (value ? `${name}${colon}${gap}${REDACTED}` : all));
        // The value of a -u or --user that ended the word before, when it holds a colon, is this whole word, spaces
        // and all: everything after its first colon is the password, so redacting the result again changes nothing. A
        // word without a colon is looked at piece by piece, as any other, so `-u` then `"admin -p x"` hides x.
        if (hideNext === "user") {
            const lead = QUOTES.exec(headed)[0], tail = /['"]*$/.exec(headed.slice(lead.length))[0];
            const value = headed.slice(lead.length, headed.length - tail.length);
            if (value.includes(":")) {
                out.push(`${lead}${hideAfterColon(value)}${tail}`);
                hideNext = headerLast ? "word" : false;
                continue;
            }
        }
        const pieces = headed.split(/(\s+)/);
        for (let i = 0; i < pieces.length; i += 2) {
            if (pieces[i] === "") continue;
            if (hideNext) {
                const lead = QUOTES.exec(pieces[i])[0], tail = /['"]*$/.exec(pieces[i].slice(lead.length))[0];
                const value = pieces[i].slice(lead.length, pieces[i].length - tail.length);
                pieces[i] = `${lead}${hideNext === "user" ? hideAfterColon(value) : REDACTED}${tail}`;
                hideNext = false;
                continue;
            }
            const done = redactPart(pieces[i]);
            pieces[i] = done.text;
            hideNext = done.hideNext;
        }
        // A header name that ends its word: the value is the whole next word, such as `-H "Authorization:" "Basic x"`.
        if (headerLast) hideNext = "word";
        out.push(pieces.join(""));
    }
    return out;
}

/** The command line of the words as cmdString() writes it, with the secret values hidden. */
export const redactedCommand = (args) => cmdString(redactArgs(args));

/** Whether redaction hides anything in these words. */
export const hasSecret = (args) => redactedCommand(args) !== cmdString(args);

// The C0 and C1 control characters but tab and line feed, DEL, and the marks that turn text direction around.
const UNPRINTABLE_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Text as it may be shown to a person or an agent: the control characters that move the cursor, change colours,
 *  set a window title, ring a bell or turn the text direction around are removed; tabs and line feeds stay. Used for
 *  everything the queue prints that may hold another program's words, such as a label or a job's output. */
export const printable = (text) => String(text).replace(UNPRINTABLE_RE, "");

/** A JSON text with each character printable() would remove written as its \u escape instead: the line stays safe to
 *  show, printable() leaves it as it is, and JSON.parse gives back the exact text. JSON.stringify escapes C0 but
 *  leaves DEL, C1 and the direction marks raw. */
export const jsonPrintable = (json) => String(json).replace(UNPRINTABLE_RE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

// The characters that start a new line or column on a screen: line feed, carriage return, tab and the Unicode line and
// paragraph separators.
const LINE_BREAK_RE = /[\n\r\t\u2028\u2029]/g;

/** Stored text, such as a label from the journal or schedule.json, as one printable line: line breaks and tabs become
 *  a space, so a label can never print a line of its own that looks like one of the queue's. */
export const oneLine = (text) => printable(String(text ?? "").replace(LINE_BREAK_RE, " "));

// One word of a line cmdString() wrote: a bare word, or a JSON string for a word with other characters.
const LINE_WORD = /\s*("(?:[^"\\]|\\.)*"|[^\s"]+)/y;

/** The words of a line cmdString() wrote, or null when the line is not in that form. */
export function cmdWords(line) {
    const words = [];
    LINE_WORD.lastIndex = 0;
    let at = 0;
    while (at < line.length) {
        LINE_WORD.lastIndex = at;
        const m = LINE_WORD.exec(line);
        if (!m) return /^\s*$/.test(line.slice(at)) ? words : null;
        try { words.push(m[1].startsWith('"') ? JSON.parse(m[1]) : m[1]); } catch { return null; }
        at = LINE_WORD.lastIndex;
    }
    return words;
}

const keyCache = new Map();
const KEY_CACHE_MAX = 5000;

/** The form a command line is journalled and compared in: the line with its secret values hidden, word by word when
 *  it is in the form cmdString() writes, else as one piece of text. It gives the same text for a line and for its
 *  own result, so a journal line written before commands were redacted matches a new one of the same command, as
 *  long as both sides are put through it. null stays null. */
export function commandKey(line) {
    if (line == null) return line;
    const text = String(line);
    let key = keyCache.get(text);
    if (key === undefined) {
        const words = cmdWords(text);
        key = words ? redactedCommand(words) : redactArgs([text])[0];
        if (keyCache.size >= KEY_CACHE_MAX) keyCache.clear();
        keyCache.set(text, key);
    }
    return key;
}

/** Whether two command lines are the same command once their secret values are hidden. */
export const sameCommand = (a, b) => commandKey(a) === commandKey(b);

/** Whether a command line, once redacted, has a hidden part. */
export const hidesPart = (line) => line != null && commandKey(line).includes(REDACTED);

// The keyed hash of a command. The journal keeps a command with its secret values hidden, so two commands that differ
// only in such a value have the same cmd there; the hash of the raw command, stored next to it as cmdKey, tells them
// apart without keeping the value. The key is 32 random bytes in <state>/command-key, made once (mode 0600) by the
// first process that needs it and read once per process; an empty or cut-off key file is replaced once.
export const COMMAND_KEY_FILE = "command-key";
const KEY_BYTES = 32;
const HASH_HEX = 32;
const hashKeys = new Map();

// A key file shorter or longer than KEY_BYTES is replaced, but only once it is older than this: a younger one may be
// still being written by an older version of the queue, which wrote it in place.
const SHORT_KEY_GRACE_MS = 1000;
// Enough tries of about 10 ms to wait out the grace time of a young key file, and a little more.
const KEY_TRIES = 300;
const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);

const KEY_READ_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;

/** The bytes of the key file, opened so that a FIFO never blocks and a link is not followed; throws when it cannot be
 *  read, and with code "ENOTREG" when it is not a regular file, which counts as a key that cannot be read. */
function readKeyFile(file) {
    const fd = openSync(file, KEY_READ_FLAGS);
    try {
        if (!fstatSync(fd).isFile()) throw Object.assign(new Error(`${file} is not a regular file`), { code: "ENOTREG" });
        return readFileSync(fd);
    } finally {
        closeSync(fd);
    }
}

/** The key in file when it has the right length, else null; throws when the file cannot be read. */
function readGoodKey(file) {
    const key = readKeyFile(file);
    return key.length === KEY_BYTES ? key : null;
}

// The key is written in full to a temporary file first and then put in place, so no process ever sees part of one.
// A missing key file is made with a hard link, which only one process can win. A wrong one is replaced through
// <file>.new: the one process whose link to that name succeeds looks at the key file again and, when it is still
// wrong, renames <file>.new over it; every other process reads the key that came out. The key file so changes once,
// from wrong to right, and never from one key to another.
function loadKey(home) {
    const file = join(home, COMMAND_KEY_FILE), next = `${file}.new`, temp = tempName(file);
    try {
        for (let tries = 0; tries < KEY_TRIES; tries++) {
            let found;
            try {
                found = readKeyFile(file);
            } catch (e) {
                if (e.code !== "ENOENT") return null;
            }
            if (found?.length === KEY_BYTES) return found;
            if (found && Date.now() - statSync(file).mtimeMs < SHORT_KEY_GRACE_MS) {
                pause();
                continue;
            }
            writeFileSync(temp, randomBytes(KEY_BYTES), { mode: PRIVATE_FILE });
            try {
                linkSync(temp, found ? next : file);
            } catch (e) {
                if (e.code !== "EEXIST") return null;
                // Another process is putting its key in place; one that died doing so left a stale <file>.new.
                if (found) {
                    dropOldTemp(next);
                    pause();
                }
                continue;
            }
            if (!found) continue;
            try {
                const now = readGoodKey(file);
                if (now) {
                    rmSync(next, { force: true });
                    return now;
                }
            } catch (e) {
                if (e.code !== "ENOENT") throw e;
            }
            try { renameSync(next, file); } catch (e) { if (e.code !== "ENOENT") throw e; }
        }
        return null;
    } catch {
        return null;
    } finally {
        rmSync(temp, { force: true });
    }
}

/** The keyed hash (HMAC-SHA256, hex, cut to 32 digits) of a raw command line, with the key of the state folder home,
 *  or null when the key can be neither read nor made. */
export function commandHash(home, line) {
    if (!hashKeys.has(home)) hashKeys.set(home, loadKey(home));
    const key = hashKeys.get(home);
    return key ? createHmac("sha256", key).update(String(line)).digest("hex").slice(0, HASH_HEX) : null;
}

/** Whether a journal row ran the same command as job, both { cmd, cmdKey }, for a pass stamp. With a hash on both
 *  sides the hashes decide. A row without one, written before the hash was kept, matches only a command that has no
 *  hidden part and the same redacted form; a row with a hash never matches a job without one. */
export function sameRunCommand(row, job) {
    if (row.cmdKey != null) return job.cmdKey != null && row.cmdKey === job.cmdKey;
    return !hidesPart(job.cmd) && !hidesPart(row.cmd) && sameCommand(row.cmd, job.cmd);
}

/** Whether two runs, both { cmd, cmdKey }, ran different commands, for the repeated-failure stop: by the hashes when
 *  both have one, else by the redacted forms, where a command missing on either side differs from nothing. b may
 *  also hold raw, the command line of a new run as it was typed: when the redacted forms match but have a hidden
 *  part, raw is compared with a.cmd, which a line written before commands were redacted holds as it ran, and any
 *  difference counts as a changed command. That errs toward letting a run through, never toward a skip. */
export function commandsDiffer(a, b) {
    if (a.cmdKey != null && b.cmdKey != null) return a.cmdKey !== b.cmdKey;
    const x = commandKey(a.cmd), y = commandKey(b.cmd);
    if (x == null || y == null) return false;
    if (x !== y) return true;
    return b.raw != null && x.includes(REDACTED) && String(a.cmd) !== String(b.raw);
}
