// The state folder is kept private to the user who runs the queue: it holds command lines, job output and copies of
// source trees. Every process that writes state calls privateState() first. It creates the folder with mode 0700, and
// when the folder already exists with read or search bits for the group or for others, it takes them away and says so
// in one line on stderr. A folder that belongs to another user is left as it is and not used: privateState() says so
// in one line and reports it as foreign, and the entry point stops with exit 1 before it reads or writes anything
// there, so another account's folder cannot feed this user settings, schedules or job requests. The umask of the
// process is never changed, as the jobs inherit it; the files and folders inside get their own modes (PRIVATE_FILE,
// PRIVATE_DIR) where they are created.
import { chmodSync, mkdirSync, statSync } from "node:fs";

/** The mode of every folder the queue creates in the state folder. */
export const PRIVATE_DIR = 0o700;
/** The mode of every file the queue creates in the state folder. */
export const PRIVATE_FILE = 0o600;
/** The group and other bits: none of them is left on the state folder. */
const SHARED_BITS = 0o077;

const octal = (mode) => (mode & 0o777).toString(8).padStart(4, "0");
const told = new Set();

/** Makes the state folder home private, creating it when it is missing. Returns what it found and did:
 *  { created, tightened, from, foreign, error }. say: where the one line goes (stderr, once per folder and process);
 *  uid: this process's user, undefined where the system has none. Never throws: a folder that cannot be made or read
 *  is reported in error, and the command that called it fails later with its own message. */
export function privateState(home, { say = (text) => process.stderr.write(`${text}\n`), uid = process.getuid?.(),
    mkdir = mkdirSync, stat = statSync, chmod = chmodSync } = {}) {
    const tell = (text) => {
        if (told.has(`${home}\n${text}`)) return;
        told.add(`${home}\n${text}`);
        say(`dotime-queue: ${text}`);
    };
    let created = false;
    try {
        created = mkdir(home, { recursive: true, mode: PRIVATE_DIR }) !== undefined;
    } catch (e) {
        return { created, tightened: false, from: null, foreign: false, error: e.code ?? e.message };
    }
    let info;
    try { info = stat(home); } catch (e) { return { created, tightened: false, from: null, foreign: false, error: e.code ?? e.message }; }
    const from = info.mode & 0o777;
    if (uid !== undefined && info.uid !== uid) {
        tell(`the state folder ${home} belongs to another user (uid ${info.uid}); it was left as it is (mode ${octal(from)}) and is not used`);
        return { created, tightened: false, from, foreign: true, error: null };
    }
    if (!(from & SHARED_BITS)) return { created, tightened: false, from, foreign: false, error: null };
    try {
        chmod(home, PRIVATE_DIR);
    } catch (e) {
        tell(`the state folder ${home} is readable by other users (mode ${octal(from)}) and could not be made private (${e.code ?? e.message})`);
        return { created, tightened: false, from, foreign: false, error: e.code ?? e.message };
    }
    tell(`made the state folder ${home} private: mode ${octal(from)} -> 0700`);
    return { created, tightened: true, from, foreign: false, error: null };
}
