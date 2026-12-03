// The findings of the security scan: the severities, a value as it may be printed, and the readers of the gitleaks,
// npm audit and osv-scanner reports, which keep only the fields that may be kept. Pure: they are handed text.
import { basename } from "node:path";

export const LEVELS = Object.freeze(["low", "moderate", "high", "critical"]);

/** The npm error codes the not-checked line may name. Any other word of npm's message is never printed: it can hold
 *  the registry address with a password in it. */
export const NPM_ERROR_CODES = Object.freeze([
    "ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "ECONNRESET", "EAI_AGAIN", "E401", "E403", "E404", "E500", "E502", "E503",
]);

// The rank of a severity against --fail-on. A severity the tool did not give counts as high.
const RANK = { low: 1, moderate: 2, high: 3, critical: 4, unknown: 3 };
const VALUE_MAX = 200;
// C0 and C1 control characters, DEL, and the marks that turn text direction around.
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g;

/** A value as it may be printed: a string with no control characters, at most VALUE_MAX characters long. */
export function cleanText(value) {
    const text = String(value ?? "").replace(CONTROL_RE, "");
    return text.length > VALUE_MAX ? `${text.slice(0, VALUE_MAX)}...` : text;
}

/** One of LEVELS, or "unknown": npm and GitHub say moderate, CVSS and OSV say medium. */
export function severityOf(value) {
    const word = String(value ?? "").toLowerCase();
    if (word === "medium") return "moderate";
    return LEVELS.includes(word) ? word : "unknown";
}

/** The severity of a CVSS base score as text, or "unknown". */
export function cvssSeverity(score) {
    const n = Number.parseFloat(score);
    if (!Number.isFinite(n) || n <= 0) return "unknown";
    return n >= 9 ? "critical" : n >= 7 ? "high" : n >= 4 ? "moderate" : "low";
}

/** Does the severity count against the limit? */
export const atOrAbove = (severity, failOn) => (RANK[severity] ?? RANK.unknown) >= RANK[failOn];

/** The findings of one gitleaks JSON report, with only the fields that may be kept, or null when it is no report.
 *  identify(row): text that stands for the secret of a row, or null. Rows with the same rule, file and line whose
 *  identify text is the same are one finding: a first-parent history shows a key of a merged branch again at the
 *  merge. identify is asked only for rows that share rule, file and line with another; one it gives null for is kept. */
export function parseGitleaks(text, scope, identify = null) {
    let rows;
    try { rows = JSON.parse(text); } catch { return null; }
    if (!Array.isArray(rows)) return null;
    const objects = rows.filter((row) => row && typeof row === "object");
    const place = (row) => `${row.RuleID}\0${row.File}\0${row.StartLine}`;
    const many = new Map();
    for (const row of objects) many.set(place(row), (many.get(place(row)) ?? 0) + 1);
    const seen = new Set();
    const kept = objects.filter((row) => {
        if (!identify || many.get(place(row)) < 2) return true;
        const id = identify(row);
        if (id === null) return true;
        const key = `${place(row)}\0${id}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
    return kept.map((row) => ({
        check: "secrets", tool: "gitleaks", rule: String(row.RuleID ?? "unknown"), file: String(row.File ?? ""),
        line: Number.isInteger(row.StartLine) ? row.StartLine : null,
        commit: scope === "history" && typeof row.Commit === "string" ? row.Commit.slice(0, 8) : null,
        ...(scope === "history" ? {} : { where: scope }),
    }));
}

const ghsaOf = (url) => String(url ?? "").match(/GHSA(-[23456789cfghjmpqrvwx]{4}){3}/)?.[0] ?? null;

/** The first code of NPM_ERROR_CODES that npm's error report names, or null. */
function npmErrorCode(report) {
    const fields = [report?.code, report?.error?.code, report?.message, report?.error?.summary, report?.error?.detail];
    const words = fields.flatMap((field) => (typeof field === "string" ? field.split(/[^A-Z0-9_]+/) : []));
    return NPM_ERROR_CODES.find((code) => words.includes(code)) ?? null;
}

/** The advisories of an npm audit --json report (report version 2), or { error } when npm gave no whole report: a
 *  registry it could not reach, or anything else. A whole report counts in metadata.vulnerabilities.total as many
 *  vulnerable packages as it lists; one that does not is not read as clean. Each advisory once per package. */
export function parseNpmAudit(text, file) {
    let report;
    try { report = JSON.parse(text); } catch { return { error: "no readable report" }; }
    if (!report || typeof report !== "object" || report.error || typeof report.vulnerabilities !== "object" || !report.vulnerabilities) {
        const code = npmErrorCode(report);
        return { error: code ? `the registry could not be reached (${code})` : "no audit report" };
    }
    const total = report.metadata?.vulnerabilities?.total;
    if (report.auditReportVersion !== 2 || !Number.isInteger(total) || total !== Object.keys(report.vulnerabilities).length) {
        return { error: "an incomplete audit report" };
    }
    const seen = new Set();
    const findings = [];
    for (const entry of Object.values(report.vulnerabilities)) {
        for (const via of Array.isArray(entry?.via) ? entry.via : []) {
            if (!via || typeof via !== "object") continue;
            const advisory = ghsaOf(via.url) ?? (via.source !== undefined ? String(via.source) : "unknown");
            const pkg = String(via.name ?? entry.name ?? "");
            if (seen.has(`${pkg}\n${advisory}`)) continue;
            seen.add(`${pkg}\n${advisory}`);
            const severity = via.severity === "info" ? "info" : severityOf(via.severity);
            findings.push({ check: "dependencies", tool: "npm", advisory, package: pkg, severity, file });
        }
    }
    return { findings };
}

/** The advisories of an osv-scanner --format json report, one per group of aliases and package, or null when it is
 *  no report. */
export function parseOsv(text) {
    let report;
    try { report = JSON.parse(text); } catch { return null; }
    if (!report || typeof report !== "object" || !Array.isArray(report.results ?? [])) return null;
    const findings = [];
    for (const result of report.results ?? []) {
        const file = basename(String(result?.source?.path ?? ""));
        for (const pkg of Array.isArray(result?.packages) ? result.packages : []) {
            const vulns = Array.isArray(pkg?.vulnerabilities) ? pkg.vulnerabilities : [];
            const groups = Array.isArray(pkg?.groups) && pkg.groups.length ? pkg.groups : vulns.map((v) => ({ ids: [v?.id] }));
            for (const group of groups) {
                const ids = (Array.isArray(group?.ids) ? group.ids : []).map(String);
                const named = vulns.filter((v) => ids.includes(String(v?.id)));
                const given = named.map((v) => severityOf(v?.database_specific?.severity)).filter((s) => s !== "unknown");
                const fromScore = cvssSeverity(group?.max_severity);
                const severity = fromScore !== "unknown" ? fromScore : given.sort((a, b) => RANK[b] - RANK[a])[0] ?? "unknown";
                findings.push({
                    check: "dependencies", tool: "osv-scanner", advisory: ids[0] ?? "unknown",
                    package: String(pkg?.package?.name ?? ""), severity, file,
                });
            }
        }
    }
    return findings;
}
