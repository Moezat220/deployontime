// What the security scan tests share: run() stands in for spawnSync and answers as git, gitleaks, npm and
// osv-scanner would, and scan() runs the scan on it; nothing touches the network. Fake keys are built from parts at
// run time, so these files hold nothing that looks like a real key.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git as testGit, isolateProcess, makeRepo, tempDir } from "./testkit.mjs";

isolateProcess("security-scan");
const { runScan, SUMMARY_FILE } = await import("./security-scan.mjs");

/** A fake key of the GitHub token shape, built at run time. */
export const fakeKey = () => ["gh", "p_", "Ab1Cd2Ef3Gh4", "Ij5Kl6Mn7Op8", "Qr9St0UvWxYz"].join("");

/** One gitleaks finding as gitleaks 8 writes it, with the secret in every field that holds it. */
export function leak(key, more = {}) {
    return {
        RuleID: "github-pat", Description: "GitHub token", StartLine: 3, EndLine: 3, StartColumn: 1, EndColumn: 40,
        Match: `token = "${key}"`, Secret: key, File: "config/settings.txt", SymlinkFile: "", Line: `token = "${key}"`,
        Commit: "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567", Entropy: 4.5, Author: "tester", Email: "tester@example.com",
        Date: "2001-01-01T00:00:00Z", Message: `add ${key}`, Tags: [], Fingerprint: `x:config/settings.txt:github-pat:${key}`, ...more,
    };
}

export const reportPath = (args) => args.find((a) => a.startsWith("--report-path="))?.slice("--report-path=".length);
export const scopeOf = (args) => (args.includes("--staged") ? "staged" : args.includes("--pre-commit") ? "unstaged" : "history");

/** A stand-in for spawnSync. tools: { gitleaks: { history, staged, unstaged, new, exit } | false, npm: { stdout, status }
 *  | false, osv: { stdout, status } | false }; false is a tool that is not installed. The unstaged scan reports the new
 *  findings too when it is given an index file, as the real one does for the files marked in it. Every call is kept in
 *  calls, with the index file it was given. gitleaks.stderr: { scope: text } it writes to its error output. */
export function fakeRun(tools = {}) {
    const calls = [];
    const gone = () => ({ status: null, stdout: "", stderr: "", error: Object.assign(new Error("not found"), { code: "ENOENT" }) });
    const run = (program, args, options) => {
        calls.push({ program, args, cwd: options.cwd, env: options.env });
        if (program === "gitleaks") {
            const g = tools.gitleaks ?? {};
            if (g === false) return gone();
            if (args[0] === "version") return { status: 0, stdout: "8.30.1\n", stderr: "" };
            const file = reportPath(args);
            calls.at(-1).mode = statSync(file).mode & 0o777;
            const scope = scopeOf(args);
            const indexFile = options.env?.GIT_INDEX_FILE ?? null;
            calls.at(-1).indexFile = indexFile;
            if (indexFile) calls.at(-1).indexMode = statSync(indexFile, { throwIfNoEntry: false })?.mode & 0o777;
            const rows = [...(g[scope] ?? []), ...(scope === "unstaged" && indexFile ? g.new ?? [] : [])];
            if (g.unreadable === scope) writeFileSync(file, "not json");
            else writeFileSync(file, JSON.stringify(rows));
            return { status: g.exit ?? 0, stdout: "", stderr: g.stderr?.[scope] ?? "" };
        }
        if (program === "npm") {
            if (tools.npm === false) return gone();
            if (args[0] === "--version") return { status: 0, stdout: "10.9.0\n", stderr: "" };
            const status = tools.npm && "status" in tools.npm ? tools.npm.status : 0;
            return { status, stdout: tools.npm?.stdout ?? JSON.stringify(npmReport({})), stderr: "" };
        }
        if (program === "osv-scanner") {
            if (tools.osv === false || tools.osv === undefined) return gone();
            if (args[0] === "--version") return { status: 0, stdout: "osv-scanner version: 2.7.1\n", stderr: "" };
            return { status: tools.osv.status ?? 0, stdout: tools.osv.stdout ?? JSON.stringify({ results: [] }), stderr: "" };
        }
        return gone();
    };
    return { run, calls };
}

