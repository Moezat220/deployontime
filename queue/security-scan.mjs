#!/usr/bin/env node
// The job of `dotime-queue security`: runs the scanners the user already has and reports what they found. It writes
// no detection rules of its own. Secrets: gitleaks on the commits (the whole history, or <base>..HEAD), on the staged
// and the unstaged changes, and on the new files (not tracked by git and not ignored), which are marked as about to be
// added in a private copy of the git index so the scan of the unstaged changes covers them too; the real index never
// changes. Merge commits are read against their first parent, so a key added in a merge is seen; a key a merge brings
// in from a branch is counted once. The repository's attributes are kept out of every scan and of git add (see
// attributeGuard), so no -diff, binary, textconv, filter or NUL byte hides a file's lines, and no setting inherited
// through git -c or GIT_CONFIG_* reaches git or gitleaks (scanEnv); the git settings that change what gitleaks reads,
// such as colour or log.showRoot, are pinned over every config file (PINNED_GIT_CONFIG). A nested repository git does not track is named on
// a line of its own, not scanned. Dependencies: npm audit on
// package-lock.json or npm-shrinkwrap.json, osv-scanner on the other lockfiles, all at the top folder of the
// repository. With --base and without --full, the dependencies are checked only when a lockfile or a manifest changed
// since the base, and a skip is always printed. A review line names the changed files whose path has a sign-in,
// payment, upload or secrets word; it never changes the exit code. Of each finding only the check, the tool, the rule or
// advisory id, the file, the line, the short commit, the package and the severity are kept; the secret, the match and
// the line text are dropped as the report is read, before anything is printed or saved. Every printed value has its
// control characters taken out. The summary goes to summary.json in the private folder named by OUT_ENV, where the
// queue process reads it for the journal; the gitleaks reports are written there too, each as a 0600 file, and
// removed once read. Exit 0: every check that applies ran and found nothing at or above the limit; 1: findings; 4:
// no findings, but a check that applies could not run.
//
// The checks and their parts live in topic modules: security-scan-secrets.mjs, -attributes, -deps, -files, -findings,
// -env and -report; this module keeps the words of the scan, the order of its steps, main() and the summary file.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isMainModule } from "./settings.mjs";
import { attributeGuard, removeGuardFiles } from "./security-scan-attributes.mjs";
import { scanDependencies, untrackedLockfiles } from "./security-scan-deps.mjs";
import { gitOutput, scanEnv, topOf } from "./security-scan-env.mjs";
import { changedFiles, dependencyFileChanged, hiddenFilesOf, newFilesOf, readText } from "./security-scan-files.mjs";
import { cleanText, LEVELS } from "./security-scan-findings.mjs";
import { report, SCAN_EXIT } from "./security-scan-report.mjs";
import { scanSecrets } from "./security-scan-secrets.mjs";

export {
    ATTR_SOURCE_GIT, attributeGuard, gitVersionOf, hidesContent, readsAttrSource, removeGuardFiles, SCAN_ATTRIBUTES,
} from "./security-scan-attributes.mjs";
export { dependencyRulesOf, NPM_AUDIT_ARGS, osvLockfile, scanDependencies, untrackedLockfiles } from "./security-scan-deps.mjs";
export { configEnv, PINNED_GIT_CONFIG, scanConfigEnv, scanEnv, topOf } from "./security-scan-env.mjs";
export {
    changedFiles, dependencyFileChanged, hiddenFilesOf, lockfilesAt, newFilesOf, repoRulesOf, REVIEW_CAP, REVIEW_WORDS, reviewPath,
} from "./security-scan-files.mjs";
export {
    atOrAbove, cleanText, cvssSeverity, LEVELS, NPM_ERROR_CODES, parseGitleaks, parseNpmAudit, parseOsv, severityOf,
} from "./security-scan-findings.mjs";
export { findingLine, NESTED_CAP, PRINT_CAP, report, reviewLine, SCAN_EXIT } from "./security-scan-report.mjs";
export {
    chunkPaths, CLEAR_MARKS, clearHiddenArgs, gitleaksArgs, historyLogOpts, intentToAddArgs, NEW_FILES_CHUNK, scanSecrets,
} from "./security-scan-secrets.mjs";

/** The environment variable that names the private folder for the reports and the summary. */
export const OUT_ENV = "DOTIME_SECURITY_OUT";
export const SUMMARY_FILE = "summary.json";
export const DEFAULT_FAIL_ON = "high";
export const CHECKS = Object.freeze(["secrets", "dependencies"]);
export const TOOLS = Object.freeze(["gitleaks", "npm", "osv-scanner"]);
/** The line printed when the scanner itself stopped on an error; the error's own text is never printed. */
export const CRASH_LINE = "security: result: exit 4; not checked: secrets, dependencies; the scanner stopped on an unexpected error";

