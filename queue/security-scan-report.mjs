// The report of the security scan: the printed lines, the exit code and the summary the journal keeps, from the
// results of the two checks. Pure: it computes, and the scan prints and writes what it returns.
import { atOrAbove, cleanText } from "./security-scan-findings.mjs";
import { REVIEW_CAP, reviewPath } from "./security-scan-files.mjs";

export const SCAN_EXIT = Object.freeze({ clean: 0, findings: 1, notChecked: 4 });

/** How many findings are printed; the rest are counted in one "and N more" line. */
export const PRINT_CAP = 20;

/** How many nested repositories are named, each on a line of its own. */
export const NESTED_CAP = 10;

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The printed line of one finding. */
export function findingLine(f) {
    if (f.check === "secrets") {
        const where = f.commit ? `commit ${cleanText(f.commit)}` : f.where === "new" ? "new file" : `${f.where} change`;
        const line = f.line === null ? "" : `, line ${f.line}`;
        return `secret: rule ${cleanText(f.rule)}, file ${cleanText(f.file)}${line}, ${where}`;
    }
    return `advisory: ${cleanText(f.advisory)}, package ${cleanText(f.package)}, severity ${f.severity}, file ${cleanText(f.file)}, `
        + `tool ${f.tool === "npm" ? "npm audit" : f.tool}`;
}

const countBy = (findings) => {
    const counts = { critical: 0, high: 0, moderate: 0, low: 0 };
    for (const f of findings) if (f.severity in counts) counts[f.severity] += 1;
    const unknown = findings.filter((f) => f.severity === "unknown").length;
    return unknown ? { ...counts, unknown } : counts;
};

/** The review line for the changed files, or null when none has a review word. */
export function reviewLine(files) {
    const hits = files.filter(reviewPath);
    if (!hits.length) return null;
    const names = hits.slice(0, REVIEW_CAP).map(cleanText).join(", ");
    const more = hits.length > REVIEW_CAP ? `, and ${hits.length - REVIEW_CAP} more` : "";
    const head = hits.length === 1 ? "1 changed file touches" : `${hits.length} changed files touch`;
    return { count: hits.length, line: `review: ${head} sign-in, payment, upload or secrets code: ${names}${more}` };
}

/** The whole scan from the results of the two checks: { exit, lines, security }. security is what the journal keeps:
 *  counts and names only. base: the base of the secrets scan, or null for the whole history; skipBase: the ref named
 *  in the skip line; changed: the changed files for the review line, or null; nested: the nested repositories git does
 *  not track, whose files are not scanned. They are named, and never change the exit code. */
export function report({ secrets, dependencies, failOn, base, skipBase = base, changed = null, nested = [] }) {
    const counted = dependencies.findings.filter((f) => f.severity !== "info" && atOrAbove(f.severity, failOn));
    const below = dependencies.findings.length - counted.length;
    const notChecked = [...(secrets.notChecked ? ["secrets"] : []), ...(dependencies.notChecked ? ["dependencies"] : [])];
    const tools = {
        ...(secrets.version ? { gitleaks: secrets.version } : {}),
        ...Object.fromEntries(Object.entries(dependencies.versions).filter(([, v]) => v)),
    };
    const lines = [];
    const range = base ? `commits ${cleanText(base).slice(0, 8)}..HEAD` : "the whole history";
    if (secrets.notChecked) lines.push(`security: secrets: not checked; ${cleanText(secrets.notChecked)}`);
    else {
        lines.push(`security: secrets: gitleaks ${cleanText(secrets.version ?? "of unknown version")}, ${range}, staged and unstaged `
            + `changes and new files; ${plural(secrets.findings.length, "secret")} found`);
    }
    if (secrets.repoRules.length) {
        lines.push(`security: secrets: rules from the repository are used: ${secrets.repoRules.map(cleanText).join(", ")}`);
    }
    for (const path of nested.slice(0, NESTED_CAP)) lines.push(`secrets: not scanned: nested repository ${cleanText(path)}`);
    if (nested.length > NESTED_CAP) lines.push(`secrets: not scanned: and ${nested.length - NESTED_CAP} more nested repositories`);
    if (!dependencies.applies) lines.push("security: dependencies: nothing to check, no lockfile at the top folder");
    else if (dependencies.skipped) {
        lines.push(`dependencies: skipped, no lockfile or manifest change since ${cleanText(skipBase).slice(0, 8)}; run without --base for the full check`);
    } else if (dependencies.notChecked) lines.push(`security: dependencies: not checked; ${cleanText(dependencies.notChecked)}`);
    if (dependencies.applies && Object.keys(dependencies.versions).length) {
        const by = Object.entries(dependencies.versions).map(([tool, v]) => `${tool === "npm" ? "npm audit" : tool} ${cleanText(v ?? "")}`.trim());
        lines.push(`security: dependencies: ${by.join(", ")} on ${dependencies.files.map(cleanText).join(", ")}; `
            + `${plural(counted.length, "advisory", "advisories")} at or above ${failOn}${below ? `, ${below} below it not counted` : ""}`);
    }
    const depRules = dependencies.repoRules ?? [];
    if (depRules.length) lines.push(`security: dependencies: rules from the repository are used: ${depRules.map(cleanText).join(", ")}`);
    const review = changed ? reviewLine(changed) : null;
    if (review) lines.push(review.line);
    const shown = [...secrets.findings, ...counted];
    for (const f of shown.slice(0, PRINT_CAP)) lines.push(findingLine(f));
    if (shown.length > PRINT_CAP) lines.push(`and ${shown.length - PRINT_CAP} more`);
    const found = secrets.findings.length + counted.length;
    const exit = found ? SCAN_EXIT.findings : notChecked.length ? SCAN_EXIT.notChecked : SCAN_EXIT.clean;
    const result = found ? `${plural(secrets.findings.length, "secret")}, ${plural(counted.length, "advisory", "advisories")} at or above ${failOn}`
        : notChecked.length ? "no findings, but not everything was checked" : "nothing found";
    const skipped = dependencies.skipped ? "; skipped: dependencies" : "";
    lines.push(`security: result: exit ${exit}; ${result}${notChecked.length ? `; not checked: ${notChecked.join(", ")}` : ""}${skipped}`);
    const security = {
        secrets: secrets.findings.length, dependencies: countBy(dependencies.findings), notChecked, tools,
        repoRules: secrets.repoRules.length > 0 || depRules.length > 0, failOn,
        ...(dependencies.skipped ? { skipped: ["dependencies"] } : {}), ...(review ? { review: review.count } : {}),
        ...(nested.length ? { nestedRepos: nested.length } : {}),
    };
    return { exit, lines, security };
}