/** An npm audit --json report (version 2) with one advisory per entry of byPackage: { name: severity }. */
export function npmReport(byPackage) {
    const vulnerabilities = Object.fromEntries(Object.entries(byPackage).map(([name, severity], i) => [name, {
        name, severity, isDirect: true, range: "<9.9.9", nodes: [`node_modules/${name}`], fixAvailable: true, effects: [],
        via: [{
            source: 1000 + i, name, dependency: name, title: "Prototype pollution", severity, range: "<9.9.9",
            url: `https://github.com/advisories/GHSA-${["2222", "3333", "4444", "5555", "6666"][i % 5]}-wxqr-mpcv`,
        }, "other-package"],
    }]));
    return { auditReportVersion: 2, vulnerabilities, metadata: { vulnerabilities: { total: Object.keys(vulnerabilities).length } } };
}

/** The blob of SCAN_ATTRIBUTES and the tree whose only file it is, as .gitattributes, in a SHA-1 repository. */
export const ATTR_BLOB = "08fca955a8cf201de3a0ca1cd00b57bacb10869d";
export const ATTR_TREE = "9f0515cb24309ddda0619153669d937368f28b88";

/** A stand-in for git. files: { untracked, base, staged, unstaged, tracked }, each a list of paths or null for a git
 *  that failed; tracked defaults to every name asked for. index: what rev-parse --git-path index says, and add: false
 *  for a git add that fails. version: what git version says (2.50.1 by default); attrBlob, attrTree: what hash-object
 *  and write-tree say, updateIndex: false for an update-index that fails, objects: what rev-parse --git-path objects
 *  says, attributesFile: what git config --get core.attributesFile says (by default the value the scan set); and
 *  all: what ls-files --cached --others lists (untracked by default); flagged: what ls-files -v lists, as "S name" or
 *  "h name" entries (none by default); blobs: { "commit:file": text } for cat-file. Every
 *  call is kept in calls, and the variables it was given in envs. */
export function fakeGit(files = {}, calls = [], envs = []) {
    return (top, args, env = null) => {
        calls.push(args);
        envs.push(env);
        if (args[0] === "version") return files.version === undefined ? "git version 2.50.1\n" : files.version;
        if (args[0] === "hash-object") return files.attrBlob === undefined ? `${ATTR_BLOB}\n` : files.attrBlob;
        if (args[0] === "update-index") return files.updateIndex === false ? null : "";
        if (args[0] === "write-tree") return files.attrTree === undefined ? `${ATTR_TREE}\n` : files.attrTree;
        if (args[0] === "config") return files.attributesFile === undefined ? `${env?.GIT_CONFIG_VALUE_0 ?? ""}\n` : files.attributesFile;
        if (args[0] === "cat-file") return files.blobs?.[args.at(-1)] ?? null;
        if (args[0] === "rev-parse" && args.at(-1) === "info/attributes") return ".git/info/attributes\n";
        if (args[0] === "rev-parse" && args.at(-1) === "objects") return files.objects === undefined ? ".git/objects\n" : files.objects;
        if (args[0] === "rev-parse") return files.index === undefined ? ".git/index\n" : files.index;
        if (args[0] === "ls-files" && args.includes("-v")) {
            const flagged = files.flagged === undefined ? [] : files.flagged;
            return flagged === null ? null : flagged.map((entry) => `${entry}\0`).join("");
        }
        if (args[0] === "ls-files" && args.includes("--cached")) {
            const all = files.all === undefined ? files.untracked ?? [] : files.all;
            return all === null ? null : all.map((path) => `${path}\0`).join("");
        }
        if (args.includes("add")) return files.add === false ? null : "";
        if (args[0] === "--literal-pathspecs" && args[1] === "ls-files") {
            const asked = args.slice(args.indexOf("--") + 1);
            const tracked = files.tracked === undefined ? asked : files.tracked;
            return tracked === null ? null : tracked.map((path) => `${path}\0`).join("");
        }
        const which = args[0] === "ls-files" ? "untracked" : args.some((a) => a.endsWith("...HEAD")) ? "base"
            : args.includes("--cached") ? "staged" : "unstaged";
        const list = files[which] === undefined ? [] : files[which];
        return list === null ? null : list.map((path) => `${path}\0`).join("");
    };
}

/** Runs the scan in a folder with the given names at its top. Returns { exit, lines, calls, gitCalls, summary }. */
export function scan(args, { names = [], tools, env = {}, files, read = () => null } = {}) {
    const out = tempDir("scan-out");
    const fake = fakeRun(tools);
    const gitCalls = [];
    const gitEnvs = [];
    const lines = [];
    const exit = runScan(args, {
        run: fake.run, git: fakeGit(files, gitCalls, gitEnvs), list: () => names, read, env, out, print: (line) => lines.push(line), cwd: "/work/shop",
        topOf: () => "/work/shop",
    });
    const file = join(out, SUMMARY_FILE);
    const summary = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
    return { exit, lines, calls: fake.calls, gitCalls, gitEnvs, summary, out };
}

