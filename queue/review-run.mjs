// The job of `review`: it runs inside the queue job that review.mjs queues, starts the project's own review command,
// and once that has ended reads the verdict file the command wrote and decides the result. The queue brings no
// reviewer, prompt or rule: the verdict is the command's word. The command runs in the current folder (the git top
// folder, where review.mjs starts this job), without a shell and with stdin closed, and gets DOTIME_REVIEW_COMMIT,
// DOTIME_REVIEW_BASE and DOTIME_REVIEW_VERDICT, always set here whatever the environment held. The commit is the one
// review.mjs read when the review was asked for, handed over in the environment: HEAD of the current folder must be
// that commit before the command starts and still when it has ended, else the review is not checked, so a review never
// counts for a commit it did not see. The verdict file is read only when it is a regular file of this user and at most
// 256 KB; anything else about it is not checked, exit 4, never a pass, and so is a verdict that names a field twice.
// The job writes the counts to the summary file review.mjs reads for the journal line, prints up to 20 findings and one
// result line, and exits 0 for a pass, 1 for a failing review and 4 for not checked. The summary's folder is made here,
// and only once the command has ended, under a name the command was never given, so the command cannot leave a summary
// of its own there; a summary that cannot be written that way is not checked. It is started with `--fail-on=<level>
// [--base=<sha>] -- <command>`, so the words, which a pass stamp is compared on, hold the base and the fail-on level;
// the two folders, the commit and the switch of `review --json` come in the environment, so neither a fresh folder per
// run nor the switch changes the words. With the switch, the job's lines and the command's stdout go to stderr.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readOwnFile } from "./files.mjs";
import { git } from "./git.mjs";
import { oneLine } from "./redact.mjs";
import { isMainModule } from "./settings.mjs";
import { PRIVATE_DIR, PRIVATE_FILE } from "./statedir.mjs";

/** The severities of a finding, lowest first, and the default lowest one that fails a review. */
export const LEVELS = Object.freeze(["low", "medium", "high", "critical"]);
export const DEFAULT_FAIL_ON = "high";
/** The exit codes of a review, with the meanings `security` gives them. */
export const REVIEW_EXIT = Object.freeze({ pass: 0, fail: 1, notChecked: 4 });
/** The folder the verdict file goes in, and the folder of the summary, as review.mjs hands them to this job. */
export const OUT_ENV = "DOTIME_REVIEW_OUT";
export const SUMMARY_ENV = "DOTIME_REVIEW_SUMMARY";
/** The full commit the review was started for, as review.mjs hands it to this job. */
export const HEAD_ENV = "DOTIME_REVIEW_HEAD";
export const JSON_ENV = "DOTIME_REVIEW_JSON"; // "1" when `review --json` started the job, else "0"
export const VERDICT_FILE = "verdict.json";
export const SUMMARY_FILE = "summary.json";
/** The three variables the review command gets. */
export const COMMAND_VARS = Object.freeze({
    commit: "DOTIME_REVIEW_COMMIT", base: "DOTIME_REVIEW_BASE", verdict: "DOTIME_REVIEW_VERDICT",
});
export const VERDICT_MAX_BYTES = 256 * 1024;
export const FINDINGS_MAX = 200;
export const SHOWN_MAX = 20;
/** The longest text kept of each field, in characters; longer text is cut. */
export const TEXT_MAX = Object.freeze({ reviewer: 100, title: 200, file: 300 });
const RUNNER = fileURLToPath(import.meta.url);
const TOP_FIELDS = ["commit", "verdict", "reviewer", "findings"];
const FINDING_FIELDS = ["severity", "title", "file", "line"];
const SHA_RE = /^[0-9a-f]{40,64}$/;
// Characters that take no room on a screen and can hide or reorder what is read, beyond the ones oneLine() takes
// out: the soft hyphen, the Arabic letter mark, the Mongolian vowel separator, the zero-width characters and marks,
// the word joiner, the invisible operators and the format characters after them up to U+206F, the variation
// selectors of both blocks, the byte order mark, the interlinear annotation marks, and the tag block, which can
// carry text no reader sees.
const HIDDEN_RE = new RegExp("[\\u00ad\\u061c\\u180e\\u200b-\\u200f\\u2060-\\u2065\\u206a-\\u206f\\ufe00-\\ufe0f\\ufeff\\ufff9-\\ufffb"
    + "\\u{e0000}-\\u{e007f}\\u{e0100}-\\u{e01ef}]", "gu");

const isPlain = (x) => !!x && typeof x === "object" && !Array.isArray(x);
export const short = (sha) => (sha ? String(sha).slice(0, 8) : "none");
/** Is this a full commit hash, as git prints one? */
export const isCommit = (text) => typeof text === "string" && SHA_RE.test(text);
/** Another program's text as one printable line without hidden characters, cut to max characters. */
export const cleanText = (text, max) => [...oneLine(text).replace(HIDDEN_RE, "")].slice(0, max).join("");

