// The dependencies check of the security scan: npm audit and osv-scanner on the lockfiles at the top folder, and the
// rules the repository sets for them.
import { join } from "node:path";
import { missing, runTool, versionIn } from "./security-scan-env.mjs";
import { lockfilesAt, readText, REQUIREMENTS_RE, zList } from "./security-scan-files.mjs";
import { parseNpmAudit, parseOsv } from "./security-scan-findings.mjs";

/** The osv-scanner rule file it reads beside the lockfiles. */
const OSV_RULE_FILE = "osv-scanner.toml";
// A line of an .npmrc that sets the registry, or the registry of a scope.
const NPMRC_REGISTRY_RE = /^\s*(@[^\s=:]+:)?registry\s*=/m;

/** What npm audit is always given: the lockfile alone, so nothing is installed and no package script runs; never
 *  offline, which would give an empty report; and every kind of dependency, whatever omit or NODE_ENV say. */
export const NPM_AUDIT_ARGS = Object.freeze([
    "audit", "--json", "--package-lock-only", "--ignore-scripts", "--no-update-notifier", "--offline=false",
    "--include=dev", "--include=optional", "--include=peer",
]);

/** The osv-scanner argument for one lockfile: requirements files of another name need the parser named. go.sum is
 *  read through the go.mod beside it, which osv-scanner takes. */
export function osvLockfile(top, name) {
    if (name === "go.sum") return `--lockfile=${join(top, "go.mod")}`;
    if (REQUIREMENTS_RE.test(name) && name !== "requirements.txt") return `--lockfile=requirements.txt:${join(top, name)}`;
    return `--lockfile=${join(top, name)}`;
}

/** Where the repository sets its own rules for the dependency tools that run: an .npmrc at the top folder that sets
 *  a registry (named, never its value, which can hold a password) and an osv-scanner.toml. */
export function dependencyRulesOf(top, names, locks, read) {
    const set = new Set(names);
    const npmrc = locks.npm && set.has(".npmrc") && NPMRC_REGISTRY_RE.test(read(join(top, ".npmrc")) ?? "");
    return [...(npmrc ? [".npmrc registry setting"] : []), ...(locks.osv.length && set.has(OSV_RULE_FILE) ? [OSV_RULE_FILE] : [])];
}

/** The lockfiles at the top folder that git does not track (ignored, or not added yet): a change to one is never in
 *  the change list, so it must never let the check be skipped. Every lockfile counts when git cannot say. */
export function untrackedLockfiles(top, deps) {
    const locks = lockfilesAt(deps.list(top));
    const files = [...(locks.npm ? [locks.npm] : []), ...locks.osv];
    if (!files.length) return [];
    const tracked = zList(deps.git(top, ["--literal-pathspecs", "ls-files", "-z", "--", ...files]));
    if (tracked === null) return files;
    return files.filter((name) => !tracked.includes(name));
}

/** The dependencies check. unchanged: no lockfile or manifest changed since the base, so the check is skipped.
 *  Returns { applies, findings, versions, notChecked?, skipped?, files, repoRules? }. */
export function scanDependencies({ top, offline, unchanged = false }, deps) {
    const names = deps.list(top);
    const locks = lockfilesAt(names);
    const files = [...(locks.npm ? [locks.npm] : []), ...locks.osv];
    if (!files.length) return { applies: false, findings: [], versions: {}, files };
    if (unchanged) return { applies: true, findings: [], versions: {}, files, skipped: true };
    if (offline) return { applies: true, findings: [], versions: {}, files, notChecked: "--offline was given" };
    const findings = [];
    const versions = {};
    const problems = [];
    const repoRules = dependencyRulesOf(top, names, locks, deps.read ?? readText);
    if (locks.npm) {
        const probe = runTool(deps, "npm", ["--version"], top);
        if (missing(probe)) problems.push("npm was not found on PATH");
        else {
            versions.npm = versionIn(probe.stdout);
            const ran = runTool(deps, "npm", [...NPM_AUDIT_ARGS], top);
            const read = parseNpmAudit(ran.stdout, locks.npm);
            // 0: nothing at or above its audit level, 1: some. Any other end is npm failing, whatever it printed.
            if (read.error) problems.push(`npm audit: ${read.error}`);
            else if (![0, 1].includes(ran.status)) problems.push(`npm audit: ${ran.status === null ? "did not finish" : `ended with exit ${ran.status}`}`);
            else findings.push(...read.findings);
        }
    }
    if (locks.osv.length) {
        const probe = runTool(deps, "osv-scanner", ["--version"], top);
        if (missing(probe)) problems.push(`osv-scanner was not found on PATH, needed for ${locks.osv.join(", ")}`);
        else {
            versions["osv-scanner"] = versionIn(probe.stdout);
            const args = ["scan", "source", "--format=json", ...locks.osv.map((name) => osvLockfile(top, name))];
            const ran = runTool(deps, "osv-scanner", args, top);
            // 0: no vulnerability, 1: some; 128: no package found in the lockfiles it was given, which checked nothing.
            const read = [0, 1].includes(ran.status) ? parseOsv(ran.stdout) : null;
            if (ran.status === 128) problems.push(`osv-scanner found no packages in ${locks.osv.join(", ")}`);
            else if (!read) problems.push(`osv-scanner ${ran.status === null ? "did not run" : `ended with exit ${ran.status}`}`);
            // An exit code that does not fit the report means it stopped before the end: 0 with advisories, 1 without.
            else if ((ran.status === 1) !== (read.length > 0)) problems.push(`osv-scanner gave a report that does not match its exit ${ran.status}`);
            else findings.push(...read);
        }
    }
    return {
        applies: true, findings, versions, files, ...(repoRules.length ? { repoRules } : {}),
        ...(problems.length ? { notChecked: problems.join("; ") } : {}),
    };
}