/** Reads the words of the scan: { failOn, base, offline, full }, or { error }. */
export function parseScanArgs(args) {
    const options = { failOn: DEFAULT_FAIL_ON, base: null, offline: false, full: false };
    for (const word of args) {
        if (word === "--offline") options.offline = true;
        else if (word === "--full") options.full = true;
        else if (word.startsWith("--fail-on=") && LEVELS.includes(word.slice(10))) options.failOn = word.slice(10);
        else if (/^--base=[0-9a-f]{40,64}$/.test(word)) options.base = word.slice(7);
        else return { error: `security scan: unexpected word ${JSON.stringify(cleanText(word))}` };
    }
    return options;
}

/** Runs the scan and returns its exit code. deps: { run (spawnSync), git(top, args, env) (its output, or null when it
 *  failed), list(dir) (the names in a folder), env, out, print, cwd, topOf(cwd) }. Without --base, or with --full, it
 *  is the full check: the whole history and every lockfile. With --base alone, the commits <base>..HEAD, and the
 *  lockfiles only when one of them or a manifest changed. */
export function runScan(args, deps) {
    const options = parseScanArgs(args);
    if (options.error) {
        deps.print(options.error);
        return 2;
    }
    const top = deps.topOf(deps.cwd);
    if (!top) {
        deps.print("security: result: exit 4; not checked: secrets, dependencies; this folder is not in a git repository");
        return SCAN_EXIT.notChecked;
    }
    // Without the queue's folder, the reports go to a private folder of the scan's own.
    const own = deps.out ? null : mkdtempSync(join(tmpdir(), "dotime-security-scan-"));
    // git and every tool get the environment without the variables that could change what git shows (scanEnv).
    const env = scanEnv(deps.env ?? process.env);
    try {
        return scanIn(top, options, { ...deps, env, git: deps.git ?? ((where, args, more = null) => gitOutput(where, args, { ...env, ...more })) },
            deps.out ?? own);
    } finally {
        if (own) rmSync(own, { recursive: true, force: true });
    }
}

/** The scan in the git top folder, with its reports in out; returns the exit code. */
function scanIn(top, options, given, out) {
    // Every later git call reads no attribute of the repository, so no filter or textconv driver of it runs.
    const guard = attributeGuard(top, given, out);
    try {
        return scanGuarded(top, options, guard, given, out);
    } finally {
        removeGuardFiles(out);
    }
}

/** The scan in the git top folder once attributeGuard has run; returns the exit code. */
function scanGuarded(top, options, guard, given, out) {
    const deps = guard.env ? { ...given, git: (where, args, env = null) => given.git(where, args, { ...guard.env, ...env }) } : given;
    const listed = newFilesOf(top, deps);
    // git lists a nested repository it does not track as its folder, with a trailing /, and never looks inside it.
    const nested = (listed ?? []).filter((path) => path.endsWith("/")).map((path) => path.slice(0, -1));
    const newFiles = listed && listed.filter((path) => !path.endsWith("/"));
    const hidden = hiddenFilesOf(top, deps);
    const changed = changedFiles(top, options.base, deps, listed, hidden).files;
    const narrow = options.base && !options.full;
    const secrets = scanSecrets({ top, out, base: narrow ? options.base : null, newFiles, hidden, guard }, deps);
    // A change set git could not give runs the dependency check rather than skip it, and so does a lockfile git does
    // not track, whose changes no change list shows.
    const unchanged = Boolean(narrow && changed && !dependencyFileChanged(changed) && !untrackedLockfiles(top, deps).length);
    const dependencies = scanDependencies({ top, offline: options.offline, unchanged }, deps);
    const done = report({
        secrets, dependencies, failOn: options.failOn, base: narrow ? options.base : null, skipBase: options.base, changed, nested,
    });
    for (const line of done.lines) deps.print(line);
    if (deps.out) {
        try { writeFileSync(join(deps.out, SUMMARY_FILE), JSON.stringify({ exit: done.exit, security: done.security }), { mode: 0o600 }); } catch {
            /* the queue journals the run without the summary */
        }
    }
    return done.exit;
}

/** Runs the scan as runScan does, and turns any error it did not expect into exit 4 with CRASH_LINE: not checked,
 *  never findings or a pass. The error's text is never printed, since it can hold a path or a value of the scan. */
export function main(args, deps) {
    try {
        return runScan(args, deps);
    } catch {
        try { deps.print(CRASH_LINE); } catch { /* nothing more can be said */ }
        return SCAN_EXIT.notChecked;
    }
}

/** The names in a folder, or none when it cannot be read. */
const listNames = (dir) => { try { return readdirSync(dir); } catch { return []; } };

if (isMainModule(import.meta.url)) {
    const out = process.env[OUT_ENV];
    let cwd = null;
    try { cwd = process.cwd(); } catch { /* main reads the missing folder as an unexpected error */ }
    process.exitCode = main(process.argv.slice(2), {
        run: spawnSync, list: listNames, read: readText, env: process.env, out: out && existsSync(out) ? out : null,
        print: (line) => process.stdout.write(`${line}\n`), cwd, topOf,
    });
}
