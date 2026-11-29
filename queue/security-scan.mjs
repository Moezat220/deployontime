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
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, openSync, closeSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { absolutePath, HIDDEN_TAG_RE } from "./git.mjs";
import { isMainModule } from "./settings.mjs";

/** The environment variable that names the private folder for the reports and the summary. */
export const OUT_ENV = "DOTIME_SECURITY_OUT";
export const SUMMARY_FILE = "summary.json";
export const LEVELS = Object.freeze(["low", "moderate", "high", "critical"]);
export const DEFAULT_FAIL_ON = "high";
export const SCAN_EXIT = Object.freeze({ clean: 0, findings: 1, notChecked: 4 });
export const CHECKS = Object.freeze(["secrets", "dependencies"]);
export const TOOLS = Object.freeze(["gitleaks", "npm", "osv-scanner"]);
/** How many findings are printed; the rest are counted in one "and N more" line. */
export const PRINT_CAP = 20;
const NPM_LOCKS = ["npm-shrinkwrap.json", "package-lock.json"];
const OSV_LOCKS = ["pnpm-lock.yaml", "yarn.lock", "poetry.lock", "Pipfile.lock", "go.sum", "Cargo.lock", "Gemfile.lock"];
const REQUIREMENTS_RE = /^requirements.*\.txt$/;
const REPO_RULE_FILES = [".gitleaks.toml", ".gitleaksignore"];
const REPO_RULE_ENV = ["GITLEAKS_CONFIG", "GITLEAKS_CONFIG_TOML"];
/** The osv-scanner rule file it reads beside the lockfiles. */
const OSV_RULE_FILE = "osv-scanner.toml";
// A line of an .npmrc that sets the registry, or the registry of a scope.
const NPMRC_REGISTRY_RE = /^\s*(@[^\s=:]+:)?registry\s*=/m;
/** The npm error codes the not-checked line may name. Any other word of npm's message is never printed: it can hold
 *  the registry address with a password in it. */
export const NPM_ERROR_CODES = Object.freeze([
    "ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "ECONNRESET", "EAI_AGAIN", "E401", "E403", "E404", "E500", "E502", "E503",
]);
/** What npm audit is always given: the lockfile alone, so nothing is installed and no package script runs; never
 *  offline, which would give an empty report; and every kind of dependency, whatever omit or NODE_ENV say. */
export const NPM_AUDIT_ARGS = Object.freeze([
    "audit", "--json", "--package-lock-only", "--ignore-scripts", "--no-update-notifier", "--offline=false",
    "--include=dev", "--include=optional", "--include=peer",
]);
/** The line printed when the scanner itself stopped on an error; the error's own text is never printed. */
export const CRASH_LINE = "security: result: exit 4; not checked: secrets, dependencies; the scanner stopped on an unexpected error";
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
/** The first git that reads the attributes from the tree GIT_ATTR_SOURCE names, in place of the .gitattributes files of
 *  the working tree and the index. */
export const ATTR_SOURCE_GIT = Object.freeze([2, 42]);
/** The attributes that can hide a file's content from a diff (it is shown as binary or through a textconv driver) or
 *  run a filter driver on it, or undo the diff the scan sets (!diff). binary stands for -diff -merge -text. */
const HIDING_ATTR_RE = /^(-diff|!diff|diff=.*|binary|-text|filter=.*)$/;
/** How many nested repositories are named, each on a line of its own. */
export const NESTED_CAP = 10;
/** The new files go to git add in groups, so no argument list grows too long for the system. */
export const NEW_FILES_CHUNK = Object.freeze({ count: 500, bytes: 64 * 1024 });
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

const versionIn = (text) => String(text ?? "").match(/\d+\.\d+\.\d+[\w.+-]*/)?.[0] ?? null;
const missing = (ran) => ran.error?.code === "ENOENT";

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

/** The names of a NUL-separated git list, or null when git failed. */
const zList = (text) => (typeof text === "string" ? text.split("\0").filter(Boolean) : null);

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

/** The [major, minor] of the text of git version, or null. */
export function gitVersionOf(text) {
    const m = String(text ?? "").match(/^git version (\d+)\.(\d+)/);
    return m ? [Number(m[1]), Number(m[2])] : null;
}

