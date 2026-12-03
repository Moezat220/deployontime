// The guard that keeps the repository's git attributes out of the secrets scan, so no attribute or driver hides a
// file's lines from it. Its own module because it writes a private object folder and decides alone what is not checked.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { scanConfigEnv } from "./security-scan-env.mjs";
import { readText, REVIEW_CAP, zList } from "./security-scan-files.mjs";

/** The first git that reads the attributes from the tree GIT_ATTR_SOURCE names, in place of the .gitattributes files of
 *  the working tree and the index. */
export const ATTR_SOURCE_GIT = Object.freeze([2, 42]);
/** The attributes that can hide a file's content from a diff (it is shown as binary or through a textconv driver) or
 *  run a filter driver on it, or undo the diff the scan sets (!diff). binary stands for -diff -merge -text. */
const HIDING_ATTR_RE = /^(-diff|!diff|diff=.*|binary|-text|filter=.*)$/;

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
