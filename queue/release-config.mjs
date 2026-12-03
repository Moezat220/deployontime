// dotime.release.json: its fields, their checks and defaults, and the file as the working tree and as a commit hold
// it. Its own module because `review` reads the same file, and a release runs only what the commit holds.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "./git.mjs";
import { DEFAULT_FAIL_ON as REVIEW_DEFAULT_FAIL_ON, LEVELS as REVIEW_LEVELS } from "./review-run.mjs";
import { DEFAULT_FAIL_ON, LEVELS } from "./security-scan.mjs";

/** The config file at the git top folder. It is tracked, so a change to it shows in review. */
export const CONFIG_FILE = "dotime.release.json";

/** How long one try of the verify command may run before it is stopped and counts as failed, unless
 *  verify.timeoutSec says otherwise (1 to 600). */
export const VERIFY_TRY_SEC = 60;

const TOP_KEYS = ["checks", "build", "deploy", "verify", "rollback", "security", "review"];
const LABEL_MAX = 100;

const isPlain = (x) => !!x && typeof x === "object" && !Array.isArray(x);
const badWord = (w) => typeof w !== "string" || w === "" || w.includes("\0");
export const short = (commit) => (commit ? String(commit).slice(0, 8) : "none");

/** The words of a command field, or the message naming the field. */
function argvError(value, field) {
    if (!Array.isArray(value) || !value.length || value.some(badWord)) {
        return `${field} needs a command as a list of words, such as ["npm", "test"], each a text that is not empty`;
    }
    return null;
}

/** dotime.release.json as text read into { config } with every default filled in, or { error } naming the field.
 *  config: { checks: [{ label, command }], build, deploy, verify: { command, tries, everySec, timeoutSec } | null, rollback,
 *  security: { failOn }, review?: { command, failOn } }; build and rollback are null when not set, and review is left
 *  out. */