/** The first key that an object anywhere in a JSON text names twice, or null. JSON.parse keeps the last value of
 *  such a key without a word, so a file could show one verdict to a reader and give another. text must be valid
 *  JSON; keys are compared as they are read, so "a" and "\u0061" are one key. */
export function duplicateKey(text) {
    // One entry per open object or list: the keys seen so far, or null for a list.
    const open = [];
    let keyNext = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '"') {
            let end = i + 1;
            while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
            if (keyNext) {
                const key = JSON.parse(text.slice(i, end + 1));
                if (open.at(-1).has(key)) return key;
                open.at(-1).add(key);
                keyNext = false;
            }
            i = end;
        } else if (ch === "{") {
            open.push(new Set());
            keyNext = true;
        } else if (ch === "[") {
            open.push(null);
            keyNext = false;
        } else if (ch === "}" || ch === "]") {
            open.pop();
            keyNext = false;
        } else if (ch === ",") keyNext = !!open.at(-1);
    }
    return null;
}

/** The words of the review job for a request: node, this file, the fail-on level, the base when there is one, and the
 *  command. review.mjs queues them and `release --dry-run` asks whether a stamp would skip them. */
export const reviewJobWords = ({ failOn, base, command }) =>
    [process.execPath, RUNNER, `--fail-on=${failOn}`, ...(base ? [`--base=${base}`] : []), "--", ...command];

/** The verdict text read into { verdict } or { problem }. commit: the full commit the command was given. verdict: {
 *  verdict, reviewer, findings, counts }, with every text cleaned and cut, and counts per severity. */
export function parseVerdict(text, commit) {
    let raw;
    try { raw = JSON.parse(text); } catch { return { problem: "the verdict file is not JSON" }; }
    if (!isPlain(raw)) return { problem: "the verdict file is not one JSON object" };
    const twice = duplicateKey(text);
    if (twice !== null) return { problem: `${cleanText(twice, 40)} is given twice in the verdict` };
    const extra = Object.keys(raw).find((key) => !TOP_FIELDS.includes(key));
    if (extra !== undefined) return { problem: `${cleanText(extra, 40)} is not a known field of the verdict` };
    if (typeof raw.commit !== "string" || !SHA_RE.test(raw.commit)) return { problem: "the verdict has no full commit" };
    if (raw.commit !== commit) return { problem: `the verdict is for commit ${short(raw.commit)}, not ${short(commit)}` };
    if (raw.verdict !== "pass" && raw.verdict !== "fail") return { problem: 'the verdict is neither "pass" nor "fail"' };
    if (raw.reviewer !== undefined && typeof raw.reviewer !== "string") return { problem: "the verdict's reviewer is not a text" };
    // Left out, findings is an empty list; null or anything else that is no list is not.
    const list = raw.findings === undefined ? [] : raw.findings;
    if (!Array.isArray(list)) return { problem: "the verdict's findings are not a list" };
    if (list.length > FINDINGS_MAX) return { problem: `the verdict has more than ${FINDINGS_MAX} findings` };
    const findings = [];
    for (const [i, item] of list.entries()) {
        const at = `findings[${i}]`;
        if (!isPlain(item)) return { problem: `${at} is not an object` };
        const unknown = Object.keys(item).find((key) => !FINDING_FIELDS.includes(key));
        if (unknown !== undefined) return { problem: `${at}.${cleanText(unknown, 40)} is not a known field of a finding` };
        if (!LEVELS.includes(item.severity)) return { problem: `${at}.severity is not one of ${LEVELS.join(", ")}` };
        if (typeof item.title !== "string") return { problem: `${at}.title is not a text` };
        if (item.file !== undefined && typeof item.file !== "string") return { problem: `${at}.file is not a text` };
        if (item.line !== undefined && !(Number.isSafeInteger(item.line) && item.line > 0)) {
            return { problem: `${at}.line is not a whole number above 0` };
        }
        findings.push({
            severity: item.severity, title: cleanText(item.title, TEXT_MAX.title),
            ...(item.file !== undefined ? { file: cleanText(item.file, TEXT_MAX.file) } : {}),
            ...(item.line !== undefined ? { line: item.line } : {}),
        });
    }
    const counts = Object.fromEntries([...LEVELS].reverse().map((level) => [level, findings.filter((f) => f.severity === level).length]));
    const reviewer = raw.reviewer === undefined ? null : cleanText(raw.reviewer, TEXT_MAX.reviewer) || null;
    return { verdict: { verdict: raw.verdict, reviewer, findings, counts } };
}