/** Does this git read the attributes from GIT_ATTR_SOURCE? A version git does not give counts as too old. */
export const readsAttrSource = (version) => Boolean(version)
    && (version[0] > ATTR_SOURCE_GIT[0] || (version[0] === ATTR_SOURCE_GIT[0] && version[1] >= ATTR_SOURCE_GIT[1]));

/** Does the text of an attributes file set, for any pattern or macro, an attribute of HIDING_ATTR_RE? */
export function hidesContent(text) {
    for (const raw of String(text ?? "").split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith("#")) continue;
        // The pattern, quoted or not, comes first; the attributes follow it.
        const attrs = line.startsWith("\"") ? line.replace(/^"(?:[^"\\]|\\.)*"?/, "") : line.replace(/^\S+/, "");
        if (attrs.split(/\s+/).some((attr) => HIDING_ATTR_RE.test(attr))) return true;
    }
    return false;
}

/** The variables that add one setting to git's configuration for this run, after any the environment already adds. */
export function configEnv(env, key, value) {
    const n = /^\d+$/.test(env?.GIT_CONFIG_COUNT ?? "") ? Number(env.GIT_CONFIG_COUNT) : 0;
    return { GIT_CONFIG_COUNT: String(n + 1), [`GIT_CONFIG_KEY_${n}`]: key, [`GIT_CONFIG_VALUE_${n}`]: value };
}

/** The git settings every scan sets to the value gitleaks reads its git log and git diff output with. They are given
 *  through GIT_CONFIG_COUNT, which wins over every config file (system, global, the repository's), so a user's or a
 *  repository's setting cannot change that output. gitleaks gives git no --no-color, and colour codes around the
 *  diff lines make it read none of them; with log.showRoot off, git log shows no diff for the first commit; a header
 *  other than the default (pretty format, date format, short or decorated commit line, signature lines) loses the
 *  commit of a finding; the prefixes, a diff relative to a subfolder and unquoted names change the file names. Line
 *  ending conversion is off: with core.autocrlf, git warns about a new file's line endings, and gitleaks stops reading
 *  at the first thing git writes to its error output (see gitleaksScan). */
export const PINNED_GIT_CONFIG = Object.freeze([
    ["color.ui", "false"],
    ["color.diff", "false"],
    ["log.showRoot", "true"],
    ["diff.noprefix", "false"],
    ["diff.mnemonicPrefix", "false"],
    ["diff.relative", "false"],
    ["core.quotePath", "true"],
    ["log.showSignature", "false"],
    ["format.pretty", "medium"],
    ["log.date", "default"],
    ["log.abbrevCommit", "false"],
    ["log.decorate", "no"],
    ["core.autocrlf", "false"],
    ["core.safecrlf", "false"],
].map((pair) => Object.freeze(pair)));

/** The GIT_CONFIG_COUNT variables of the scan: core.attributesFile as the first pair, then PINNED_GIT_CONFIG. */
export function scanConfigEnv(attributesFile) {
    let env = configEnv({}, "core.attributesFile", attributesFile);
    for (const [key, value] of PINNED_GIT_CONFIG) env = { ...env, ...configEnv(env, key, value) };
    return env;
}

/** The variables of the environment the scan never passes on to git or a scanner: settings given with git -c (an alias
 *  or a hook sets them, and they win over GIT_CONFIG_COUNT), settings given as GIT_CONFIG_COUNT and its pairs, an
 *  external diff program, diff options, a source of attributes, and the repository, work tree and common folder a
 *  hook names (every git call of the scan names its folder with -C). The index and object variables are not in it:
 *  the scan sets them itself for its own copy of the index. */
const DROPPED_ENV = new Set(["GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_EXTERNAL_DIFF", "GIT_DIFF_OPTS", "GIT_ATTR_SOURCE",
    "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"]);
const DROPPED_ENV_RE = /^GIT_CONFIG_(KEY|VALUE)_\d+$/;

/** The environment of the scan: env without the variables of DROPPED_ENV, so nothing inherited changes what git shows,
 *  and with only the absolute entries of PATH (absolutePath), so no git or scanner put in a repository is run. */
export function scanEnv(env) {
    return Object.fromEntries(Object.entries(absolutePath(env ?? {})).filter(([name]) => !DROPPED_ENV.has(name) && !DROPPED_ENV_RE.test(name)));
}

