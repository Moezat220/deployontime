// The `security` command: one queue job, kind security, that runs security-scan.mjs. It goes through runCommand like
// any `run`, so it takes a slot, passes the health gate, runs under a run limit and gets one journal line. Before it is
// queued, the words, the folder and --base are checked here, and a private folder is made for the scanner's reports
// and summary; once the job has ended, the summary's counts go into the journal line as `security`, with the reason
// class security for findings and not-checked for a check that could not run, and the folder is removed. An exit 1
// without the scanner's own summary saying 1 (a crash, a signal) is given as 4, not checked. The MCP tool
// queue_security builds its words with securityWords() and starts this same command.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { flagError, opt, parseMaxWait, USAGE_EXIT } from "./args.mjs";
import { git, repoTopOrWhy } from "./git.mjs";
import { folderProject } from "./project.mjs";
import { CHECKS, DEFAULT_FAIL_ON, LEVELS, OUT_ENV, SCAN_EXIT, SUMMARY_FILE, TOOLS } from "./security-scan.mjs";

export { LEVELS as FAIL_ON_LEVELS };
export const SECURITY_KIND = "security";
const SCANNER = fileURLToPath(new URL("./security-scan.mjs", import.meta.url));
const REF_MAX = 200;

/** The label of a security job that was given none: "<project>: security". */
export const securityLabel = (cwd) => `${folderProject(cwd)}: security`;

/** The commit a --base ref names in the repository of cwd, as a full hash, or { error }. A ref that starts with "-"
 *  or holds a control character or space is refused before git sees it. */
