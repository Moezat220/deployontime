// Redaction of command words before they are printed or stored. Each word is looked at part by part, split at spaces,
// so a shell string such as `sh -c "deploy --token X"` is redacted as well as a list of words. A value is hidden when
// it follows a flag whose name holds token, key, secret, pass, auth, bearer, credential, cookie or session, in both
// spellings (`--token x` and `--token=x`); when it follows `-t` or `-p`; when it is the password in the value of `-u`
// or `--user` (`<user>:<password>`); when it is the value of a NAME=value part with such a name; when it follows `Bearer`;
// when it is the value of an `Authorization:` or `Cookie:` header, or of a header whose name ends in key, token,
// secret or auth (`X-Api-Key:`); and when it is the user and password in a URL (the part between `://` and `@`). Only the
// words are looked at: the environment is never printed or stored, and the output of the commands is shown as it is.
import { cmdString } from "./journal.mjs";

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
        const headed = word.replace(HEADER, (all, name, colon, gap, value) => (value ? `${name}${colon}${gap || " "}${REDACTED}` : all));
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
