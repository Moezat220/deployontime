// The files the security scan looks at: the lockfiles and manifests, the repository's own gitleaks rules, the new,
// hidden and changed files git lists, and the paths with a sign-in, payment, upload or secrets word.
import { readFileSync } from "node:fs";
import { HIDDEN_TAG_RE } from "./git.mjs";

const NPM_LOCKS = ["npm-shrinkwrap.json", "package-lock.json"];
const OSV_LOCKS = ["pnpm-lock.yaml", "yarn.lock", "poetry.lock", "Pipfile.lock", "go.sum", "Cargo.lock", "Gemfile.lock"];
export const REQUIREMENTS_RE = /^requirements.*\.txt$/;
const REPO_RULE_FILES = [".gitleaks.toml", ".gitleaksignore"];
const REPO_RULE_ENV = ["GITLEAKS_CONFIG", "GITLEAKS_CONFIG_TOML"];

/** The files whose change can change the dependencies: the lockfiles and the manifests beside them. */
const MANIFESTS = ["package.json", "pyproject.toml", "go.mod", "Cargo.toml", "Gemfile", "Pipfile"];
const DEPENDENCY_FILES = new Set([...NPM_LOCKS, ...OSV_LOCKS, ...MANIFESTS]);
/** The path words that make a changed file worth a closer look: sign-in, payment, upload and secrets code. A path
 *  part matches a word, or two parts joined do (sign-in, log_in), with or without a plural s. */
export const REVIEW_WORDS = Object.freeze([
    "auth", "login", "signin", "session", "password", "passwd", "token", "oauth", "jwt", "crypto", "secret", "credential",
    "permission", "role", "admin", "payment", "billing", "checkout", "stripe", "invoice", "upload", "webhook",
]);
/** How many file names the review line gives. */
export const REVIEW_CAP = 10;

/** The lockfiles at the top folder: { npm, osv } where npm is the one npm audit reads (the shrinkwrap wins) or null,
 *  and osv the names osv-scanner reads, in a fixed order. */
export function lockfilesAt(names) {
    const set = new Set(names);
    const npm = NPM_LOCKS.find((name) => set.has(name)) ?? null;
    const requirements = [...set].filter((name) => REQUIREMENTS_RE.test(name)).sort();
    const osv = [...OSV_LOCKS.filter((name) => set.has(name)), ...requirements];
    return { npm, osv };
}

/** Where the repository sets its own gitleaks rules: the rule files at the top folder and the variables set. */
export function repoRulesOf(names, env) {
    const set = new Set(names);
    return [...REPO_RULE_FILES.filter((name) => set.has(name)), ...REPO_RULE_ENV.filter((name) => env[name])];
}

/** The names of a NUL-separated git list, or null when git failed. */
export const zList = (text) => (typeof text === "string" ? text.split("\0").filter(Boolean) : null);

/** The new files: not tracked by git and not ignored, relative to the top folder, or null when git could not list them. */
export const newFilesOf = (top, deps) => zList(deps.git(top, ["ls-files", "--others", "--exclude-standard", "-z"]));

/** The tracked files marked skip-worktree or assume-unchanged, whose edits git diff does not show (see hiddenFiles in
 *  git.mjs), relative to the top folder, or null when git could not list them. */
export function hiddenFilesOf(top, deps) {
    const listed = zList(deps.git(top, ["ls-files", "-v", "-z", "--full-name", "--", ":/"]));
    return listed && listed.filter((entry) => HIDDEN_TAG_RE.test(entry)).map((entry) => entry.slice(2));
}

/** The files changed in the working tree (staged, unstaged, new and hidden from git diff) and, with base, in the
 *  commits base..HEAD (against the point where HEAD left base, so changes made on base alone do not count): { files }
 *  sorted, or { files: null } when git could not say. Renames give the old and the new name. */
export function changedFiles(top, base, deps, newFiles, hidden = []) {
    const lists = [
        ...(base ? [zList(deps.git(top, ["diff", "--name-only", "--no-renames", "-z", `${base}...HEAD`, "--"]))] : []),
        zList(deps.git(top, ["diff", "--cached", "--name-only", "--no-renames", "-z", "--"])),
        zList(deps.git(top, ["diff", "--name-only", "--no-renames", "-z", "--"])),
        newFiles,
        hidden,
    ];
    if (lists.some((list) => list === null)) return { files: null };
    return { files: [...new Set(lists.flat())].sort() };
}

/** Does any changed file name a lockfile or a manifest? */
export const dependencyFileChanged = (files) => files.some((path) => {
    const name = path.split("/").at(-1);
    return DEPENDENCY_FILES.has(name) || REQUIREMENTS_RE.test(name);
});

const REVIEW_SET = new Set(REVIEW_WORDS);
const reviewWord = (word) => REVIEW_SET.has(word) || (word.endsWith("s") && REVIEW_SET.has(word.slice(0, -1)));

/** Does the path have a part, or two neighbouring parts joined, that is one of REVIEW_WORDS? Parts are split at / . _ -
 *  and where a capital letter starts a word (authService, PaymentForm, OAuthClient), and compared without case. */
export function reviewPath(path) {
    const words = String(path).replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2");
    const parts = words.toLowerCase().split(/[/._-]+/).filter(Boolean);
    return parts.some((part, i) => reviewWord(part) || (i > 0 && reviewWord(parts[i - 1] + part)));
}

/** The text of a file, or null when it cannot be read. */
export const readText = (path) => { try { return readFileSync(path, "utf8"); } catch { return null; } };