export function baseCommit(cwd, ref, gitRun = git) {
    const bad = { error: `--base: ${JSON.stringify(String(ref).slice(0, REF_MAX))} names no commit in this repository` };
    if (typeof ref !== "string" || !ref || ref.length > REF_MAX || ref.startsWith("-") || /[\s\u0000-\u001f\u007f]/.test(ref)) return bad;
    const sha = gitRun(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`])?.trim();
    return sha && /^[0-9a-f]{40,64}$/.test(sha) ? { sha } : bad;
}

/** Reads the words of `security`: { label, base, failOn, offline, full, maxWait }, or { error }. settings.maxWaitMin is
 *  the wait limit without --max-wait. */
export function parseSecurityArgs(args, settings) {
    const badFlag = flagError(args);
    if (badFlag) return { error: badFlag };
    const failOn = opt(args, "--fail-on") ?? DEFAULT_FAIL_ON;
    if (!LEVELS.includes(failOn)) return { error: `--fail-on wants one of ${LEVELS.join(", ")}` };
    const maxWait = parseMaxWait(args, settings.maxWaitMin);
    if (maxWait === null) return { error: "--max-wait wants a number of minutes, 0 or more; 0 means no limit" };
    const label = opt(args, "--label")?.trim();
    return {
        label: label || null, base: opt(args, "--base") ?? null, failOn, offline: args.includes("--offline"), full: args.includes("--full"), maxWait,
    };
}

/** The words of `dotime-queue security` for a request, each value joined to its flag with "=", as queue_security
 *  hands them on. request: { label, base, failOn, offline, full, maxWait }. */
export function securityWords({ label, base, failOn, offline, full, maxWait }) {
    return [
        "security",
        ...(label ? [`--label=${label}`] : []),
        ...(base ? [`--base=${base}`] : []),
        ...(failOn ? [`--fail-on=${failOn}`] : []),
        ...(offline ? ["--offline"] : []),
        ...(full ? ["--full"] : []),
        ...(maxWait !== undefined && maxWait !== null ? [`--max-wait=${maxWait}`] : []),
    ];
}

/** Checks a request against the folder: { top, base } with base the full hash or null, or { error }. */
export function checkFolder(cwd, base, { top = repoTopOrWhy, gitRun = git } = {}) {
    const where = top(cwd);
    if (where.slow) return { error: "security: not checked: git did not answer within 10 s; run it again when the computer is less busy", slow: true };
    const root = where.top;
    if (!root) return { error: "security: this folder is not in a git repository; run it in a checkout" };
    if (base === null || base === undefined) return { top: root, base: null };
    const found = baseCommit(cwd, base, gitRun);
    return found.error ? { error: found.error } : { top: root, base: found.sha };
}

const count = (n) => (Number.isInteger(n) && n >= 0 ? n : 0);
const version = (v) => (typeof v === "string" && /^[\w.+-]{1,40}$/.test(v) ? v : null);

/** The summary the scanner wrote, with only counts and known names let through, or null. */
export function readSummary(dir) {
    let raw;
    try { raw = JSON.parse(readFileSync(join(dir, SUMMARY_FILE), "utf8")); } catch { return null; }
    const s = raw?.security;
    if (!s || typeof s !== "object" || !Object.values(SCAN_EXIT).includes(raw.exit)) return null;
    const deps = s.dependencies ?? {};
    const dependencies = { critical: count(deps.critical), high: count(deps.high), moderate: count(deps.moderate), low: count(deps.low) };
    if (count(deps.unknown)) dependencies.unknown = count(deps.unknown);
    const tools = Object.fromEntries(TOOLS.filter((name) => version(s.tools?.[name])).map((name) => [name, s.tools[name]]));
    return {
        exit: raw.exit,
        security: {
            secrets: count(s.secrets), dependencies,
            notChecked: CHECKS.filter((name) => Array.isArray(s.notChecked) && s.notChecked.includes(name)),
            tools, repoRules: s.repoRules === true, ...(LEVELS.includes(s.failOn) ? { failOn: s.failOn } : {}),
            ...(Array.isArray(s.skipped) && s.skipped.includes("dependencies") ? { skipped: ["dependencies"] } : {}),
            ...(count(s.review) ? { review: count(s.review) } : {}),
            ...(count(s.nestedRepos) ? { nestedRepos: count(s.nestedRepos) } : {}),
        },
    };
}

/** The fields a security job adds to its journal line: security from the summary and, for a run that ended by itself
 *  with the scanner's own code, the reason: security for findings, not-checked for a check that could not run. */
export function journalFields(summary, { exit, outcome }) {
    if (!summary) return {};
    const own = outcome === "ran" && exit === summary.exit;
    const reason = own && exit === SCAN_EXIT.findings ? { class: "security" }
        : own && exit === SCAN_EXIT.notChecked ? { class: "not-checked" } : null;
    return { security: summary.security, ...(reason ? { reason } : {}) };
}

/** The exit code of `security` for the code the job ended with. A 1 that is not the scanner's own, because it wrote no
 *  summary or a summary with another code (a scanner that crashed or was killed by a signal), is 4: nothing was
 *  checked, which must never read as findings. say tells why. */
export function scanExit(exit, summary, say = () => {}) {
    if (exit !== SCAN_EXIT.findings || summary?.exit === exit) return exit;
    say(`security: result: exit ${SCAN_EXIT.notChecked}; not checked: the scan did not finish`);
    return SCAN_EXIT.notChecked;
}

/** Runs `dotime-queue security <args>` and resolves with its exit code. ctx: as for runCommand, with cwd. deps: {
 *  say, cwd, run(args, ctx) } where run is runCommand with its deps. A usage error, a folder outside git and a bad
 *  --base exit 2 before anything is queued or journalled. */
export async function cmdSecurity(args, ctx, deps) {
    const parsed = parseSecurityArgs(args, ctx.settings);
    if (parsed.error) {
        deps.say(parsed.error);
        return USAGE_EXIT;
    }
    let cwd = ctx.cwd;
    if (cwd === undefined) {
        try { cwd = deps.cwd(); } catch {
            deps.say("the current folder was removed; run security from a folder of the repository");
            return USAGE_EXIT;
        }
    }
    const folder = checkFolder(cwd, parsed.base);
    if (folder.error) {
        deps.say(folder.error);
        return folder.slow ? SCAN_EXIT.notChecked : USAGE_EXIT; // a slow git is not bad input, and never a pass
    }
    const label = parsed.label ?? securityLabel(cwd);
    const scan = [
        process.execPath, SCANNER, `--fail-on=${parsed.failOn}`,
        ...(folder.base ? [`--base=${folder.base}`] : []), ...(parsed.full ? ["--full"] : []), ...(parsed.offline ? ["--offline"] : []),
    ];
    const runArgs = ["run", `--label=${label}`, `--kind=${SECURITY_KIND}`, `--max-wait=${parsed.maxWait}`, "--", ...scan];
    // mkdtemp makes the folder readable by this user only.
    const out = mkdtempSync(join(tmpdir(), "dotime-security-"));
    try {
        const endFields = (end) => journalFields(readSummary(out), end);
        const exit = await deps.run(runArgs, { ...ctx, cwd, jobEnv: { [OUT_ENV]: out }, endFields });
        return scanExit(exit, readSummary(out), deps.say);
    } finally {
        rmSync(out, { recursive: true, force: true });
    }
}
