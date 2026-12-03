// How the security scan runs git and the scanners: the environment they get, with nothing inherited that changes what
// git shows and the git settings pinned that gitleaks depends on, and the calls that start them.
import { spawnSync } from "node:child_process";
import { absolutePath } from "./git.mjs";

export const versionIn = (text) => String(text ?? "").match(/\d+\.\d+\.\d+[\w.+-]*/)?.[0] ?? null;
export const missing = (ran) => ran.error?.code === "ENOENT";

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

/** Runs a tool: { status, stdout, stderr, error }. */
export function runTool(deps, program, args, cwd) {
    try {
        return deps.run(program, args, { cwd, env: deps.env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    } catch (e) {
        return { status: null, stdout: "", stderr: "", error: e };
    }
}

/** The output of git in top, or null when it failed. env: git's whole environment. */
export function gitOutput(top, args, env) {
    const options = { encoding: "utf8", timeout: 60_000, maxBuffer: 256 * 1024 * 1024, env };
    const ran = spawnSync("git", ["-C", top, ...args], options);
    return ran.status === 0 ? ran.stdout : null;
}

/** The top folder of the repository cwd is in, or null. The variables that name another repository are left out. */
export function topOf(cwd) {
    const ran = spawnSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf8", timeout: 10_000, env: scanEnv(process.env) });
    return ran.status === 0 ? ran.stdout.trim() || null : null;
}