/** The attributes the scan reads: every file is diffed as text, so a NUL byte near the start of a file does not make
 *  git show it as binary, with no line of it. */
export const SCAN_ATTRIBUTES = "* diff\n";
/** The names in the scan's private folder of the attributes file, the object folder and the index the attributes tree is
 *  built with. */
const ATTR_FILE = "attributes", ATTR_OBJECTS = "objects", ATTR_INDEX = "attributes-index";
const OBJECT_ID_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** One entry of GIT_ALTERNATE_OBJECT_DIRECTORIES: quoted when it holds a colon or starts with a quote, as git reads it. */
const alternateEntry = (path) => (/[:"\\]/.test(path) ? JSON.stringify(path) : path);

/** The tree whose only file is a .gitattributes of SCAN_ATTRIBUTES, written to a private object folder in out, never to
 *  the repository's: { tree, env } where env names the private folder with the repository's objects as an alternate,
 *  or { why }. */
function attributeTree(top, deps, out) {
    const real = String(deps.git(top, ["rev-parse", "--git-path", "objects"]) ?? "").trim();
    if (!real) return { why: "git could not name its object folder" };
    const objects = join(out, ATTR_OBJECTS);
    const file = join(out, ATTR_FILE);
    // A private folder that cannot be written to is an error the scan does not expect: main makes it exit 4.
    rmSync(objects, { recursive: true, force: true });
    mkdirSync(objects, { mode: 0o700 });
    writeFileSync(file, SCAN_ATTRIBUTES, { mode: 0o600 });
    const inherited = deps.env?.GIT_ALTERNATE_OBJECT_DIRECTORIES;
    const env = {
        GIT_OBJECT_DIRECTORY: objects,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: [alternateEntry(resolve(top, real)), ...(inherited ? [inherited] : [])].join(":"),
    };
    const index = { ...env, GIT_INDEX_FILE: join(out, ATTR_INDEX) };
    const blob = String(deps.git(top, ["hash-object", "-w", "--no-filters", file], env) ?? "").trim();
    const added = OBJECT_ID_RE.test(blob)
        && deps.git(top, ["update-index", "--add", "--cacheinfo", `100644,${blob},.gitattributes`], index) !== null;
    const tree = added ? String(deps.git(top, ["write-tree"], index) ?? "").trim() : "";
    rmSync(join(out, ATTR_INDEX), { force: true });
    if (!OBJECT_ID_RE.test(tree)) return { why: "git could not write the attributes of the scan to its private object folder" };
    return { tree, env };
}

/** Takes away what attributeGuard wrote to out. */
export function removeGuardFiles(out) {
    for (const name of [ATTR_OBJECTS, ATTR_FILE, ATTR_INDEX]) rmSync(join(out, name), { recursive: true, force: true });
}

/** The variables that keep the repository's attributes out of the secrets scan, { env }, or { why } it cannot be
 *  scanned. A .gitattributes file can mark a file binary or give it a textconv or filter driver, and git diff then
 *  shows gitleaks no line of it; a NUL byte near the start of a file makes git show it as binary too. On a git of
 *  ATTR_SOURCE_GIT or newer, GIT_ATTR_SOURCE names a tree whose only file is a .gitattributes of SCAN_ATTRIBUTES, so no
 *  .gitattributes of the repository is read and every file is diffed as text; the tree is written to a private object
 *  folder in out, so the repository's objects are never written. core.attributesFile is set to /dev/null, and
 *  PINNED_GIT_CONFIG follows it (scanConfigEnv). An older git
 *  reads every .gitattributes file, so one of them that sets a hiding attribute means not checked, and it is given
 *  SCAN_ATTRIBUTES as its core.attributesFile, which a .gitattributes would override. $GIT_DIR/info/attributes is read
 *  whatever the source, so one that sets a hiding attribute means not checked on every git. Last, git is asked which
 *  core.attributesFile the scan reads; any other than the one set means not checked. */
export function attributeGuard(top, deps, out) {
    const version = gitVersionOf(deps.git(top, ["version"]));
    const fromTree = readsAttrSource(version);
    const info = String(deps.git(top, ["rev-parse", "--git-path", "info/attributes"]) ?? "").trim();
    if (!info) return { why: "git could not name its info/attributes file" };
    const read = deps.read ?? readText;
    const hiding = hidesContent(read(resolve(top, info))) ? [info] : [];
    if (!fromTree) {
        // Every .gitattributes file git can read: tracked, new or ignored. One that cannot be read counts as hiding.
        const all = zList(deps.git(top, ["ls-files", "-z", "--cached", "--others"]));
        if (all === null) return { why: "git could not list the .gitattributes files" };
        const named = [...new Set(all.filter((path) => path.split("/").at(-1) === ".gitattributes"))].sort();
        hiding.push(...named.filter((path) => { const text = read(join(top, path)); return text === null || hidesContent(text); }));
    }
    if (hiding.length) {
        const names = hiding.slice(0, REVIEW_CAP).join(", ") + (hiding.length > REVIEW_CAP ? `, and ${hiding.length - REVIEW_CAP} more` : "");
        const old = fromTree ? "" : `, and git ${version ? version.join(".") : "of unknown version"} cannot read the attributes from a `
            + `tree (${ATTR_SOURCE_GIT.join(".")} or newer can)`;
        const sets = hiding.length === 1 ? "sets" : "set";
        return { why: `${names} ${sets} -diff, !diff, diff=, binary, -text or filter=, which can hide file content from the scan${old}` };
    }
    let env;
    if (fromTree) {
        const built = attributeTree(top, deps, out);
        if (built.why) return built;
        env = { ...built.env, GIT_ATTR_SOURCE: built.tree, ...scanConfigEnv("/dev/null") };
    } else {
        writeFileSync(join(out, ATTR_FILE), SCAN_ATTRIBUTES, { mode: 0o600 });
        env = scanConfigEnv(join(out, ATTR_FILE));
    }
    const used = String(deps.git(top, ["config", "--get", "core.attributesFile"], env) ?? "").replace(/\n$/, "");
    if (used !== env.GIT_CONFIG_VALUE_0) {
        return { why: "git reads another core.attributesFile than the scan sets, which can hide file content from the scan" };
    }
    return { env };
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

/** The osv-scanner argument for one lockfile: requirements files of another name need the parser named. go.sum is
 *  read through the go.mod beside it, which osv-scanner takes. */
export function osvLockfile(top, name) {
    if (name === "go.sum") return `--lockfile=${join(top, "go.mod")}`;
    if (REQUIREMENTS_RE.test(name) && name !== "requirements.txt") return `--lockfile=requirements.txt:${join(top, name)}`;
    return `--lockfile=${join(top, name)}`;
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

/** Runs a tool: { status, stdout, stderr, error }. */
function runTool(deps, program, args, cwd) {
    try {
        return deps.run(program, args, { cwd, env: deps.env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    } catch (e) {
        return { status: null, stdout: "", stderr: "", error: e };
    }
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

/** The text of a file, or null when it cannot be read. */
const readText = (path) => { try { return readFileSync(path, "utf8"); } catch { return null; } };

/** The names in a folder, or none when it cannot be read. */
const listNames = (dir) => { try { return readdirSync(dir); } catch { return []; } };

/** The output of git in top, or null when it failed. env: git's whole environment. */
function gitOutput(top, args, env) {
    const options = { encoding: "utf8", timeout: 60_000, maxBuffer: 256 * 1024 * 1024, env };
    const ran = spawnSync("git", ["-C", top, ...args], options);
    return ran.status === 0 ? ran.stdout : null;
}

/** The top folder of the repository cwd is in, or null. The variables that name another repository are left out. */
export function topOf(cwd) {
    const ran = spawnSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf8", timeout: 10_000, env: scanEnv(process.env) });
    return ran.status === 0 ? ran.stdout.trim() || null : null;
}

if (isMainModule(import.meta.url)) {
    const out = process.env[OUT_ENV];
    let cwd = null;
    try { cwd = process.cwd(); } catch { /* main reads the missing folder as an unexpected error */ }
    process.exitCode = main(process.argv.slice(2), {
        run: spawnSync, list: listNames, read: readText, env: process.env, out: out && existsSync(out) ? out : null,
        print: (line) => process.stdout.write(`${line}\n`), cwd, topOf,
    });
}