export const gitleaksOnPath = spawnSync("gitleaks", ["version"], { encoding: "utf8" }).status === 0;

// With REQUIRE_GITLEAKS=1, as two Linux CI jobs set it, a missing gitleaks fails these tests in place of skipping
// them: each is stopped with the message below, and the guard test fails with it too.
export const gitleaksRequired = process.env.REQUIRE_GITLEAKS === "1";
export const missingGitleaks = "REQUIRE_GITLEAKS is 1 but gitleaks is not on PATH";
export const realOnly = gitleaksOnPath || !gitleaksRequired
    ? { skip: !gitleaksOnPath && "gitleaks is not on PATH" }
    : { signal: AbortSignal.abort(new Error(missingGitleaks)) };

export const addCalls = (got) => got.gitCalls.map((args, i) => ({ args, env: got.gitEnvs[i] })).filter((c) => c.args.includes("add"));

/** A runScan in repo with the real git and tools. */
export function realScan(repo, args = [], run = spawnSync, env = process.env) {
    const out = tempDir("scan-real-out");
    const lines = [];
    const exit = runScan(args, {
        run, list: (dir) => readdirSync(dir), env, out, print: (l) => lines.push(l), cwd: repo, topOf: () => repo,
    });
    return { exit, lines, out };
}

/** A stand-in for gitleaks that reads what the real one reads: git log -p, git diff --staged and git diff, run by the
 *  real git with the variables the scan gives gitleaks, and reports a finding for each added line with the key. */
export function diffReadingGitleaks(repo, key) {
    return (program, args, options) => {
        if (program !== "gitleaks") return { status: null, stdout: "", stderr: "", error: Object.assign(new Error("gone"), { code: "ENOENT" }) };
        if (args[0] === "version") return { status: 0, stdout: "8.30.1\n", stderr: "" };
        const scope = scopeOf(args);
        const what = scope === "history" ? ["log", "-p", "--all", "--format=commit %H"] : scope === "staged" ? ["diff", "--staged"] : ["diff"];
        const diff = spawnSync("git", what, { cwd: repo, env: options.env, encoding: "utf8" }).stdout;
        const rows = [];
        let file = null, commit = "", line = 0;
        for (const text of diff.split("\n")) {
            if (text.startsWith("commit ")) commit = text.slice(7);
            else if (text.startsWith("+++ b/")) file = text.slice(6);
            else if (/^@@ -\S+ \+(\d+)/.test(text)) line = Number(text.match(/^@@ -\S+ \+(\d+)/)[1]) - 1;
            else if (text.startsWith("+") || text.startsWith(" ")) {
                line += 1;
                if (text.startsWith("+") && text.includes(key)) rows.push(leak(key, { File: file, StartLine: line, EndLine: line, Commit: commit }));
            }
        }
        writeFileSync(reportPath(args), JSON.stringify(rows));
        return { status: 0, stdout: "", stderr: "" };
    };
}

export const HIDDEN_WANT = [
    /^secret: rule github-pat, file committed\.cfg, line 1, commit [0-9a-f]{8}$/, /^secret: rule github-pat, file staged\.cfg, line 1, staged change$/,
    /^secret: rule github-pat, file fresh\.cfg, line 1, new file$/,
];

/** A repository with a committed .cfg file holding a key; a staged, a changed and a new .cfg file each with it too. */
export function fourKeysRepo(name, prefix = "") {
    const key = fakeKey();
    const repo = makeRepo(tempDir(name), { "notes.txt": `${prefix}first\n` });
    writeFileSync(join(repo, "committed.cfg"), `${prefix}token = "${key}"\n`);
    testGit(repo, "add", "committed.cfg");
    testGit(repo, "commit", "-q", "-m", "add config");
    writeFileSync(join(repo, "staged.cfg"), `${prefix}token = "${key}"\n`);
    testGit(repo, "add", "staged.cfg");
    writeFileSync(join(repo, "fresh.cfg"), `${prefix}token = "${key}"\n`);
    writeFileSync(join(repo, "notes.txt"), `${prefix}first\nother = "${key}"\n`);
    return { repo, key };
}

export const FOUR_WANT = [...HIDDEN_WANT, /^secret: rule github-pat, file notes\.txt, line 2, unstaged change$/];

/** A password shaped like an npm error code, built at run time, and a registry address with it. */
export const fakePassword = () => ["E", "HUNTER", "2", "PASS", "99"].join("");
export const registryWith = (password) => `http://${["user", password].join(":")}@127.0.0.1:9/`;
