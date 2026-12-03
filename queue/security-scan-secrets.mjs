// The secrets check of the security scan: gitleaks on the history, the staged and the unstaged changes and the new
// files, through a private copy of the index that the real index never sees.
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { attributeGuard } from "./security-scan-attributes.mjs";
import { missing, runTool, versionIn } from "./security-scan-env.mjs";
import { repoRulesOf } from "./security-scan-files.mjs";
import { parseGitleaks } from "./security-scan-findings.mjs";

/** The new files go to git add in groups, so no argument list grows too long for the system. */
export const NEW_FILES_CHUNK = Object.freeze({ count: 500, bytes: 64 * 1024 });

const COMMON_ARGS = ["--redact", "--ignore-gitleaks-allow", "--no-banner", "--no-color", "--log-level=error", "--exit-code=0", "--report-format=json"];

/** The git log options of the history scan: the commits base..HEAD, or every commit of every branch as gitleaks reads
 *  them by default. A merge commit is read against its first parent, so a key added while resolving a merge is seen;
 *  without it git log shows no change for a merge at all. Notes are never shown: a notes.displayRef that names no notes
 *  makes git warn, and gitleaks stops reading at a warning; no git setting turns that list off, --no-notes does. */
export const historyLogOpts = (base = null) => (base ? `--no-notes --diff-merges=first-parent ${base}..HEAD`
    : "--no-notes --full-history --all --diff-merges=first-parent");

/** The gitleaks arguments for one scan: "history" (with base, the commits base..HEAD), "staged" or "unstaged". The
 *  secrets are always redacted and gitleaks:allow comments never hide one; the report is JSON in report. Exit code 0
 *  for leaks, so any other code means gitleaks itself failed. */
export function gitleaksArgs(scope, report, base = null) {
    const what = scope === "staged" ? ["--staged"] : scope === "unstaged" ? ["--pre-commit"] : [`--log-opts=${historyLogOpts(base)}`];
    return ["git", ...what, ...COMMON_ARGS, `--report-path=${report}`, "."];
}

/** The git arguments that mark one group of new files as about to be added (git add -N), so git diff shows them whole.
 *  The names come after "--", so one that starts with "-" is never read as a flag, and pathspecs are literal, so "*"
 *  or ":" in a name is never read as a pattern. */
export const intentToAddArgs = (paths) => ["--literal-pathspecs", "add", "--intent-to-add", "--", ...paths];

/** The paths in groups of at most limits.count names and about limits.bytes bytes; a longer name has a group of its
 *  own. */
export function chunkPaths(paths, limits = NEW_FILES_CHUNK) {
    const groups = [];
    let group = [], bytes = 0;
    for (const path of paths) {
        const size = Buffer.byteLength(path) + 1;
        if (group.length && (group.length >= limits.count || bytes + size > limits.bytes)) {
            groups.push(group);
            group = [];
            bytes = 0;
        }
        group.push(path);
        bytes += size;
    }
    if (group.length) groups.push(group);
    return groups;
}

/** Text that stands for one secret, from the report row and the blob it was found in: a sha256 of the lines that hold
 *  it, kept in memory only, or null when git cannot give the blob. */
function secretHashOf(deps, top, row) {
    if (typeof row.Commit !== "string" || !/^[0-9a-f]{40,64}$/.test(row.Commit) || !Number.isInteger(row.StartLine)) return null;
    const blob = deps.git(top, ["cat-file", "blob", `${row.Commit}:${row.File}`]);
    if (typeof blob !== "string") return null;
    const end = Number.isInteger(row.EndLine) && row.EndLine >= row.StartLine ? row.EndLine : row.StartLine;
    const lines = blob.split("\n").slice(row.StartLine - 1, end);
    return lines.length ? createHash("sha256").update(lines.join("\n")).digest("hex") : null;
}

/** Runs one gitleaks scan into a fresh 0600 report in out and reads it: { findings } or { findings, why }. env:
 *  variables added to the scan's environment. gitleaks runs at --log-level=error, so any line on its error output is
 *  an error: gitleaks 8 logs one and stops reading when git writes anything to its error output, and still exits 0
 *  with the report of what it read so far. Such a scan is not checked; what its report holds is still counted. The
 *  error output itself is never printed, since it can hold a file name or a line of the scanned content. */
function gitleaksScan(deps, top, out, name, args, scope, label, env = null, identify = null) {
    const report = join(out, `gitleaks-${name}.json`);
    rmSync(report, { force: true });
    // Created empty first, so gitleaks writes into a file only this user can read.
    closeSync(openSync(report, "wx", 0o600));
    const ran = runTool(env ? { ...deps, env: { ...deps.env, ...env } } : deps, "gitleaks", args(report), top);
    let text = null;
    try { text = readFileSync(report, "utf8"); } catch { /* read as no report */ }
    rmSync(report, { force: true });
    const found = ran.status === 0 ? parseGitleaks(text, scope, identify) : null;
    const logged = typeof ran.stderr === "string" && ran.stderr.trim() !== "";
    if (found && !logged) return { findings: found };
    if (found) return { findings: found, why: `gitleaks logged an error and stopped early on the ${label} scan` };
    const why = missing(ran) ? "gitleaks was not found on PATH" : ran.status !== 0
        ? `gitleaks ended with ${ran.status === null ? "no exit code" : `exit ${ran.status}`} on the ${label} scan`
        : `gitleaks gave no readable report on the ${label} scan`;
    return { findings: [], why };
}