export function parseReleaseConfig(text) {
    const fail = (why) => ({ error: `${CONFIG_FILE}: ${why}` });
    let raw;
    try { raw = JSON.parse(text); } catch { return fail("is not valid JSON"); }
    if (!isPlain(raw)) return fail("needs one JSON object");
    const unknown = Object.keys(raw).find((key) => !TOP_KEYS.includes(key));
    if (unknown) return fail(`${unknown} is not a known field; the fields are ${TOP_KEYS.join(", ")}`);
    if (raw.deploy === undefined) return fail("deploy is missing; it is the one field that is required");
    for (const field of ["deploy", "build", "rollback"]) {
        const why = raw[field] === undefined ? null : argvError(raw[field], field);
        if (why) return fail(why);
    }
    const checks = [];
    if (raw.checks !== undefined && !Array.isArray(raw.checks)) return fail("checks needs a list of { label, command }");
    for (const [i, check] of (raw.checks ?? []).entries()) {
        const field = `checks[${i}]`;
        if (!isPlain(check)) return fail(`${field} needs an object with label and command`);
        const extra = Object.keys(check).find((key) => !["label", "command"].includes(key));
        if (extra) return fail(`${field}.${extra} is not a known field; a check has label and command`);
        const label = typeof check.label === "string" ? check.label.trim() : "";
        if (!label || label.length > LABEL_MAX || /[\u0000-\u001f\u007f:]/.test(label)) {
            return fail(`${field}.label needs a short text with no colon, at most ${LABEL_MAX} characters`);
        }
        if (checks.some((c) => c.label === label)) return fail(`${field}.label "${label}" is given twice`);
        const why = argvError(check.command, `${field}.command`);
        if (why) return fail(why);
        checks.push({ label, command: check.command });
    }
    let verify = null;
    if (raw.verify !== undefined) {
        if (!isPlain(raw.verify)) return fail("verify needs an object with command, and tries, everySec and timeoutSec if wanted");
        const extra = Object.keys(raw.verify).find((key) => !["command", "tries", "everySec", "timeoutSec"].includes(key));
        if (extra) return fail(`verify.${extra} is not a known field; verify has command, tries, everySec and timeoutSec`);
        const why = argvError(raw.verify.command, "verify.command");
        if (why) return fail(why);
        const { tries = 3, everySec = 10, timeoutSec = VERIFY_TRY_SEC } = raw.verify;
        if (!Number.isInteger(tries) || tries < 1 || tries > 20) return fail("verify.tries needs a whole number from 1 to 20");
        if (!Number.isInteger(everySec) || everySec < 1 || everySec > 300) {
            return fail("verify.everySec needs a whole number of seconds from 1 to 300");
        }
        if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 600) {
            return fail("verify.timeoutSec needs a whole number of seconds from 1 to 600");
        }
        verify = { command: raw.verify.command, tries, everySec, timeoutSec };
    }
    let failOn = DEFAULT_FAIL_ON;
    if (raw.security !== undefined) {
        if (!isPlain(raw.security)) return fail("security needs an object, such as { \"failOn\": \"high\" }");
        const extra = Object.keys(raw.security).find((key) => key !== "failOn");
        if (extra) return fail(`security.${extra} is not a known field; security has failOn`);
        if (raw.security.failOn !== undefined && !LEVELS.includes(raw.security.failOn)) {
            return fail(`security.failOn needs one of ${LEVELS.join(", ")}`);
        }
        failOn = raw.security.failOn ?? DEFAULT_FAIL_ON;
    }
    let review = null;
    if (raw.review !== undefined) {
        if (!isPlain(raw.review)) return fail("review needs an object with command, and failOn if wanted");
        const extra = Object.keys(raw.review).find((key) => !["command", "failOn"].includes(key));
        if (extra) return fail(`review.${extra} is not a known field; review has command and failOn`);
        const why = argvError(raw.review.command, "review.command");
        if (why) return fail(why);
        if (raw.review.failOn !== undefined && !REVIEW_LEVELS.includes(raw.review.failOn)) {
            return fail(`review.failOn needs one of ${REVIEW_LEVELS.join(", ")}`);
        }
        review = { command: raw.review.command, failOn: raw.review.failOn ?? REVIEW_DEFAULT_FAIL_ON };
    }
    return {
        config: {
            checks, build: raw.build ?? null, deploy: raw.deploy, verify, rollback: raw.rollback ?? null, security: { failOn },
            ...(review ? { review } : {}),
        },
    };
}

/** Reads dotime.release.json at the top folder: { config } or { error }. */
export function readReleaseConfig(top) {
    let text;
    try { text = readFileSync(join(top, CONFIG_FILE), "utf8"); } catch (e) {
        return { error: e.code === "ENOENT" ? `${CONFIG_FILE}: not found at the git top folder ${top}` : `${CONFIG_FILE}: cannot be read (${e.code})` };
    }
    return parseReleaseConfig(text);
}

/** The release config as commit holds it: { config }, { error } for one that does not parse, or { refused } when the
 *  commit has no such file or the working file is not byte for byte the committed one. A release runs only what the
 *  commit holds, so an edit that a skip-worktree or assume-unchanged mark hides from git status is never run. */
export function committedReleaseConfig(top, commit) {
    const committed = git(top, ["cat-file", "blob", `${commit}:${CONFIG_FILE}`], { encoding: "buffer", maxBuffer: 4 * 1024 * 1024 });
    if (committed === null) return { refused: `${CONFIG_FILE} is not in commit ${short(commit)}; commit it first` };
    let working = null;
    try { working = readFileSync(join(top, CONFIG_FILE)); } catch { /* read as different */ }
    if (!working || !committed.equals(working)) {
        const why = `${CONFIG_FILE} differs from the one in commit ${short(commit)}; a release runs only the committed file`;
        return { refused: `${why}; commit or restore it first` };
    }
    return parseReleaseConfig(committed.toString("utf8"));
}