/** How the command ended as words, or null for exit 0. ran: { code, signal, startFailed }. */
const endWords = (ran) => (ran.startFailed ? `the review command could not start: ${ran.startFailed}`
    : ran.signal ? `the review command ended by ${ran.signal}` : ran.code === 0 ? null : `the review command exited ${ran.code}`);

/** Reads the verdict file: { verdict } or { problem }. */
export function readVerdict(file, commit) {
    const read = readOwnFile(file, VERDICT_MAX_BYTES);
    if (read.problem === "missing") return { problem: "no verdict file was written" };
    if (read.problem === "too large") return { problem: `the verdict file is larger than ${VERDICT_MAX_BYTES / 1024} KB` };
    if (read.problem === "not a regular file") return { problem: "the verdict file is not a regular file" };
    if (read.problem) return { problem: `the verdict file is unreadable (${read.problem})` };
    return parseVerdict(read.text, commit);
}

/** The result of a review: { exit, verdict, reason }. ran: how the command ended; read: from readVerdict(); failOn:
 *  the lowest severity that fails. A verdict that cannot be trusted, or a command that did not exit 0 with verdict
 *  pass and nothing at or above failOn, is not checked; a trusted verdict "fail", or a finding at or above failOn,
 *  fails, however the command ended. */
export function judge(ran, read, failOn) {
    const how = endWords(ran);
    if (read.problem) return { exit: REVIEW_EXIT.notChecked, verdict: null, reason: how ? `${read.problem}; ${how}` : read.problem };
    const { verdict } = read;
    const atOrAbove = verdict.findings.filter((f) => LEVELS.indexOf(f.severity) >= LEVELS.indexOf(failOn)).length;
    if (verdict.verdict === "fail" || atOrAbove > 0) return { exit: REVIEW_EXIT.fail, verdict, reason: null };
    if (how) return { exit: REVIEW_EXIT.notChecked, verdict, reason: `${how} with verdict pass` };
    return { exit: REVIEW_EXIT.pass, verdict, reason: null };
}

/** The lines the job prints: up to SHOWN_MAX findings, most severe first, then one line for the rest, then the result
 *  line. Findings of a verdict that cannot be trusted are not shown. */
export function resultLines({ exit, verdict, reason }, { commit, base, failOn }) {
    const lines = [];
    const tail = `fail-on ${failOn}; commit ${short(commit)}; base ${short(base)}`;
    if (exit === REVIEW_EXIT.notChecked && !verdict) return [`review: not checked: ${reason}; ${tail}`];
    const sorted = [...verdict.findings].sort((a, b) => LEVELS.indexOf(b.severity) - LEVELS.indexOf(a.severity));
    for (const f of sorted.slice(0, SHOWN_MAX)) {
        const where = f.file !== undefined ? `, ${f.file}${f.line !== undefined ? `:${f.line}` : ""}` : "";
        lines.push(`finding: ${f.severity}, ${f.title}${where}`);
    }
    if (sorted.length > SHOWN_MAX) lines.push(`finding: … ${sorted.length - SHOWN_MAX} more`);
    const { critical, high, medium, low } = verdict.counts;
    const counts = `findings: critical ${critical}, high ${high}, medium ${medium}, low ${low}`;
    const who = verdict.reviewer ? `; reviewer ${verdict.reviewer}` : "";
    const word = exit === REVIEW_EXIT.pass ? "pass" : exit === REVIEW_EXIT.fail ? "fail" : `not checked: ${reason}`;
    lines.push(`review: ${word}; ${counts}; ${tail}${who}`);
    return lines;
}

/** The word of a review's exit code: pass for 0, fail for 1, not-checked for any other. */
export const exitVerdict = (exit) => (exit === REVIEW_EXIT.pass ? "pass" : exit === REVIEW_EXIT.fail ? "fail" : "not-checked");

/** The summary for the journal line: counts and names only, never the text of a finding. Its verdict is the word of
 *  the exit code, so a verdict pass with a finding at or above fail-on says fail; the command's own word is kept as
 *  commandVerdict where it differs. */
export function summaryOf({ exit, verdict, reason }, { commit, base, failOn }) {
    const counts = verdict?.counts ?? { critical: 0, high: 0, medium: 0, low: 0 };
    const word = exitVerdict(exit);
    return {
        exit,
        review: {
            verdict: word, ...(verdict && verdict.verdict !== word ? { commandVerdict: verdict.verdict } : {}),
            ...counts, commit, base: base ?? null, failOn,
            ...(verdict?.reviewer ? { reviewer: verdict.reviewer } : {}),
            ...(exit === REVIEW_EXIT.notChecked ? { reason } : {}),
        },
    };
}