/** The git arguments that clear one mark (--no-skip-worktree or --no-assume-unchanged) of one group of files, so git
 *  diff compares them with the working files again. git update-index applies only the last such flag of one call, so
 *  each mark takes a call of its own. Given only with the private copy of the index. */
export const CLEAR_MARKS = ["--no-skip-worktree", "--no-assume-unchanged"];
export const clearHiddenArgs = (mark, paths) => ["update-index", mark, "--", ...paths];

/** A private copy of the git index in out, with the skip-worktree and assume-unchanged marks of the hidden files
 *  cleared and the new files marked as about to be added: { index } (its path), or { why }. The real index is only
 *  read. A repository with no index yet gets a copy that starts empty. */
function indexWithNewFiles(deps, top, out, newFiles, env = {}, hidden = []) {
    const real = deps.git(top, ["rev-parse", "--git-path", "index"]);
    if (typeof real !== "string" || !real.trim()) return { why: "git could not name its index for the new files scan" };
    const index = join(out, "index");
    rmSync(index, { force: true });
    try {
        const from = resolve(top, real.trim());
        if (existsSync(from)) writeFileSync(index, readFileSync(from), { mode: 0o600, flag: "wx" });
    } catch {
        return { why: "git's index could not be copied for the new files scan" };
    }
    for (const [mark, group] of chunkPaths(hidden).flatMap((paths) => CLEAR_MARKS.map((flag) => [flag, paths]))) {
        if (deps.git(top, clearHiddenArgs(mark, group), { ...env, GIT_INDEX_FILE: index }) === null) {
            rmSync(index, { force: true });
            return { why: "git could not clear the skip-worktree and assume-unchanged marks for the scan" };
        }
    }
    for (const group of chunkPaths(newFiles)) {
        if (deps.git(top, intentToAddArgs(group), { ...env, GIT_INDEX_FILE: index }) === null) {
            rmSync(index, { force: true });
            return { why: "git could not mark the new files for the scan" };
        }
    }
    return { index };
}

/** The secrets check. newFiles: the new files to scan, or null when they could not be listed. They are scanned with
 *  the unstaged changes, through a private copy of the index (indexWithNewFiles); a finding in one is named a new
 *  file. hidden: the tracked files marked skip-worktree or assume-unchanged, or null when they could not be listed;
 *  the unstaged scan reads them through the same copy, with their marks cleared, so their edits are scanned. The
 *  staged scan needs no copy: git diff --cached never looks past those marks. guard: what attributeGuard gave, or null
 *  to ask it. Returns { findings, version, notChecked?, repoRules }. */
export function scanSecrets({ top, out, base, newFiles = [], hidden = [], guard = null }, deps) {
    const repoRules = repoRulesOf(deps.list(top), deps.env);
    const probe = runTool(deps, "gitleaks", ["version"], top);
    if (missing(probe)) return { findings: [], version: null, repoRules, notChecked: "gitleaks was not found on PATH" };
    const version = versionIn(probe.stdout);
    const findings = [];
    guard ??= attributeGuard(top, deps, out);
    if (guard.why) return { findings, version, repoRules, notChecked: guard.why };
    const identify = (row) => secretHashOf(deps, top, row);
    for (const scope of ["history", "staged"]) {
        const got = gitleaksScan(deps, top, out, scope, (report) => gitleaksArgs(scope, report, base), scope, scope, guard.env,
            scope === "history" ? identify : null);
        findings.push(...got.findings);
        if (got.why) return { findings, version, repoRules, notChecked: got.why };
    }
    if (hidden === null) return { findings, version, repoRules, notChecked: "git could not list the files marked skip-worktree or assume-unchanged" };
    const marked = newFiles?.length || hidden.length ? indexWithNewFiles(deps, top, out, newFiles ?? [], guard.env, hidden) : {};
    if (marked.why) return { findings, version, repoRules, notChecked: marked.why };
    let got;
    try {
        const env = marked.index ? { ...guard.env, GIT_INDEX_FILE: marked.index } : guard.env;
        got = gitleaksScan(deps, top, out, "unstaged", (report) => gitleaksArgs("unstaged", report), "unstaged", "unstaged", env);
    } finally {
        if (marked.index) rmSync(marked.index, { force: true });
    }
    const isNew = new Set(newFiles ?? []);
    findings.push(...got.findings.map((f) => (isNew.has(f.file) ? { ...f, where: "new" } : f)));
    if (got.why) return { findings, version, repoRules, notChecked: got.why };
    if (newFiles === null) return { findings, version, repoRules, notChecked: "git could not list the new files" };
    return { findings, version, repoRules };
}