/** Starts the command without a shell, stdin closed, stdout on stderr when toStderr: { code, signal, startFailed }. */
function runReview(command, env, toStderr) {
    return new Promise((resolve) => {
        let child;
        try { child = spawn(command[0], command.slice(1), { env, stdio: ["ignore", toStderr ? 2 : "inherit", "inherit"] }); } catch (e) {
            resolve({ startFailed: e.message });
            return;
        }
        child.on("error", (e) => resolve({ startFailed: e.code ?? e.message }));
        child.on("exit", (code, signal) => resolve({ code, signal }));
    });
}

/** The words of this job: { failOn, base, command } or null. */
export function parseJobWords(args) {
    const cut = args.indexOf("--");
    if (cut < 0 || cut === args.length - 1) return null;
    const flags = args.slice(0, cut);
    const failOn = flags.find((w) => w.startsWith("--fail-on="))?.slice(10);
    const base = flags.find((w) => w.startsWith("--base="))?.slice(7) ?? null;
    const known = flags.every((w) => w.startsWith("--fail-on=") || w.startsWith("--base="));
    if (!known || !LEVELS.includes(failOn) || (base !== null && !SHA_RE.test(base))) return null;
    return { failOn, base, command: args.slice(cut + 1) };
}

/** The full commit on HEAD of a folder, or null when there is none or git did not answer. */
function headOf(cwd) {
    const sha = git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])?.trim() ?? "";
    return SHA_RE.test(sha) ? sha : null;
}

/** Why a review of `commit` cannot count when HEAD is at `now` before the command starts, or null when it is there. */
export function headProblem(commit, now) {
    if (now === commit) return null;
    return now ? `HEAD is at ${short(now)}, not at ${short(commit)}, the commit the review was started for` : "the commit on HEAD could not be read";
}

/** Why a review of `commit` cannot count when HEAD is at `now` once the command has ended, or null when it stayed. */
export function movedProblem(commit, now) {
    if (now === commit) return null;
    return now ? `HEAD moved from ${short(commit)} to ${short(now)} while the review ran` : "the commit on HEAD could not be read once the review had ended";
}

async function main(args = process.argv.slice(2)) {
    const say = (text) => process.stderr.write(`dotime-queue: ${oneLine(text)}\n`);
    const words = parseJobWords(args);
    const out = process.env[OUT_ENV], summaryDir = process.env[SUMMARY_ENV], commit = process.env[HEAD_ENV] ?? "";
    if (!words || !out || !summaryDir || !SHA_RE.test(commit)) {
        say("review job: started with words it does not understand; start a review with dotime-queue review");
        return 2;
    }
    const toStderr = process.env[JSON_ENV] === "1";
    const print = (line) => (toStderr ? process.stderr : process.stdout).write(`${oneLine(line)}\n`);
    const facts = { commit, base: words.base, failOn: words.failOn };
    const notChecked = (reason) => ({ exit: REVIEW_EXIT.notChecked, verdict: null, reason });
    const elsewhere = headProblem(commit, headOf(process.cwd()));
    let result;
    if (elsewhere) result = notChecked(elsewhere);
    else {
        const file = join(out, VERDICT_FILE);
        const env = { ...process.env };
        for (const name of [OUT_ENV, SUMMARY_ENV, HEAD_ENV, JSON_ENV]) delete env[name];
        Object.assign(env, { [COMMAND_VARS.commit]: commit, [COMMAND_VARS.base]: words.base ?? "", [COMMAND_VARS.verdict]: file });
        const ran = await runReview(words.command, env, toStderr);
        // A verdict written for a commit that HEAD has left is no result for the code that is there now.
        const moved = movedProblem(commit, headOf(process.cwd()));
        result = moved ? notChecked(moved) : judge(ran, readVerdict(file, commit), words.failOn);
    }
    const unsaved = saveSummary(summaryDir, summaryOf(result, facts));
    // Without its summary the result is not the queue's to record: it is not checked, whatever the verdict said.
    if (unsaved) result = notChecked(`the result could not be handed to the queue (${unsaved})`);
    for (const line of resultLines(result, facts)) print(line);
    return result.exit;
}

/** Writes the summary into a folder made here and now: null, or why it could not be written. The folder must not be
 *  there yet and neither may the file, so nothing that ran before this moment can have put a summary in place. */
export function saveSummary(dir, summary) {
    try {
        mkdirSync(dir, { mode: PRIVATE_DIR });
        writeFileSync(join(dir, SUMMARY_FILE), JSON.stringify(summary), { mode: PRIVATE_FILE, flag: "wx" });
        return null;
    } catch (e) { return e.code ?? "error"; }
}

if (isMainModule(import.meta.url)) process.exitCode = await main();
