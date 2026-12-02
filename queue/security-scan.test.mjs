// Tests of the security scan with the tools replaced: run() stands in for spawnSync and answers as gitleaks, npm and
// osv-scanner would, so no real scanner is needed and nothing touches the network. Fake keys are built from parts at
// run time, so this file holds nothing that looks like a real key. The one test with the real gitleaks runs only when
// gitleaks is on PATH.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { git as testGit, isolateProcess, makeRepo, tempDir } from "./testkit.mjs";

isolateProcess("security-scan");
const {
    ATTR_SOURCE_GIT, changedFiles, chunkPaths, clearHiddenArgs, cleanText, configEnv, CRASH_LINE, cvssSeverity, gitleaksArgs, gitVersionOf, hidesContent,
    historyLogOpts, intentToAddArgs, lockfilesAt, main, NESTED_CAP, NEW_FILES_CHUNK,
    NPM_AUDIT_ARGS, osvLockfile, parseGitleaks, parseNpmAudit, parseOsv, PINNED_GIT_CONFIG, PRINT_CAP, REVIEW_CAP, reviewPath, runScan,
    scanConfigEnv, scanEnv, SUMMARY_FILE,
} = await import("./security-scan.mjs");

/** A fake key of the GitHub token shape, built at run time. */
const fakeKey = () => ["gh", "p_", "Ab1Cd2Ef3Gh4", "Ij5Kl6Mn7Op8", "Qr9St0UvWxYz"].join("");

/** One gitleaks finding as gitleaks 8 writes it, with the secret in every field that holds it. */
function leak(key, more = {}) {
    return {
        RuleID: "github-pat", Description: "GitHub token", StartLine: 3, EndLine: 3, StartColumn: 1, EndColumn: 40,
        Match: `token = "${key}"`, Secret: key, File: "config/settings.txt", SymlinkFile: "", Line: `token = "${key}"`,
        Commit: "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567", Entropy: 4.5, Author: "tester", Email: "tester@example.com",
        Date: "2001-01-01T00:00:00Z", Message: `add ${key}`, Tags: [], Fingerprint: `x:config/settings.txt:github-pat:${key}`, ...more,
    };
}

const reportPath = (args) => args.find((a) => a.startsWith("--report-path="))?.slice("--report-path=".length);
const scopeOf = (args) => (args.includes("--staged") ? "staged" : args.includes("--pre-commit") ? "unstaged" : "history");

/** A stand-in for spawnSync. tools: { gitleaks: { history, staged, unstaged, new, exit } | false, npm: { stdout, status }
 *  | false, osv: { stdout, status } | false }; false is a tool that is not installed. The unstaged scan reports the new
 *  findings too when it is given an index file, as the real one does for the files marked in it. Every call is kept in
 *  calls, with the index file it was given. gitleaks.stderr: { scope: text } it writes to its error output. */
function fakeRun(tools = {}) {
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
function npmReport(byPackage) {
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
const ATTR_BLOB = "08fca955a8cf201de3a0ca1cd00b57bacb10869d";
const ATTR_TREE = "9f0515cb24309ddda0619153669d937368f28b88";

/** A stand-in for git. files: { untracked, base, staged, unstaged, tracked }, each a list of paths or null for a git
 *  that failed; tracked defaults to every name asked for. index: what rev-parse --git-path index says, and add: false
 *  for a git add that fails. version: what git version says (2.50.1 by default); attrBlob, attrTree: what hash-object
 *  and write-tree say, updateIndex: false for an update-index that fails, objects: what rev-parse --git-path objects
 *  says, attributesFile: what git config --get core.attributesFile says (by default the value the scan set); and
 *  all: what ls-files --cached --others lists (untracked by default); flagged: what ls-files -v lists, as "S name" or
 *  "h name" entries (none by default); blobs: { "commit:file": text } for cat-file. Every
 *  call is kept in calls, and the variables it was given in envs. */
function fakeGit(files = {}, calls = [], envs = []) {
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
function scan(args, { names = [], tools, env = {}, files, read = () => null } = {}) {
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

test("scan: secrets found in the history and the staged changes give exit 1, with only ids, files, lines and commits", () => {
    const key = fakeKey();
    const got = scan([], { tools: { gitleaks: { history: [leak(key)], staged: [leak(key, { File: "new.txt", Commit: "" })] } } });
    assert.equal(got.exit, 1);
    assert.ok(got.lines.includes("secret: rule github-pat, file config/settings.txt, line 3, commit 0a1b2c3d"), got.lines.join("\n"));
    assert.ok(got.lines.includes("secret: rule github-pat, file new.txt, line 3, staged change"));
    assert.ok(got.lines.includes("security: dependencies: nothing to check, no lockfile at the top folder"));
    assert.equal(got.lines.at(-1), "security: result: exit 1; 2 secrets, 0 advisories at or above high");
    assert.deepEqual(got.summary.security, {
        secrets: 2, dependencies: { critical: 0, high: 0, moderate: 0, low: 0 }, notChecked: [], tools: { gitleaks: "8.30.1" },
        repoRules: false, failOn: "high",
    });
    const all = `${got.lines.join("\n")}\n${JSON.stringify(got.summary)}`;
    assert.equal(all.includes(key), false);
    assert.equal(all.includes("tester@example.com"), false);
    // The reports were removed once read; only the summary stays for the queue to read.
    assert.deepEqual(readdirSync(got.out), [SUMMARY_FILE]);
});

test("scan: gitleaks runs on the history, the staged and the unstaged changes, redacted, with gitleaks:allow ignored", () => {
    const got = scan([]);
    const scans = got.calls.filter((c) => c.program === "gitleaks" && c.args[0] === "git");
    assert.deepEqual(scans.map((c) => scopeOf(c.args)), ["history", "staged", "unstaged"]);
    for (const call of scans) {
        assert.ok(call.args.includes("--redact"), call.args.join(" "));
        assert.ok(call.args.includes("--ignore-gitleaks-allow"));
        assert.ok(call.args.includes("--report-format=json"));
        assert.ok(call.args.includes("--exit-code=0"));
        assert.equal(call.cwd, "/work/shop");
        // The report file was there before gitleaks ran, readable by this user only.
        assert.equal(call.mode, 0o600);
    }
    // Every commit of every branch, as gitleaks reads them by default, and merge commits against their first parent.
    assert.deepEqual(scans[0].args.filter((a) => a.startsWith("--log-opts")), ["--log-opts=--no-notes --full-history --all --diff-merges=first-parent"]);
    assert.equal(got.exit, 0);
    assert.equal(got.lines.at(-1), "security: result: exit 0; nothing found");
});

test("scan: --base limits the history scan to <base>..HEAD", () => {
    const base = "a".repeat(40);
    const got = scan([`--base=${base}`]);
    const history = got.calls.find((c) => c.program === "gitleaks" && scopeOf(c.args) === "history" && c.args[0] === "git");
    assert.ok(history.args.includes(`--log-opts=--no-notes --diff-merges=first-parent ${base}..HEAD`), history.args.join(" "));
    assert.equal(historyLogOpts(base), `--no-notes --diff-merges=first-parent ${base}..HEAD`);
    assert.match(got.lines[0], /commits aaaaaaaa\.\.HEAD, staged and unstaged changes and new files/);
    assert.deepEqual(gitleaksArgs("staged", "/r.json", base).filter((a) => a.startsWith("--log-opts")), []);
});

test("scan: rules from the repository are used and said so in one line", () => {
    const got = scan([], { names: [".gitleaks.toml", ".gitleaksignore", "src"], env: { GITLEAKS_CONFIG: "/elsewhere/rules.toml" } });
    assert.ok(got.lines.includes("security: secrets: rules from the repository are used: .gitleaks.toml, .gitleaksignore, GITLEAKS_CONFIG"));
    assert.equal(got.summary.security.repoRules, true);
    assert.equal(scan([]).lines.some((l) => l.includes("rules from the repository")), false);
});

test("scan: gitleaks missing, crashing or writing no readable report is not checked, exit 4", () => {
    const missing = scan([], { tools: { gitleaks: false } });
    assert.equal(missing.exit, 4);
    assert.ok(missing.lines.includes("security: secrets: not checked; gitleaks was not found on PATH"));
    assert.equal(missing.lines.at(-1), "security: result: exit 4; no findings, but not everything was checked; not checked: secrets");
    assert.deepEqual(missing.summary.security.notChecked, ["secrets"]);
    assert.deepEqual(missing.summary.security.tools, {});
    const crashed = scan([], { tools: { gitleaks: { exit: 2 } } });
    assert.equal(crashed.exit, 4);
    assert.ok(crashed.lines.includes("security: secrets: not checked; gitleaks ended with exit 2 on the history scan"));
    const unreadable = scan([], { tools: { gitleaks: { unreadable: "unstaged" } } });
    assert.equal(unreadable.exit, 4);
    assert.ok(unreadable.lines.includes("security: secrets: not checked; gitleaks gave no readable report on the unstaged scan"));
});

test("scan: findings and a check that could not run give exit 1, and both are printed", () => {
    const got = scan([], { names: ["package-lock.json"], tools: { gitleaks: { history: [leak(fakeKey())] }, npm: false } });
    assert.equal(got.exit, 1);
    assert.ok(got.lines.includes("security: dependencies: not checked; npm was not found on PATH"));
    assert.equal(got.lines.at(-1), "security: result: exit 1; 1 secret, 0 advisories at or above high; not checked: dependencies");
    assert.deepEqual(got.summary.security.notChecked, ["dependencies"]);
});

test("scan: npm audit reads the lockfile only, never installs and never runs a script", () => {
    const got = scan([], { names: ["package.json", "package-lock.json"], tools: { npm: { stdout: JSON.stringify(npmReport({})) } } });
    const audit = got.calls.filter((c) => c.program === "npm" && c.args[0] === "audit");
    assert.equal(audit.length, 1);
    assert.deepEqual(audit[0].args, ["audit", "--json", "--package-lock-only", "--ignore-scripts", "--no-update-notifier", "--offline=false",
        "--include=dev", "--include=optional", "--include=peer"]);
    assert.equal(got.calls.some((c) => c.program === "npm" && ["install", "ci", "i", "fix", "exec", "run"].some((w) => c.args.includes(w))), false);
    assert.equal(got.exit, 0);
    assert.ok(got.lines.includes("security: dependencies: npm audit 10.9.0 on package-lock.json; 0 advisories at or above high"));
    assert.deepEqual(got.summary.security.tools, { gitleaks: "8.30.1", npm: "10.9.0" });
});

test("scan: npm audit that cannot reach the registry is not checked, exit 4", () => {
    const stdout = JSON.stringify({
        message: "request to http://127.0.0.1:9/-/npm/v1/security/advisories/bulk failed, reason: connect ECONNREFUSED 127.0.0.1:9",
        error: { summary: "", detail: "" },
    });
    const got = scan([], { names: ["package-lock.json"], tools: { npm: { stdout, status: 1 } } });
    assert.equal(got.exit, 4);
    assert.ok(got.lines.includes("security: dependencies: not checked; npm audit: the registry could not be reached (ECONNREFUSED)"));
    assert.deepEqual(parseNpmAudit("npm error something", "package-lock.json"), { error: "no readable report" });
});

test("scan: advisories count at or above --fail-on; the ones below are named in the count only", () => {
    const stdout = JSON.stringify(npmReport({ "left-pkg": "critical", "mid-pkg": "moderate", "low-pkg": "low" }));
    const high = scan([], { names: ["package-lock.json"], tools: { npm: { stdout, status: 1 } } });
    assert.equal(high.exit, 1);
    assert.ok(high.lines.includes("advisory: GHSA-2222-wxqr-mpcv, package left-pkg, severity critical, file package-lock.json, tool npm audit"));
    assert.ok(high.lines.includes("security: dependencies: npm audit 10.9.0 on package-lock.json; 1 advisory at or above high, "
        + "2 below it not counted"), high.lines.join("\n"));
    assert.deepEqual(high.summary.security.dependencies, { critical: 1, high: 0, moderate: 1, low: 1 });
    const low = scan(["--fail-on=low"], { names: ["package-lock.json"], tools: { npm: { stdout, status: 1 } } });
    assert.equal(low.lines.at(-1), "security: result: exit 1; 0 secrets, 3 advisories at or above low");
    const quiet = JSON.stringify(npmReport({ "mid-pkg": "moderate" }));
    assert.equal(scan([], { names: ["package-lock.json"], tools: { npm: { stdout: quiet, status: 1 } } }).exit, 0);
});

test("scan: --offline starts no dependency tool, and a lockfile left unchecked is exit 4", () => {
    const got = scan(["--offline"], { names: ["package-lock.json", "Cargo.lock"], tools: { osv: {} } });
    assert.deepEqual([...new Set(got.calls.map((c) => c.program))], ["gitleaks"]);
    assert.ok(got.lines.includes("security: dependencies: not checked; --offline was given"));
    assert.equal(got.exit, 4);
    // With no lockfile there is nothing to leave unchecked.
    assert.equal(scan(["--offline"]).exit, 0);
});

test("scan: other lockfiles go to osv-scanner, which is not checked when it is not installed", () => {
    const names = ["Cargo.lock", "requirements-dev.txt", "go.sum", "go.mod", "README.md"];
    assert.deepEqual(lockfilesAt(names), { npm: null, osv: ["go.sum", "Cargo.lock", "requirements-dev.txt"] });
    assert.equal(osvLockfile("/work/shop", "requirements-dev.txt"), "--lockfile=requirements.txt:/work/shop/requirements-dev.txt");
    assert.equal(osvLockfile("/work/shop", "go.sum"), "--lockfile=/work/shop/go.mod");
    const missing = scan([], { names, tools: { osv: false } });
    assert.equal(missing.exit, 4);
    assert.ok(missing.lines.includes("security: dependencies: not checked; osv-scanner was not found on PATH, needed for go.sum, Cargo.lock, "
        + "requirements-dev.txt"));
    const report = {
        results: [{
            source: { path: "/work/shop/Cargo.lock", type: "lockfile" },
            packages: [{
                package: { name: "regex", version: "1.5.1", ecosystem: "crates.io" },
                vulnerabilities: [{ id: "GHSA-m5pq-gvj9-9vr8", database_specific: { severity: "HIGH" } }, { id: "RUSTSEC-2022-0013" }],
                groups: [{ ids: ["GHSA-m5pq-gvj9-9vr8", "RUSTSEC-2022-0013"] }],
            }],
        }],
    };
    const found = scan([], { names: ["Cargo.lock"], tools: { osv: { stdout: JSON.stringify(report), status: 1 } } });
    assert.equal(found.exit, 1);
    const call = found.calls.find((c) => c.program === "osv-scanner" && c.args[0] === "scan");
    assert.deepEqual(call.args, ["scan", "source", "--format=json", "--lockfile=/work/shop/Cargo.lock"]);
    assert.ok(found.lines.includes("advisory: GHSA-m5pq-gvj9-9vr8, package regex, severity high, file Cargo.lock, tool osv-scanner"));
    assert.equal(scan([], { names: ["Cargo.lock"], tools: { osv: { status: 127, stdout: "" } } }).exit, 4);
    const empty = scan([], { names: ["Cargo.lock"], tools: { osv: { status: 128, stdout: "" } } });
    assert.equal(empty.exit, 4);
    assert.ok(empty.lines.includes("security: dependencies: not checked; osv-scanner found no packages in Cargo.lock"), empty.lines.join("\n"));
});

test("parseOsv: max_severity is a CVSS score; without it the advisory's own severity, and unknown counts as high", () => {
    const pkg = (groups, vulnerabilities) => JSON.stringify({ results: [{ source: { path: "/x/yarn.lock" }, packages: [
        { package: { name: "pkg" }, vulnerabilities, groups },
    ] }] });
    assert.equal(parseOsv(pkg([{ ids: ["A"], max_severity: "9.8" }], [{ id: "A" }]))[0].severity, "critical");
    assert.equal(parseOsv(pkg([{ ids: ["A"] }], [{ id: "A", database_specific: { severity: "MODERATE" } }]))[0].severity, "moderate");
    assert.equal(parseOsv(pkg([{ ids: ["A"] }], [{ id: "A" }]))[0].severity, "unknown");
    assert.deepEqual([cvssSeverity("3.1"), cvssSeverity("5"), cvssSeverity("7.0"), cvssSeverity("")], ["low", "moderate", "high", "unknown"]);
    assert.equal(parseOsv("{"), null);
    const got = scan([], { names: ["yarn.lock"], tools: { osv: { stdout: pkg([{ ids: ["A"] }], [{ id: "A" }]), status: 1 } } });
    assert.equal(got.exit, 1);
    assert.equal(got.summary.security.dependencies.unknown, 1);
    assert.equal(scan(["--fail-on=critical"], { names: ["yarn.lock"], tools: { osv: { stdout: pkg([{ ids: ["A"] }], [{ id: "A" }]), status: 1 } } }).exit, 0);
});

test("scan: control characters are taken out of every printed value", () => {
    const bad = leak(fakeKey(), { RuleID: "rule\u0007\u001b[31mred", File: "a\u001b]0;title\u0007\nb‮.txt" });
    const got = scan([], { tools: { gitleaks: { history: [bad] } } });
    const line = got.lines.find((l) => l.startsWith("secret:"));
    assert.equal(line, "secret: rule rule[31mred, file a]0;titleb.txt, line 3, commit 0a1b2c3d");
    for (const l of got.lines) assert.doesNotMatch(l, /[\u0000-\u001f\u007f-\u009f‪-‮]/);
    assert.equal(cleanText("x".repeat(500)).length, 203);
});

test("scan: at most 20 findings are printed, then one line says how many more", () => {
    const key = fakeKey();
    const many = Array.from({ length: PRINT_CAP + 5 }, (_, i) => leak(key, { File: `f${i}.txt` }));
    const got = scan([], { tools: { gitleaks: { history: many } } });
    assert.equal(got.lines.filter((l) => l.startsWith("secret:")).length, PRINT_CAP);
    assert.ok(got.lines.includes("and 5 more"));
    assert.equal(got.summary.security.secrets, PRINT_CAP + 5);
});

test("parseGitleaks: keeps the rule, file, line and short commit only", () => {
    const [kept] = parseGitleaks(JSON.stringify([leak(fakeKey())]), "history");
    assert.deepEqual(kept, { check: "secrets", tool: "gitleaks", rule: "github-pat", file: "config/settings.txt", line: 3, commit: "0a1b2c3d" });
    assert.equal(parseGitleaks("{}", "history"), null);
});

const gitleaksOnPath = spawnSync("gitleaks", ["version"], { encoding: "utf8" }).status === 0;

// With REQUIRE_GITLEAKS=1, as two Linux CI jobs set it, a missing gitleaks fails these tests in place of skipping
// them: each is stopped with the message below, and the guard test fails with it too.
const gitleaksRequired = process.env.REQUIRE_GITLEAKS === "1";
const missingGitleaks = "REQUIRE_GITLEAKS is 1 but gitleaks is not on PATH";
const realOnly = gitleaksOnPath || !gitleaksRequired
    ? { skip: !gitleaksOnPath && "gitleaks is not on PATH" }
    : { signal: AbortSignal.abort(new Error(missingGitleaks)) };
if (gitleaksRequired) test("scan: gitleaks is on PATH, as REQUIRE_GITLEAKS=1 asks", () => assert.ok(gitleaksOnPath, missingGitleaks));
test("scan: the real gitleaks finds a committed key and one marked gitleaks:allow, and prints neither", realOnly, () => {
    const key = fakeKey();
    const repo = makeRepo(tempDir("scan-real"), { "notes.txt": "first\n" });
    writeFileSync(join(repo, "config.txt"), `token = "${key}"\n`);
    testGit(repo, "add", "config.txt");
    testGit(repo, "commit", "-q", "-m", "add config");
    writeFileSync(join(repo, "allowed.txt"), `other = "${key}" // gitleaks:allow\n`);
    testGit(repo, "add", "allowed.txt");
    const out = tempDir("scan-real-out");
    const lines = [];
    const exit = runScan([], {
        run: spawnSync, list: (dir) => readdirSync(dir), env: process.env, out, print: (l) => lines.push(l), cwd: repo, topOf: () => repo,
    });
    assert.equal(exit, 1, lines.join("\n"));
    assert.ok(lines.some((l) => /^secret: rule github-pat, file config\.txt, line 1, commit [0-9a-f]{8}$/.test(l)), lines.join("\n"));
    assert.ok(lines.includes("secret: rule github-pat, file allowed.txt, line 1, staged change"), lines.join("\n"));
    assert.equal(`${lines.join("\n")}${readFileSync(join(out, SUMMARY_FILE), "utf8")}`.includes(key), false);
});

const unstagedScan = (got) => got.calls.find((c) => c.program === "gitleaks" && scopeOf(c.args) === "unstaged");
const addCalls = (got) => got.gitCalls.map((args, i) => ({ args, env: got.gitEnvs[i] })).filter((c) => c.args.includes("add"));
const npmAudits = (got) => got.calls.filter((c) => c.program === "npm" && c.args[0] === "audit");
const SKIP_LINE = "dependencies: skipped, no lockfile or manifest change since aaaaaaaa; run without --base for the full check";

test("scan: new files are marked in a private copy of the index and covered by the unstaged scan, never gitleaks dir", () => {
    const key = fakeKey();
    const files = { untracked: ["notes/draft.txt", "-odd.txt", "*.txt", ":(glob)x"] };
    const got = scan([], { files, tools: { gitleaks: { new: [leak(key, { File: "notes/draft.txt", Commit: "" })] } } });
    assert.equal(got.exit, 1);
    const [add] = addCalls(got);
    assert.deepEqual(add.args, ["--literal-pathspecs", "add", "--intent-to-add", "--", ...files.untracked]);
    assert.deepEqual(add.args, intentToAddArgs(files.untracked));
    // git add and the unstaged scan get the same index file, in the private folder; the real index is never named.
    assert.equal(add.env.GIT_INDEX_FILE, join(got.out, "index"));
    const unstaged = unstagedScan(got);
    assert.equal(unstaged.indexFile, add.env.GIT_INDEX_FILE);
    for (const flag of ["--pre-commit", "--redact", "--ignore-gitleaks-allow", "--report-format=json", "--exit-code=0"]) {
        assert.ok(unstaged.args.includes(flag), flag);
    }
    // History and staged scans read the real index.
    for (const c of got.calls.filter((c) => c.program === "gitleaks" && c.args[0] === "git" && scopeOf(c.args) !== "unstaged")) {
        assert.equal(c.indexFile, null, c.args.join(" "));
    }
    assert.equal(got.calls.some((c) => c.program === "gitleaks" && c.args[0] === "dir"), false);
    assert.ok(got.lines.includes("secret: rule github-pat, file notes/draft.txt, line 3, new file"), got.lines.join("\n"));
    // The attribute check asks git first; the new files are listed next.
    assert.deepEqual(got.gitCalls.find((a) => a[0] === "ls-files"), ["ls-files", "--others", "--exclude-standard", "-z"]);
    assert.equal(`${got.lines.join("\n")}${JSON.stringify(got.summary)}`.includes(key), false);
    // The index copy and the reports were removed once read.
    assert.deepEqual(readdirSync(got.out), [SUMMARY_FILE]);
    // No new file: no copy, no git add, and the unstaged scan reads the real index.
    const none = scan([]);
    assert.deepEqual(addCalls(none), []);
    assert.equal(unstagedScan(none).indexFile, null);
    assert.equal(none.gitCalls.some((a) => a[0] === "rev-parse" && a.at(-1) === "index"), false);
});

test("scan: files marked skip-worktree or assume-unchanged are cleared in the private index copy the unstaged scan reads", () => {
    const key = fakeKey();
    const files = { flagged: ["S config/app.env", "h -odd.env"], unstaged: [] };
    const got = scan([], { files, tools: { gitleaks: { new: [leak(key, { File: "config/app.env", Commit: "" })] } } });
    assert.equal(got.exit, 1, got.lines.join("\n"));
    const calls = got.gitCalls.map((args, i) => ({ args, env: got.gitEnvs[i] }));
    const cleared = calls.filter((c) => c.args[0] === "update-index" && c.args[1].startsWith("--no-"));
    assert.deepEqual(cleared.map((c) => c.args), [
        ["update-index", "--no-skip-worktree", "--", "config/app.env", "-odd.env"],
        ["update-index", "--no-assume-unchanged", "--", "config/app.env", "-odd.env"],
    ]);
    assert.deepEqual(clearHiddenArgs("--no-skip-worktree", ["a"]), ["update-index", "--no-skip-worktree", "--", "a"]);
    // Only the copy is changed, and the unstaged scan reads that copy; the staged scan reads the real index.
    assert.deepEqual(cleared.map((c) => c.env.GIT_INDEX_FILE), [join(got.out, "index"), join(got.out, "index")]);
    assert.equal(unstagedScan(got).indexFile, cleared[0].env.GIT_INDEX_FILE);
    assert.equal(got.calls.find((c) => c.program === "gitleaks" && scopeOf(c.args) === "staged").indexFile, null);
    assert.ok(got.lines.includes("secret: rule github-pat, file config/app.env, line 3, unstaged change"), got.lines.join("\n"));
    // A hidden file is a changed file, so a lockfile hidden that way never lets --base skip the dependency check.
    assert.deepEqual(changedFiles("/w", null, { git: fakeGit({ unstaged: ["b.txt"] }) }, ["c.txt"], ["package-lock.json"]).files,
        ["b.txt", "c.txt", "package-lock.json"]);
    assert.deepEqual(readdirSync(got.out), [SUMMARY_FILE]);
    // A list git cannot give, or marks it cannot clear, is not checked.
    const unlisted = scan([], { files: { flagged: null } });
    assert.equal(unlisted.exit, 4);
    const unlistedLine = "security: secrets: not checked; git could not list the files marked skip-worktree or assume-unchanged";
    assert.ok(unlisted.lines.includes(unlistedLine), unlisted.lines.join("\n"));
    const stuck = scan([], { files: { flagged: ["S config/app.env"], updateIndex: false } });
    assert.equal(stuck.exit, 4);
    assert.ok(stuck.lines.some((l) => l.includes("git could not")), stuck.lines.join("\n"));
});

test("scan: a long list of new files goes to git add in groups, each name exactly once, all into the same copy", () => {
    const untracked = Array.from({ length: NEW_FILES_CHUNK.count * 2 + 7 }, (_, i) => `gen/file-${i}.txt`);
    const got = scan([], { files: { untracked } });
    const adds = addCalls(got);
    assert.equal(adds.length, 3);
    assert.deepEqual(adds.flatMap((c) => c.args.slice(c.args.indexOf("--") + 1)), untracked);
    assert.equal(new Set(adds.map((c) => c.env.GIT_INDEX_FILE)).size, 1);
    assert.equal(got.calls.filter((c) => c.program === "gitleaks" && scopeOf(c.args) === "unstaged").length, 1);
    assert.equal(got.exit, 0);
    const long = "d/".repeat(100);
    const byBytes = chunkPaths(["a", long, "b"], { count: 100, bytes: 150 });
    assert.deepEqual(byBytes, [["a"], [long], ["b"]]);
    for (const group of chunkPaths(untracked)) assert.ok(group.join(" ").length <= NEW_FILES_CHUNK.bytes);
});

test("scan: new files git cannot list, mark or name an index for are not checked, exit 4; a gitleaks failure too", () => {
    const unlisted = scan([], { files: { untracked: null } });
    assert.equal(unlisted.exit, 4);
    assert.ok(unlisted.lines.includes("security: secrets: not checked; git could not list the new files"));
    const unmarked = scan([], { files: { untracked: ["a.txt"], add: false } });
    assert.equal(unmarked.exit, 4);
    assert.ok(unmarked.lines.includes("security: secrets: not checked; git could not mark the new files for the scan"), unmarked.lines.join("\n"));
    assert.deepEqual(readdirSync(unmarked.out), [SUMMARY_FILE]);
    const unnamed = scan([], { files: { untracked: ["a.txt"], index: null } });
    assert.equal(unnamed.exit, 4);
    assert.ok(unnamed.lines.includes("security: secrets: not checked; git could not name its index for the new files scan"));
    const crashed = scan([], { files: { untracked: ["a.txt"] }, tools: { gitleaks: { unreadable: "unstaged" } } });
    assert.equal(crashed.exit, 4);
    assert.ok(crashed.lines.includes("security: secrets: not checked; gitleaks gave no readable report on the unstaged scan"));
    assert.deepEqual(readdirSync(crashed.out), [SUMMARY_FILE]);
});

test("scan: without --base it is the full check: the whole history and the lockfile, changed or not", () => {
    const got = scan([], { names: ["package-lock.json"] });
    const history = got.calls.find((c) => c.program === "gitleaks" && c.args[0] === "git" && scopeOf(c.args) === "history");
    assert.ok(history.args.includes(`--log-opts=${historyLogOpts()}`), history.args.join(" "));
    assert.equal(npmAudits(got).length, 1);
    assert.equal(got.gitCalls.some((a) => a.some((w) => w.endsWith("...HEAD"))), false);
    assert.equal(got.summary.security.skipped, undefined);
    assert.equal(got.exit, 0);
});

test("scan: --base with no lockfile or manifest change skips the dependencies, says so in one line and records it", () => {
    const base = "a".repeat(40);
    const files = { base: ["src/app.js"], staged: ["README.md"], unstaged: ["docs/a.md"], untracked: ["notes.txt"] };
    const got = scan([`--base=${base}`], { names: ["package.json", "package-lock.json"], files });
    assert.deepEqual(npmAudits(got), []);
    assert.equal(got.calls.some((c) => c.program === "npm"), false);
    assert.ok(got.lines.includes(SKIP_LINE), got.lines.join("\n"));
    assert.equal(got.exit, 0);
    assert.equal(got.lines.at(-1), "security: result: exit 0; nothing found; skipped: dependencies");
    assert.deepEqual(got.summary.security.skipped, ["dependencies"]);
    assert.deepEqual(got.summary.security.notChecked, []);
    assert.ok(got.gitCalls.some((a) => a.includes(`${base}...HEAD`)));
    // A skip does not hide findings: a secret still gives exit 1.
    const leaked = scan([`--base=${base}`], { names: ["package-lock.json"], files, tools: { gitleaks: { history: [leak(fakeKey())] } } });
    assert.equal(leaked.exit, 1);
    assert.ok(leaked.lines.includes(SKIP_LINE));
    assert.equal(leaked.lines.at(-1), "security: result: exit 1; 1 secret, 0 advisories at or above high; skipped: dependencies");
});

test("scan: --base never skips the dependencies when a top-level lockfile is not tracked by git", () => {
    const base = "a".repeat(40);
    const files = { base: ["src/app.js"], tracked: ["package.json"] };
    const got = scan([`--base=${base}`], { names: ["package.json", "package-lock.json"], files });
    assert.equal(npmAudits(got).length, 1);
    assert.equal(got.lines.includes(SKIP_LINE), false);
    assert.equal(got.summary.security.skipped, undefined);
    assert.doesNotMatch(got.lines.at(-1), /skipped/);
    const asked = got.gitCalls.find((a) => a[0] === "--literal-pathspecs" && a[1] === "ls-files");
    assert.deepEqual(asked, ["--literal-pathspecs", "ls-files", "-z", "--", "package-lock.json"]);
    // One untracked among the osv lockfiles is enough, and a git that cannot say runs the check too.
    const osv = scan([`--base=${base}`], { names: ["Cargo.lock", "yarn.lock"], files: { ...files, tracked: ["Cargo.lock"] }, tools: { osv: {} } });
    assert.equal(osv.calls.filter((c) => c.program === "osv-scanner" && c.args[0] === "scan").length, 1);
    const unknown = scan([`--base=${base}`], { names: ["package-lock.json"], files: { ...files, tracked: null } });
    assert.equal(npmAudits(unknown).length, 1);
    // Tracked and unchanged: skipped as before.
    assert.ok(scan([`--base=${base}`], { names: ["package-lock.json"], files: { base: ["src/app.js"] } }).lines.includes(SKIP_LINE));
});

test("scan: the result line says the dependencies were skipped only when they were", () => {
    const base = "a".repeat(40);
    const files = { base: ["src/app.js"] };
    assert.equal(scan([`--base=${base}`], { files }).lines.at(-1), "security: result: exit 0; nothing found");
    const noted = scan([`--base=${base}`], { names: ["package-lock.json"], files, tools: { gitleaks: false } });
    assert.equal(noted.lines.at(-1), "security: result: exit 4; no findings, but not everything was checked; not checked: secrets; skipped: dependencies");
});

test("scan: --base runs the dependencies when a lockfile or only its manifest changed, in the commits or the working tree", () => {
    const base = "a".repeat(40);
    const names = ["package.json", "package-lock.json", "Cargo.lock"];
    const cases = [
        { base: ["package.json"] }, { base: ["services/api/Cargo.toml"] }, { staged: ["package-lock.json"] },
        { unstaged: ["pyproject.toml"] }, { untracked: ["requirements-dev.txt"] }, { base: ["go.mod"] }, { base: ["Gemfile"] },
        { base: ["Pipfile"] }, { base: ["yarn.lock"] },
    ];
    for (const files of cases) {
        const got = scan([`--base=${base}`], { names, files, tools: { osv: {} } });
        assert.equal(npmAudits(got).length, 1, JSON.stringify(files));
        assert.equal(got.lines.includes(SKIP_LINE), false);
        assert.equal(got.summary.security.skipped, undefined);
    }
    // A change set git cannot give runs the check rather than skip it.
    assert.equal(npmAudits(scan([`--base=${base}`], { names, files: { base: null }, tools: { osv: {} } })).length, 1);
});

test("scan: --full with --base is the full check: the whole history and the dependencies", () => {
    const base = "a".repeat(40);
    const got = scan([`--base=${base}`, "--full"], { names: ["package-lock.json"], files: { base: ["src/app.js"] } });
    const history = got.calls.find((c) => c.program === "gitleaks" && c.args[0] === "git" && scopeOf(c.args) === "history");
    assert.ok(history.args.includes(`--log-opts=${historyLogOpts()}`), history.args.join(" "));
    assert.match(got.lines[0], /the whole history, staged and unstaged changes and new files/);
    assert.equal(npmAudits(got).length, 1);
    assert.equal(got.lines.some((l) => l.startsWith("dependencies: skipped")), false);
    assert.equal(got.summary.security.skipped, undefined);
});

test("scan: a review line names the changed files with a sign-in, payment, upload or secrets word, up to 10", () => {
    const base = "a".repeat(40);
    const files = { base: ["src/auth/guard.js", "README.md"], staged: ["web/sign-in.tsx"], untracked: ["api/upload_handler.py"] };
    const got = scan([`--base=${base}`], { files });
    assert.ok(got.lines.includes("review: 3 changed files touch sign-in, payment, upload or secrets code: api/upload_handler.py, "
        + "src/auth/guard.js, web/sign-in.tsx"), got.lines.join("\n"));
    assert.equal(got.summary.security.review, 3);
    assert.equal(got.exit, 0);
    const one = scan([], { files: { unstaged: ["lib/Billing.rb"] } });
    assert.ok(one.lines.includes("review: 1 changed file touches sign-in, payment, upload or secrets code: lib/Billing.rb"));
    const many = Array.from({ length: REVIEW_CAP + 3 }, (_, i) => `hooks/webhook-${String(i).padStart(2, "0")}.js`);
    const capped = scan([`--base=${base}`], { files: { base: many } }).lines.find((l) => l.startsWith("review:"));
    assert.equal(capped, `review: 13 changed files touch sign-in, payment, upload or secrets code: ${many.slice(0, REVIEW_CAP).join(", ")}, and 3 more`);
    // None: no line and nothing in the journal.
    const none = scan([`--base=${base}`], { files: { base: ["src/app.js"] } });
    assert.equal(none.lines.some((l) => l.startsWith("review:")), false);
    assert.equal(none.summary.security.review, undefined);
});

test("reviewPath: whole path parts split at / . _ -, any case, a plural s, and two parts joined", () => {
    const yes = [
        "src/auth/x.js", "Login.tsx", "web/sign-in/page.tsx", "log_in.py", "SignIn.vue", "app/session.go", "password-reset.md",
        "etc/passwd", "tokens.json", "OAuth/cb.ts", "jwt.rs", "crypto/aes.c", "secrets.yaml", "credentials.ts", "permissions.py",
        "roles.sql", "admin/index.html", "Payments/Card.ts", "billing.rb", "checkout.js", "stripe_client.py", "invoice.pdf.tmpl",
        "uploads/a.txt", "webhook.go",
    ];
    const no = ["author.txt", "README.md", "rolex.txt", "src/authority.js", "tokenizer.c", "uploader.js", "signal/in.txt", "a/sign/x/in"];
    for (const path of yes) assert.equal(reviewPath(path), true, path);
    for (const path of no) assert.equal(reviewPath(path), false, path);
});

test("scan: the review line never changes the exit code", () => {
    const files = { untracked: ["auth/keys.txt", "payment.js"] };
    assert.equal(scan([], { files }).exit, 0);
    assert.equal(scan([], { files, tools: { gitleaks: { history: [leak(fakeKey())] } } }).exit, 1);
    assert.equal(scan([], { files, tools: { gitleaks: false } }).exit, 4);
    assert.ok(scan([], { files }).lines.some((l) => l.startsWith("review: 2 changed files")));
});

/** A runScan in repo with the real git and tools. */
function realScan(repo, args = [], run = spawnSync, env = process.env) {
    const out = tempDir("scan-real-out");
    const lines = [];
    const exit = runScan(args, {
        run, list: (dir) => readdirSync(dir), env, out, print: (l) => lines.push(l), cwd: repo, topOf: () => repo,
    });
    return { exit, lines, out };
}

test("scan: with the real git, new files are marked in a copy of the index and the real index never changes", () => {
    const repo = makeRepo(tempDir("scan-new"), { ".gitignore": "local/\n", "notes.txt": "first\n" });
    mkdirSync(join(repo, "local"));
    writeFileSync(join(repo, "local", "env.txt"), "ignored\n");
    writeFileSync(join(repo, "fresh.txt"), "new\n");
    writeFileSync(join(repo, "-odd [1].txt"), "new\n");
    const index = join(repo, ".git", "index");
    const before = readFileSync(index);
    // The fake gitleaks looks at the index it is given, as the real one's git diff does.
    const seen = [];
    const fake = fakeRun({ gitleaks: { new: [leak(fakeKey(), { File: "fresh.txt", Commit: "" })] } });
    const run = (program, args, options) => {
        if (program === "gitleaks" && args.includes("--pre-commit")) {
            const diff = spawnSync("git", ["diff", "--name-only", "-z"], { cwd: repo, env: options.env, encoding: "utf8" });
            seen.push(...diff.stdout.split("\0").filter(Boolean));
        }
        return fake.run(program, args, options);
    };
    const got = realScan(repo, [], run);
    assert.deepEqual(seen.sort(), ["-odd [1].txt", "fresh.txt"]);
    assert.equal(got.exit, 1);
    assert.ok(got.lines.includes("secret: rule github-pat, file fresh.txt, line 3, new file"), got.lines.join("\n"));
    assert.deepEqual(readFileSync(index), before);
    assert.equal(testGit(repo, "status", "--porcelain", "-z"), "?? -odd [1].txt\0?? fresh.txt\0");
    assert.deepEqual(readdirSync(got.out), [SUMMARY_FILE]);
});

test("scan: with the real git, a key in a skip-worktree file and in an assume-unchanged file is found; the real index stays", () => {
    const key = fakeKey();
    const repo = makeRepo(tempDir("scan-hidden"), { "skipped.cfg": "token = none\n", "assumed.cfg": "token = none\n", "notes.txt": "first\n" });
    testGit(repo, "update-index", "--skip-worktree", "skipped.cfg");
    testGit(repo, "update-index", "--assume-unchanged", "assumed.cfg");
    for (const name of ["skipped.cfg", "assumed.cfg"]) writeFileSync(join(repo, name), `token = "${key}"\n`);
    assert.equal(testGit(repo, "diff"), "", "plain git diff shows neither edit");
    const index = join(repo, ".git", "index");
    const before = readFileSync(index), flags = testGit(repo, "ls-files", "-v");
    const got = realScan(repo, [], diffReadingGitleaks(repo, key));
    assert.equal(got.exit, 1, got.lines.join("\n"));
    const found = got.lines.filter((l) => l.startsWith("secret:")).sort();
    assert.deepEqual(found, [
        "secret: rule github-pat, file assumed.cfg, line 1, unstaged change", "secret: rule github-pat, file skipped.cfg, line 1, unstaged change",
    ]);
    assert.equal(got.lines.join("\n").includes(key), false);
    assert.deepEqual([readFileSync(index), testGit(repo, "ls-files", "-v")], [before, flags], "the real index and its marks never change");
    assert.equal(flags, "h assumed.cfg\nH notes.txt\nS skipped.cfg\n");
    assert.deepEqual(readdirSync(got.out), [SUMMARY_FILE]);
});

test("scan: the real gitleaks finds the key in a new file, not the one in an ignored file, and the index stays", realOnly, () => {
    const key = fakeKey();
    const repo = makeRepo(tempDir("scan-real-new"), { ".gitignore": "local/\n.env\n", "notes.txt": "first\n" });
    mkdirSync(join(repo, "local"));
    writeFileSync(join(repo, "local", "env.txt"), `token = "${key}"\n`);
    writeFileSync(join(repo, ".env"), `token = "${key}"\n`);
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src", "fresh.txt"), `token = "${key}"\n`);
    writeFileSync(join(repo, "plain.txt"), "nothing here\n");
    const index = join(repo, ".git", "index");
    const before = readFileSync(index);
    const got = realScan(repo);
    assert.equal(got.exit, 1, got.lines.join("\n"));
    assert.deepEqual(got.lines.filter((l) => l.startsWith("secret:")), ["secret: rule github-pat, file src/fresh.txt, line 1, new file"]);
    assert.equal(`${got.lines.join("\n")}${readFileSync(join(got.out, SUMMARY_FILE), "utf8")}`.includes(key), false);
    assert.deepEqual(readFileSync(index), before);
    assert.equal(testGit(repo, "status", "--porcelain"), "?? plain.txt\n?? src/\n");
});

test("scan: the real gitleaks finds a key added only while resolving a merge, in the full check and with --base", realOnly, () => {
    const key = fakeKey();
    const repo = makeRepo(tempDir("scan-real-merge"), { "app.txt": "first\n" });
    const base = testGit(repo, "rev-parse", "HEAD").trim();
    const main = testGit(repo, "rev-parse", "--abbrev-ref", "HEAD").trim();
    testGit(repo, "checkout", "-q", "-b", "side");
    writeFileSync(join(repo, "app.txt"), "side\n");
    testGit(repo, "commit", "-q", "-am", "side");
    testGit(repo, "checkout", "-q", main);
    writeFileSync(join(repo, "app.txt"), "main\n");
    testGit(repo, "commit", "-q", "-am", "main");
    spawnSync("git", ["merge", "-q", "side"], { cwd: repo, encoding: "utf8" });
    writeFileSync(join(repo, "app.txt"), `merged\ntoken = "${key}"\n`);
    testGit(repo, "add", "app.txt");
    testGit(repo, "commit", "-q", "-m", "merge side");
    const merge = testGit(repo, "rev-parse", "HEAD").trim().slice(0, 8);
    const want = [`secret: rule github-pat, file app.txt, line 2, commit ${merge}`];
    for (const args of [[], [`--base=${base}`]]) {
        const got = realScan(repo, args);
        assert.equal(got.exit, 1, `${args} ${got.lines.join("\n")}`);
        assert.deepEqual(got.lines.filter((l) => l.startsWith("secret:")), want, args.join(" "));
        assert.equal(got.lines.join("\n").includes(key), false);
    }
});

/** A repository whose .gitattributes, committed, marks every .cfg file -diff (or as given), with a key in a committed,
 *  a staged and a new .cfg file. Returns { repo, key }. */
function hiddenKeysRepo(name, attributes = "*.cfg -diff\n") {
    const key = fakeKey();
    const repo = makeRepo(tempDir(name), { ".gitattributes": attributes, "notes.txt": "first\n" });
    writeFileSync(join(repo, "committed.cfg"), `token = "${key}"\n`);
    testGit(repo, "add", "committed.cfg");
    testGit(repo, "commit", "-q", "-m", "add config");
    writeFileSync(join(repo, "staged.cfg"), `token = "${key}"\n`);
    testGit(repo, "add", "staged.cfg");
    writeFileSync(join(repo, "fresh.cfg"), `token = "${key}"\n`);
    return { repo, key };
}

/** A stand-in for gitleaks that reads what the real one reads: git log -p, git diff --staged and git diff, run by the
 *  real git with the variables the scan gives gitleaks, and reports a finding for each added line with the key. */
function diffReadingGitleaks(repo, key) {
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

const HIDDEN_WANT = [
    /^secret: rule github-pat, file committed\.cfg, line 1, commit [0-9a-f]{8}$/, /^secret: rule github-pat, file staged\.cfg, line 1, staged change$/,
    /^secret: rule github-pat, file fresh\.cfg, line 1, new file$/,
];

test("scan: a .gitattributes that marks files -diff or binary hides no key from the history, staged, unstaged or new scan", () => {
    for (const attributes of ["*.cfg -diff\n", "*.cfg binary\n", "[attr]quiet -diff\n*.cfg quiet\n"]) {
        const { repo, key } = hiddenKeysRepo("scan-attr", attributes);
        writeFileSync(join(repo, "notes.txt"), `first\nother = "${key}"\n`);
        // The way the bug showed: git itself prints the files as binary.
        assert.match(spawnSync("git", ["log", "-p"], { cwd: repo, encoding: "utf8" }).stdout, /Binary files/);
        const got = realScan(repo, [], diffReadingGitleaks(repo, key));
        assert.equal(got.exit, 1, got.lines.join("\n"));
        const found = got.lines.filter((l) => l.startsWith("secret:"));
        for (const want of HIDDEN_WANT) assert.ok(found.some((l) => want.test(l)), `${attributes} ${want}\n${got.lines.join("\n")}`);
        assert.ok(found.includes("secret: rule github-pat, file notes.txt, line 2, unstaged change"), got.lines.join("\n"));
        assert.equal(found.length, 4, got.lines.join("\n"));
        assert.equal(got.lines.join("\n").includes(key), false);
    }
});

test("scan: the real gitleaks finds committed, staged and new keys in .cfg files under *.cfg -diff", realOnly, () => {
    const { repo, key } = hiddenKeysRepo("scan-real-attr");
    const got = realScan(repo);
    assert.equal(got.exit, 1, got.lines.join("\n"));
    const found = got.lines.filter((l) => l.startsWith("secret:"));
    assert.equal(found.length, 3, got.lines.join("\n"));
    for (const want of HIDDEN_WANT) assert.ok(found.some((l) => want.test(l)), `${want}\n${got.lines.join("\n")}`);
    assert.equal(`${got.lines.join("\n")}${readFileSync(join(got.out, SUMMARY_FILE), "utf8")}`.includes(key), false);
});

test("scan: every gitleaks scan and git add read the attributes from a private tree that diffs every file as text", () => {
    const inherited = {
        GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "core.attributesFile", GIT_CONFIG_VALUE_0: "/elsewhere", GIT_CONFIG_KEY_1: "diff.x",
        GIT_CONFIG_VALUE_1: "y", GIT_CONFIG_PARAMETERS: "'core.attributesfile'='/elsewhere'", GIT_EXTERNAL_DIFF: "true",
        GIT_DIFF_OPTS: "--unified=0", GIT_ATTR_SOURCE: "HEAD", GIT_ALTERNATE_OBJECT_DIRECTORIES: "/shared/objects", KEEP_ME: "1",
    };
    const got = scan([], { files: { untracked: ["a.txt"] }, env: inherited });
    const [blob] = got.gitCalls.filter((a) => a[0] === "hash-object");
    assert.deepEqual(blob.slice(0, 3), ["hash-object", "-w", "--no-filters"]);
    assert.ok(blob[3].startsWith(got.out), blob[3]);
    assert.deepEqual(got.gitCalls.find((a) => a[0] === "update-index"), ["update-index", "--add", "--cacheinfo", `100644,${ATTR_BLOB},.gitattributes`]);
    const objects = join(got.out, "objects");
    const writes = got.gitEnvs.filter((e, i) => ["hash-object", "update-index", "write-tree"].includes(got.gitCalls[i][0]));
    for (const e of writes) assert.equal(e.GIT_OBJECT_DIRECTORY, objects);
    const want = {
        GIT_ATTR_SOURCE: ATTR_TREE, ...scanConfigEnv("/dev/null"),
        GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: "/work/shop/.git/objects:/shared/objects", KEEP_ME: "1",
    };
    const scans = got.calls.filter((c) => c.program === "gitleaks" && c.args[0] === "git");
    assert.equal(scans.length, 3);
    for (const c of scans) {
        for (const [name, value] of Object.entries(want)) assert.equal(c.env[name], value, `${scopeOf(c.args)} ${name}`);
        for (const name of ["GIT_CONFIG_PARAMETERS", "GIT_EXTERNAL_DIFF", "GIT_DIFF_OPTS"]) {
            assert.equal(name in c.env, false, `${scopeOf(c.args)} ${name}`);
        }
        // The only GIT_CONFIG_* pairs are the scan's own: none inherited is passed on.
        const pairs = Object.keys(c.env).filter((name) => name.startsWith("GIT_CONFIG_"));
        assert.deepEqual(pairs.sort(), Object.keys(scanConfigEnv("/dev/null")).sort(), scopeOf(c.args));
        assert.equal(pairs.some((name) => ["diff.x", "y", "/elsewhere"].includes(c.env[name])), false, scopeOf(c.args));
    }
    const [add] = addCalls(got);
    for (const [name, value] of Object.entries(want)) if (name !== "KEEP_ME") assert.equal(add.env[name], value, name);
    assert.equal(got.exit, 0);
    // What the scan wrote to its folder is gone once it ends.
    assert.deepEqual(readdirSync(got.out), [SUMMARY_FILE]);
    // A tree or a blob git cannot write is not checked, and so is an object folder it cannot name.
    for (const files of [{ attrTree: null }, { attrBlob: "" }, { updateIndex: false }, { objects: "" }]) {
        const none = scan([], { files });
        assert.equal(none.exit, 4, JSON.stringify(files));
        assert.match(none.lines[0], /^security: secrets: not checked; git could not (write the attributes of the scan|name its object folder)/);
        assert.equal(none.calls.some((c) => c.program === "gitleaks" && c.args[0] === "git"), false);
    }
    // A git that reads another core.attributesFile than the one the scan set is not checked.
    for (const attributesFile of ["/elsewhere\n", null]) {
        const other = scan([], { files: { attributesFile } });
        assert.equal(other.exit, 4);
        assert.ok(other.lines.includes("security: secrets: not checked; git reads another core.attributesFile than the scan sets, which can hide "
            + "file content from the scan"), other.lines.join("\n"));
    }
    assert.deepEqual(configEnv({}, "a.b", "c"), { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "a.b", GIT_CONFIG_VALUE_0: "c" });
    assert.deepEqual(scanEnv({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "k", GIT_CONFIG_VALUE_0: "v", PATH: "/bin" }), { PATH: "/bin" });
    assert.deepEqual(scanEnv({ GIT_DIR: "/r/.git", GIT_WORK_TREE: "/r", GIT_COMMON_DIR: "/r/.git", GIT_INDEX_FILE: "/r/i", PATH: "/bin" }),
        { GIT_INDEX_FILE: "/r/i", PATH: "/bin" }, "the repository a hook names is dropped; the scan sets its own index");
});

/** A repository with a committed .cfg file holding a key; a staged, a changed and a new .cfg file each with it too. */
function fourKeysRepo(name, prefix = "") {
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

const FOUR_WANT = [...HIDDEN_WANT, /^secret: rule github-pat, file notes\.txt, line 2, unstaged change$/];
/** FOUR_WANT for fourKeysRepo with a first line of a NUL byte: every key one line lower. */
const NUL_WANT = FOUR_WANT.map((want) => new RegExp(want.source.replace("line 2", "line 3").replace("line 1", "line 2")));

test("scan: a core.attributesFile given with git -c, as an alias or a hook does, hides no key; nor do inherited config pairs", () => {
    // The measured case: GIT_CONFIG_PARAMETERS wins over GIT_CONFIG_COUNT, and *.cfg -diff hid 3 of the 4 keys.
    const { repo, key } = fourKeysRepo("scan-git-c");
    const attrs = join(tempDir("scan-git-c-attrs"), "attributes");
    writeFileSync(attrs, "*.cfg -diff\n");
    const quoted = `'core.attributesfile'='${attrs}'`;
    assert.match(spawnSync("git", ["log", "-p"], { cwd: repo, env: { ...process.env, GIT_CONFIG_PARAMETERS: quoted }, encoding: "utf8" }).stdout,
        /Binary files/);
    for (const env of [
        { GIT_CONFIG_PARAMETERS: quoted },
        { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.attributesFile", GIT_CONFIG_VALUE_0: attrs },
        { GIT_ATTR_SOURCE: testGit(repo, "rev-parse", "HEAD").trim(), GIT_DIFF_OPTS: "--unified=0", GIT_EXTERNAL_DIFF: "true" },
    ]) {
        const got = realScan(repo, [], gitleaksOnPath ? spawnSync : diffReadingGitleaks(repo, key), { ...process.env, ...env });
        const found = got.lines.filter((l) => l.startsWith("secret:"));
        assert.equal(got.exit, 1, got.lines.join("\n"));
        assert.equal(found.length, 4, `${Object.keys(env)}\n${got.lines.join("\n")}`);
        for (const want of FOUR_WANT) assert.ok(found.some((l) => want.test(l)), `${want}\n${got.lines.join("\n")}`);
        assert.equal(got.lines.join("\n").includes(key), false);
    }
});

/** fourKeysRepo with one more key, in root.txt of the first commit. */
function fiveKeysRepo(name) {
    const key = fakeKey();
    const repo = makeRepo(tempDir(name), { "root.txt": `token = "${key}"\n` });
    writeFileSync(join(repo, "notes.txt"), "first\n");
    testGit(repo, "add", "notes.txt");
    testGit(repo, "commit", "-q", "-m", "notes");
    writeFileSync(join(repo, "committed.cfg"), `token = "${key}"\n`);
    testGit(repo, "add", "committed.cfg");
    testGit(repo, "commit", "-q", "-m", "add config");
    writeFileSync(join(repo, "staged.cfg"), `token = "${key}"\n`);
    testGit(repo, "add", "staged.cfg");
    writeFileSync(join(repo, "fresh.cfg"), `token = "${key}"\n`);
    writeFileSync(join(repo, "notes.txt"), `first\nother = "${key}"\n`);
    return { repo, key, root: testGit(repo, "rev-list", "--max-parents=0", "HEAD").trim().slice(0, 8) };
}

/** The secret lines of the scan of a fiveKeysRepo: exit 1, each of its five keys found once, and no key printed. */
function assertFiveKeys(got, { key, root }, what) {
    const found = got.lines.filter((l) => l.startsWith("secret:"));
    const text = `${what}\n${got.lines.join("\n")}`;
    assert.equal(got.exit, 1, text);
    assert.equal(found.length, 5, text);
    for (const want of [new RegExp(`^secret: rule github-pat, file root\\.txt, line 1, commit ${root}$`), ...FOUR_WANT]) {
        assert.ok(found.some((l) => want.test(l)), `${want} ${text}`);
    }
    assert.equal(`${got.lines.join("\n")}${readFileSync(join(got.out, SUMMARY_FILE), "utf8")}`.includes(key), false, what);
}

test("scan: the real gitleaks finds every key with color.ui or color.diff always, in the repository's or the global config",
    realOnly, () => {
        // The measured case: gitleaks gives git no --no-color, and with colour on it found none of the keys, exit 0.
        for (const [where, setting] of [["repo", "color.ui"], ["repo", "color.diff"], ["global", "color.ui"], ["global", "color.diff"]]) {
            const made = fiveKeysRepo(`scan-color-${where}`);
            let env = process.env;
            if (where === "repo") {
                testGit(made.repo, "config", setting, "always");
            } else {
                const global = join(tempDir("scan-color-global"), "gitconfig");
                writeFileSync(global, `[${setting.split(".")[0]}]\n\t${setting.split(".")[1]} = always\n`);
                env = { ...process.env, GIT_CONFIG_GLOBAL: global };
            }
            const shown = spawnSync("git", ["log", "-p"], { cwd: made.repo, env, encoding: "utf8" }).stdout;
            assert.match(shown, /\x1b\[/, `${where} ${setting}: git colours its log`);
            assertFiveKeys(realScan(made.repo, [], spawnSync, env), made, `${where} ${setting}`);
        }
    });

test("scan: the real gitleaks finds a key of the first commit with log.showRoot false", realOnly, () => {
    const made = fiveKeysRepo("scan-show-root");
    testGit(made.repo, "config", "log.showRoot", "false");
    const shown = spawnSync("git", ["log", "-p", "--format=%h"], { cwd: made.repo, encoding: "utf8" }).stdout;
    assert.equal(shown.includes("root.txt"), false, "git shows no diff for the first commit");
    assertFiveKeys(realScan(made.repo), made, "log.showRoot false");
});

/** A value for each setting of PINNED_GIT_CONFIG that changes what git log or git diff shows gitleaks. */
const HOSTILE_GIT_CONFIG = {
    "color.ui": "always", "color.diff": "always", "log.showRoot": "false", "diff.noprefix": "true", "diff.mnemonicPrefix": "true",
    "diff.relative": "true", "core.quotePath": "false", "log.showSignature": "true", "format.pretty": "oneline", "log.date": "relative",
    "log.abbrevCommit": "true", "log.decorate": "full", "core.autocrlf": "true", "core.safecrlf": "true",
};

test("scan: no pinned git setting, set to a hostile value in the repository's config, hides a key or loses its commit", realOnly, () => {
    assert.deepEqual(PINNED_GIT_CONFIG.map(([key]) => key).sort(), Object.keys(HOSTILE_GIT_CONFIG).sort());
    for (const [setting, value] of Object.entries(HOSTILE_GIT_CONFIG)) {
        const made = fiveKeysRepo("scan-pinned");
        testGit(made.repo, "config", setting, value);
        assertFiveKeys(realScan(made.repo), made, `${setting}=${value}`);
    }
});

test("scanConfigEnv: core.attributesFile first, then every pinned setting, each as one GIT_CONFIG pair", () => {
    const env = scanConfigEnv("/dev/null");
    assert.equal(env.GIT_CONFIG_COUNT, String(PINNED_GIT_CONFIG.length + 1));
    assert.equal(env.GIT_CONFIG_KEY_0, "core.attributesFile");
    assert.equal(env.GIT_CONFIG_VALUE_0, "/dev/null");
    PINNED_GIT_CONFIG.forEach(([key, value], i) => {
        assert.equal(env[`GIT_CONFIG_KEY_${i + 1}`], key);
        assert.equal(env[`GIT_CONFIG_VALUE_${i + 1}`], value);
    });
    for (const [key, value] of [["color.ui", "false"], ["color.diff", "false"], ["log.showRoot", "true"]]) {
        assert.ok(PINNED_GIT_CONFIG.some(([k, v]) => k === key && v === value), key);
    }
});

/** The names of the files under a folder, at any depth. */
const filesUnder = (dir) => readdirSync(dir, { recursive: true }).filter((name) => statSync(join(dir, name)).isFile()).sort();

test("scan: a file with a NUL byte near its start is diffed as text: its key is found in the history, staged, unstaged and new "
    + "scans, and the repository's objects are never written", () => {
    const { repo, key } = fourKeysRepo("scan-nul", "\0\n");
    // The way the bug showed: git itself prints the files as binary.
    assert.match(spawnSync("git", ["log", "-p"], { cwd: repo, encoding: "utf8" }).stdout, /Binary files/);
    const objects = join(repo, ".git", "objects");
    const before = filesUnder(objects);
    const index = readFileSync(join(repo, ".git", "index"));
    const got = realScan(repo, [], gitleaksOnPath ? spawnSync : diffReadingGitleaks(repo, key));
    assert.equal(got.exit, 1, got.lines.join("\n"));
    const found = got.lines.filter((l) => l.startsWith("secret:"));
    for (const want of NUL_WANT) assert.ok(found.some((l) => want.test(l)), `${want}\n${got.lines.join("\n")}`);
    assert.equal(found.length, 4, got.lines.join("\n"));
    assert.equal(got.lines.join("\n").includes(key), false);
    assert.deepEqual(filesUnder(objects), before);
    assert.deepEqual(readFileSync(join(repo, ".git", "index")), index);
    assert.deepEqual(readdirSync(got.out), [SUMMARY_FILE]);
});

test("scan: on a git older than 2.42 every file is diffed as text through the scan's own core.attributesFile", () => {
    const { repo, key } = fourKeysRepo("scan-nul-old", "\0\n");
    const old = (top, args, env = null) => {
        if (args[0] === "version") return "git version 2.41.0\n";
        const ran = spawnSync("git", ["-C", top, ...args], { encoding: "utf8", env: { ...scanEnv(process.env), ...env } });
        return ran.status === 0 ? ran.stdout : null;
    };
    const out = tempDir("scan-nul-old-out");
    const lines = [];
    const run = (program, args, options) => {
        // An old git reads no GIT_ATTR_SOURCE: the scan must not give one.
        if (program === "gitleaks" && args[0] === "git") assert.equal(options.env.GIT_ATTR_SOURCE, undefined);
        return (gitleaksOnPath ? spawnSync : diffReadingGitleaks(repo, key))(program, args, options);
    };
    const exit = runScan([], {
        run, git: old, list: (dir) => readdirSync(dir), env: process.env, out, print: (l) => lines.push(l), cwd: repo, topOf: () => repo,
    });
    assert.equal(exit, 1, lines.join("\n"));
    const found = lines.filter((l) => l.startsWith("secret:"));
    for (const want of NUL_WANT) assert.ok(found.some((l) => want.test(l)), `${want}\n${lines.join("\n")}`);
    assert.equal(found.length, 4, lines.join("\n"));
    assert.deepEqual(readdirSync(out), [SUMMARY_FILE]);
});

test("scan: on a git older than 2.42 an ignored .gitattributes that hides content is not checked too", () => {
    const repo = makeRepo(tempDir("scan-old-ignored"), { ".gitignore": "local/\n", "notes.txt": "first\n" });
    mkdirSync(join(repo, "local"));
    writeFileSync(join(repo, "local", ".gitattributes"), "* -diff\n");
    const old = (top, args, env = null) => {
        if (args[0] === "version") return "git version 2.41.0\n";
        const ran = spawnSync("git", ["-C", top, ...args], { encoding: "utf8", env: { ...process.env, ...env } });
        return ran.status === 0 ? ran.stdout : null;
    };
    const lines = [];
    const exit = runScan([], {
        run: diffReadingGitleaks(repo, fakeKey()), git: old, list: (dir) => readdirSync(dir), env: process.env, out: tempDir("scan-old-ignored-out"),
        print: (l) => lines.push(l), cwd: repo, topOf: () => repo,
    });
    assert.equal(exit, 4, lines.join("\n"));
    assert.match(lines[0], /^security: secrets: not checked; local\/\.gitattributes sets -diff/);
});

test("scan: an info/attributes file that sets a hiding attribute is not checked, exit 4, on every git", () => {
    const read = (path) => (path === "/work/shop/.git/info/attributes" ? "# local\n*.cfg binary\n" : null);
    for (const version of ["git version 2.50.1\n", "git version 2.39.2\n"]) {
        const got = scan([], { read, files: { version } });
        assert.equal(got.exit, 4, got.lines.join("\n"));
        const why = "security: secrets: not checked; .git/info/attributes sets -diff, !diff, diff=, binary, -text or filter=, which can hide file content";
        assert.ok(got.lines[0].startsWith(why), got.lines[0]);
        assert.equal(got.calls.some((c) => c.program === "gitleaks" && c.args[0] === "git"), false);
    }
    // A real info/attributes file is read where git says it is.
    const repo = makeRepo(tempDir("scan-info-attr"));
    writeFileSync(join(repo, ".git", "info", "attributes"), "*.cfg -diff\n");
    const got = realScan(repo, [], diffReadingGitleaks(repo, fakeKey()));
    assert.equal(got.exit, 4, got.lines.join("\n"));
    assert.match(got.lines[0], /info\/attributes sets -diff/);
});

test("scan: a git older than 2.42 with a .gitattributes that hides content is not checked, exit 4, in one line", () => {
    assert.deepEqual(ATTR_SOURCE_GIT, [2, 42]);
    const texts = { "/work/shop/.gitattributes": "*.txt text eol=lf\n", "/work/shop/conf/.gitattributes": "\"my file.cfg\" -diff\n" };
    const read = (path) => texts[path] ?? null;
    const old = scan([], { read, files: { version: "git version 2.41.0\n", all: [".gitattributes", "conf/.gitattributes", "src/a.js"] } });
    assert.equal(old.exit, 4, old.lines.join("\n"));
    const why = "conf/.gitattributes sets -diff, !diff, diff=, binary, -text or filter=, which can hide file content from the scan, and git "
        + "2.41 cannot read the attributes from a tree (2.42 or newer can)";
    assert.deepEqual(old.lines.filter((l) => l.includes("not checked; ")), [`security: secrets: not checked; ${why}`]);
    assert.equal(old.calls.some((c) => c.program === "gitleaks" && c.args[0] === "git"), false);
    assert.deepEqual(old.gitCalls.find((a) => a[0] === "ls-files" && a.includes("--cached")), ["ls-files", "-z", "--cached", "--others"]);
    // The same files on a git that reads the attributes from a tree are scanned, and so are harmless ones on an old git, without
    // GIT_ATTR_SOURCE, which it would not read, but with no global attributes file.
    const now = scan([], { read, files: { version: "git version 2.42.0\n", all: [".gitattributes", "conf/.gitattributes"] } });
    assert.equal(now.exit, 0, now.lines.join("\n"));
    const plain = scan([], { read, files: { version: "git version 2.39.5\n", all: [".gitattributes"] } });
    assert.equal(plain.exit, 0, plain.lines.join("\n"));
    const env = plain.calls.find((c) => c.program === "gitleaks" && c.args[0] === "git").env;
    assert.equal(env.GIT_ATTR_SOURCE, undefined);
    assert.equal(env.GIT_CONFIG_KEY_0, "core.attributesFile");
    assert.equal(env.GIT_CONFIG_VALUE_0, join(plain.out, "attributes"));
    // An unreadable .gitattributes and a git with no version count as hiding and as old.
    const unread = scan([], { files: { version: "", all: ["x/.gitattributes"] } });
    assert.equal(unread.exit, 4);
    assert.match(unread.lines[0], /x\/\.gitattributes sets .*and git of unknown version cannot read/);
    assert.deepEqual(gitVersionOf("git version 2.50.1 (Apple Git-155)"), [2, 50]);
    assert.equal(gitVersionOf("not git"), null);
});

test("hidesContent: -diff, !diff, diff=, binary, -text and filter= hide, in patterns and macros; other attributes and comments do not", () => {
    for (const text of ["*.cfg -diff", "x !diff", "*.cfg diff=word", "a binary", "*.bin -text", "*.dat filter=lfs diff=lfs merge=lfs -text",
        "[attr]q binary", "\"a b.cfg\" -diff", "x text\n*.p  -diff  "]) assert.equal(hidesContent(text), true, text);
    for (const text of ["", "# *.cfg -diff", "*.txt text eol=lf", "*.sh diff", "*.c whitespace=trailing", "-diff", "\"-diff\" text"]) {
        assert.equal(hidesContent(text), false, text);
    }
});

test("scan: a clean filter set in .git/config never runs, on git add of the new files or on a gitleaks diff", () => {
    const marker = join(tempDir("scan-filter-mark"), "ran");
    const repo = makeRepo(tempDir("scan-filter"), { ".gitattributes": "*.cfg filter=spy\n", "a.cfg": "first\n" });
    testGit(repo, "config", "filter.spy.clean", `touch '${marker}'; cat`);
    testGit(repo, "config", "filter.spy.smudge", "cat");
    writeFileSync(join(repo, "a.cfg"), "changed\n");
    writeFileSync(join(repo, "fresh.cfg"), "new\n");
    const run = gitleaksOnPath ? spawnSync : diffReadingGitleaks(repo, fakeKey());
    const got = realScan(repo, [], run);
    assert.equal(got.exit, 0, got.lines.join("\n"));
    assert.equal(existsSync(marker), false);
    // The filter is real: git's own diff runs it.
    spawnSync("git", ["diff"], { cwd: repo, encoding: "utf8" });
    assert.equal(existsSync(marker), true);
});

test("scan: a key a merged branch brought in is counted once; different keys at the same place are each counted", () => {
    const key = fakeKey();
    const commits = ["1".repeat(40), "2".repeat(40)];
    const rows = commits.map((Commit) => leak(key, { Commit, File: "k.txt", StartLine: 2, EndLine: 2 }));
    const same = { [`${commits[0]}:k.txt`]: `x\ntoken = "${key}"\n`, [`${commits[1]}:k.txt`]: `y\ntoken = "${key}"\n` };
    const got = scan([], { files: { blobs: same }, tools: { gitleaks: { history: rows } } });
    assert.equal(got.exit, 1);
    assert.equal(got.summary.security.secrets, 1);
    assert.equal(got.lines.filter((l) => l.startsWith("secret:")).length, 1);
    assert.deepEqual(got.gitCalls.filter((a) => a[0] === "cat-file").map((a) => a.slice(0, 2)), [["cat-file", "blob"], ["cat-file", "blob"]]);
    assert.equal(JSON.stringify(got.summary).includes(key), false);
    const other = { ...same, [`${commits[1]}:k.txt`]: `y\ntoken = "${key.replace("Ab1", "Zz9")}"\n` };
    assert.equal(scan([], { files: { blobs: other }, tools: { gitleaks: { history: rows } } }).summary.security.secrets, 2);
    // A blob git cannot give keeps every finding, and one finding at a place never asks git.
    assert.equal(scan([], { tools: { gitleaks: { history: rows } } }).summary.security.secrets, 2);
    const single = scan([], { tools: { gitleaks: { history: [rows[0]] } } });
    assert.equal(single.gitCalls.some((a) => a[0] === "cat-file"), false);
    // Without identify, as for the staged and unstaged reports, nothing is merged.
    assert.equal(parseGitleaks(JSON.stringify(rows), "history").length, 2);
});

test("scan: the real gitleaks counts once a key that a merged branch added, which the first-parent merge shows again", realOnly, () => {
    const key = fakeKey();
    const repo = makeRepo(tempDir("scan-real-merge-once"), { "app.txt": "first\n" });
    const main = testGit(repo, "rev-parse", "--abbrev-ref", "HEAD").trim();
    testGit(repo, "checkout", "-q", "-b", "side");
    writeFileSync(join(repo, "k.txt"), `token = "${key}"\n`);
    testGit(repo, "add", "k.txt");
    testGit(repo, "commit", "-q", "-m", "side");
    const side = testGit(repo, "rev-parse", "HEAD").trim().slice(0, 8);
    testGit(repo, "checkout", "-q", main);
    writeFileSync(join(repo, "app.txt"), "main\n");
    testGit(repo, "commit", "-q", "-am", "main");
    testGit(repo, "merge", "-q", "--no-edit", "side");
    const merge = testGit(repo, "rev-parse", "HEAD").trim().slice(0, 8);
    const got = realScan(repo);
    assert.equal(got.exit, 1, got.lines.join("\n"));
    const found = got.lines.filter((l) => l.startsWith("secret:"));
    assert.equal(found.length, 1, got.lines.join("\n"));
    assert.match(found[0], new RegExp(`^secret: rule github-pat, file k\\.txt, line 1, commit (${side}|${merge})$`));
    assert.match(got.lines[0], /; 1 secret found$/);
});

test("scan: a nested repository git does not track is named, never added, and counted; the exit code stays", () => {
    const repo = makeRepo(tempDir("scan-nested"));
    for (const name of ["libs/one", "two"]) {
        mkdirSync(join(repo, name), { recursive: true });
        testGit(join(repo, name), "init", "-q");
        writeFileSync(join(repo, name, "a.txt"), `token = "${fakeKey()}"\n`);
    }
    writeFileSync(join(repo, "fresh.txt"), "new\n");
    const got = realScan(repo, [], gitleaksOnPath ? spawnSync : diffReadingGitleaks(repo, fakeKey()));
    assert.equal(got.exit, 0, got.lines.join("\n"));
    assert.deepEqual(got.lines.filter((l) => l.includes("nested")), [
        "secrets: not scanned: nested repository libs/one", "secrets: not scanned: nested repository two",
    ]);
    assert.equal(JSON.parse(readFileSync(join(got.out, SUMMARY_FILE), "utf8")).security.nestedRepos, 2);
    assert.equal(testGit(repo, "status", "--porcelain"), "?? fresh.txt\n?? libs/\n?? two/\n");
    // Only the files go to git add; many repositories are named up to NESTED_CAP, then counted.
    const many = Array.from({ length: NESTED_CAP + 2 }, (_, i) => `r${String(i).padStart(2, "0")}/`);
    const capped = scan([], { files: { untracked: ["a.txt", ...many] }, tools: { gitleaks: { history: [leak(fakeKey())] } } });
    assert.deepEqual(addCalls(capped).flatMap((c) => c.args.slice(c.args.indexOf("--") + 1)), ["a.txt"]);
    const named = capped.lines.filter((l) => l.startsWith("secrets: not scanned:"));
    assert.equal(named.length, NESTED_CAP + 1);
    assert.equal(named.at(-1), "secrets: not scanned: and 2 more nested repositories");
    assert.equal(capped.summary.security.nestedRepos, NESTED_CAP + 2);
    assert.equal(capped.exit, 1);
    assert.equal(scan([]).summary.security.nestedRepos, undefined);
});

/** A password shaped like an npm error code, built at run time, and a registry address with it. */
const fakePassword = () => ["E", "HUNTER", "2", "PASS", "99"].join("");
const registryWith = (password) => `http://${["user", password].join(":")}@127.0.0.1:9/`;

test("scan: npm's error names only a known code; a password in the registry address is never printed or saved", () => {
    const password = fakePassword();
    const url = registryWith(password);
    const reports = [
        [{ message: `request to ${url}-/npm/v1/security/advisories/bulk failed, reason: connect ECONNREFUSED 127.0.0.1:9`, error: {} }, "ECONNREFUSED"],
        [{ message: `request to ${url} failed: ${password}`, error: { summary: url, detail: password } }, null],
        [{ error: { code: "E401", summary: `Unable to authenticate at ${url}`, detail: "" } }, "E401"],
        [{ message: `${password} ${url}`, error: { code: password } }, null],
    ];
    for (const [stdout, code] of reports) {
        const got = scan([], { names: ["package-lock.json"], tools: { npm: { stdout: JSON.stringify(stdout), status: 1 } } });
        assert.equal(got.exit, 4);
        const why = code ? `the registry could not be reached (${code})` : "no audit report";
        assert.ok(got.lines.includes(`security: dependencies: not checked; npm audit: ${why}`), got.lines.join("\n"));
        assert.equal(`${got.lines.join("\n")}${JSON.stringify(got.summary)}`.includes(password), false);
    }
});

test("scan: an .npmrc that sets a registry and an osv-scanner.toml are named on a rules from the repository line", () => {
    const password = fakePassword();
    const npmrc = `; local\n@shop:registry=${registryWith(password)}\n`;
    const read = (path) => (path === "/work/shop/.npmrc" ? npmrc : null);
    const got = scan([], { names: ["package-lock.json", ".npmrc", "Cargo.lock", "osv-scanner.toml"], read, tools: { osv: {} } });
    assert.ok(got.lines.includes("security: dependencies: rules from the repository are used: .npmrc registry setting, osv-scanner.toml"),
        got.lines.join("\n"));
    assert.equal(got.summary.security.repoRules, true);
    assert.equal(`${got.lines.join("\n")}${JSON.stringify(got.summary)}`.includes(password), false);
    const plain = scan([], { names: ["package-lock.json", ".npmrc"], read: () => "save-exact=true\n" });
    assert.equal(plain.lines.some((l) => l.includes("rules from the repository")), false);
    assert.equal(plain.summary.security.repoRules, false);
    // Named only for the tool that reads it.
    const npmOnly = scan([], { names: ["package-lock.json", "osv-scanner.toml"] });
    assert.equal(npmOnly.lines.some((l) => l.includes("rules from the repository")), false);
});

const npmOnPath = spawnSync("npm", ["--version"], { encoding: "utf8" }).status === 0;
const realNpmOnly = { skip: !npmOnPath && "npm is not on PATH" };

/** A repository with one dev dependency in its lockfile and the given .npmrc, scanned with the real npm and a fake
 *  gitleaks. The registry is 127.0.0.1:9, where nothing listens, so nothing leaves the computer. */
function realNpmScan(npmrc) {
    const top = makeRepo(tempDir("scan-npm"), {
        "package.json": JSON.stringify({ name: "shop", version: "1.0.0", devDependencies: { "left-pad": "1.3.0" } }),
        "package-lock.json": JSON.stringify({
            name: "shop", version: "1.0.0", lockfileVersion: 3, requires: true,
            packages: {
                "": { name: "shop", version: "1.0.0", devDependencies: { "left-pad": "1.3.0" } },
                "node_modules/left-pad": { version: "1.3.0", resolved: "http://127.0.0.1:9/left-pad/-/left-pad-1.3.0.tgz", dev: true },
            },
        }),
        ".npmrc": npmrc,
    });
    const home = tempDir("scan-npm-home");
    writeFileSync(join(home, "npmrc"), "");
    const env = { ...process.env, npm_config_userconfig: join(home, "npmrc"), npm_config_cache: join(home, "cache"), npm_config_offline: "true" };
    const fake = fakeRun();
    const run = (program, args, options) => (program === "npm" ? spawnSync(program, args, options) : fake.run(program, args, options));
    const lines = [];
    const exit = runScan([], {
        run, list: (dir) => readdirSync(dir), env, out: tempDir("scan-npm-out"), print: (l) => lines.push(l), cwd: top, topOf: () => top,
    });
    return { exit, lines };
}

test("scan: npm offline=true in the repository's .npmrc and the environment is not read as clean: exit 4", realNpmOnly, () => {
    const got = realNpmScan("registry=http://127.0.0.1:9/\noffline=true\n");
    assert.equal(got.exit, 4, got.lines.join("\n"));
    assert.ok(got.lines.includes("security: dependencies: not checked; npm audit: the registry could not be reached (ECONNREFUSED)"), got.lines.join("\n"));
    assert.ok(got.lines.includes("security: dependencies: rules from the repository are used: .npmrc registry setting"));
});

test("scan: omit=dev in the .npmrc still audits the dev dependencies", realNpmOnly, () => {
    assert.deepEqual(NPM_AUDIT_ARGS.filter((a) => a.startsWith("--include=")), ["--include=dev", "--include=optional", "--include=peer"]);
    const got = realNpmScan("registry=http://127.0.0.1:9/\nomit=dev\n");
    // Without --include=dev npm sends nothing for a lockfile of dev dependencies only and says all is well.
    assert.equal(got.exit, 4, got.lines.join("\n"));
});

test("scan: a password in the .npmrc registry address is in no line, with the real npm", realNpmOnly, () => {
    const password = fakePassword();
    const got = realNpmScan(`registry=${registryWith(password)}\n`);
    assert.equal(got.exit, 4);
    assert.equal(got.lines.join("\n").includes(password), false);
});

test("main: an error the scan did not expect is exit 4 with a fixed line, and its text is never printed", () => {
    const password = fakePassword();
    const lines = [];
    const exit = main([], {
        run: fakeRun().run, git: fakeGit(), list: () => { throw new Error(`cannot read ${registryWith(password)}`); }, env: {}, out: tempDir("scan-crash"),
        print: (l) => lines.push(l), cwd: "/work/shop", topOf: () => "/work/shop",
    });
    assert.equal(exit, 4);
    assert.deepEqual(lines, [CRASH_LINE]);
    assert.equal(main(["--fail-on=none"], { print: () => {} }), 2);
});

test("scan: without the queue's folder the reports go to a private folder of its own, removed afterwards", () => {
    const fake = fakeRun({ gitleaks: { history: [leak(fakeKey())] } });
    const lines = [];
    const exit = runScan([], { run: fake.run, git: fakeGit(), list: () => [], env: {}, out: null, print: (l) => lines.push(l), cwd: "/w", topOf: () => "/w" });
    assert.equal(exit, 1, lines.join("\n"));
    const reports = fake.calls.filter((c) => c.program === "gitleaks" && c.args[0] !== "version");
    assert.equal(reports.length, 3);
    for (const call of reports) {
        assert.equal(call.mode, 0o600);
        assert.equal(existsSync(join(reportPath(call.args), "..")), false);
    }
});

test("reviewPath: a capital letter starts a new part, so camelCase and PascalCase names match", () => {
    for (const path of ["src/authService.js", "web/PaymentForm.tsx", "OAuthClient.ts", "lib/userSessions.go", "api/fileUpload.ts", "SignInPage.tsx"]) {
        assert.equal(reviewPath(path), true, path);
    }
    for (const path of ["src/AuthorList.tsx", "tokenizerCore.c", "RolexWatch.ts", "uploaderQueue.js"]) assert.equal(reviewPath(path), false, path);
});

test("scan: gitleaks that logs an error yet exits 0 is not checked, exit 4; its error output is never printed", () => {
    // The measured case: when git writes anything to its error output, gitleaks 8.30.1 logs an error line, stops
    // reading and exits 0 with the report of what it read so far.
    const key = fakeKey();
    assert.ok(gitleaksArgs("history", "/tmp/r.json").includes("--log-level=error"));
    for (const scope of ["history", "staged", "unstaged"]) {
        const stderr = `2:00AM ERR [git] warning: in the working copy of 'a.txt' token = "${key}"\n2:00AM ERR error="stderr is not empty"\n`;
        const got = scan([], { tools: { gitleaks: { stderr: { [scope]: stderr } } } });
        assert.equal(got.exit, 4, got.lines.join("\n"));
        assert.ok(got.lines.includes(`security: secrets: not checked; gitleaks logged an error and stopped early on the ${scope} scan`),
            got.lines.join("\n"));
        assert.deepEqual(got.summary.security.notChecked, ["secrets"]);
        const text = `${got.lines.join("\n")}${JSON.stringify(got.summary)}`;
        assert.equal(text.includes(key), false, scope);
        assert.equal(text.includes("working copy"), false, scope);
    }
    // What the partial report holds is still a finding: exit 1, and the not checked line is printed too.
    const partial = scan([], { tools: { gitleaks: { history: [leak(key)], stderr: { history: "ERR stopped\n" } } } });
    assert.equal(partial.exit, 1, partial.lines.join("\n"));
    assert.equal(partial.lines.at(-1), "security: result: exit 1; 1 secret, 0 advisories at or above high; not checked: secrets");
    assert.equal(partial.lines.join("\n").includes(key), false);
    // Blank error output is no error.
    assert.equal(scan([], { tools: { gitleaks: { stderr: { history: "\n" } } } }).exit, 0);
});

test("scan: npm audit's report counts as read only when it is whole and npm ended with 0 or 1", () => {
    const whole = npmReport({ "left-pkg": "critical" });
    const notWhole = [
        { ...whole, metadata: {} },
        { ...whole, metadata: { vulnerabilities: { total: 2 } } },
        { ...whole, auditReportVersion: 1 },
    ];
    for (const report of notWhole) {
        const got = scan([], { names: ["package-lock.json"], tools: { npm: { stdout: JSON.stringify(report), status: 1 } } });
        assert.equal(got.exit, 4, got.lines.join("\n"));
        assert.ok(got.lines.includes("security: dependencies: not checked; npm audit: an incomplete audit report"), got.lines.join("\n"));
    }
    const clean = JSON.stringify(npmReport({}));
    const ended = scan([], { names: ["package-lock.json"], tools: { npm: { stdout: clean, status: 2 } } });
    assert.equal(ended.exit, 4);
    assert.ok(ended.lines.includes("security: dependencies: not checked; npm audit: ended with exit 2"), ended.lines.join("\n"));
    assert.equal(scan([], { names: ["package-lock.json"], tools: { npm: { stdout: clean, status: null } } }).exit, 4);
    assert.equal(scan([], { names: ["package-lock.json"], tools: { npm: { stdout: clean, status: 0 } } }).exit, 0);
    assert.equal(scan([], { names: ["package-lock.json"], tools: { npm: { stdout: JSON.stringify(whole), status: 1 } } }).exit, 1);
});

test("scan: osv-scanner whose exit code does not fit its report is not checked, exit 4", () => {
    const report = JSON.stringify({
        results: [{
            source: { path: "/work/shop/Cargo.lock" },
            packages: [{ package: { name: "regex" }, vulnerabilities: [{ id: "GHSA-m5pq-gvj9-9vr8" }], groups: [{ ids: ["GHSA-m5pq-gvj9-9vr8"] }] }],
        }],
    });
    const zero = scan([], { names: ["Cargo.lock"], tools: { osv: { stdout: report, status: 0 } } });
    assert.equal(zero.exit, 4, zero.lines.join("\n"));
    assert.ok(zero.lines.includes("security: dependencies: not checked; osv-scanner gave a report that does not match its exit 0"));
    const one = scan([], { names: ["Cargo.lock"], tools: { osv: { stdout: JSON.stringify({ results: [] }), status: 1 } } });
    assert.equal(one.exit, 4, one.lines.join("\n"));
    assert.ok(one.lines.includes("security: dependencies: not checked; osv-scanner gave a report that does not match its exit 1"));
    assert.equal(scan([], { names: ["Cargo.lock"], tools: { osv: { stdout: report, status: 1 } } }).exit, 1);
    assert.equal(scan([], { names: ["Cargo.lock"], tools: { osv: {} } }).exit, 0);
});

/** An environment whose global git config is the given text. */
function globalConfigEnv(name, text) {
    const file = join(tempDir(name), "gitconfig");
    writeFileSync(file, text);
    return { ...process.env, GIT_CONFIG_GLOBAL: file };
}

test("scan: the real gitleaks finds every key with core.autocrlf true in the global config", realOnly, () => {
    // The measured case: git warned that LF will be replaced by CRLF, gitleaks stopped there and the new file's key was
    // missed, exit 0.
    const env = globalConfigEnv("scan-autocrlf", "[core]\n\tautocrlf = true\n");
    const probe = makeRepo(tempDir("scan-autocrlf-probe"), { "notes.txt": "first\n" });
    writeFileSync(join(probe, "fresh.cfg"), "x = 1\n");
    testGit(probe, "add", "-N", "fresh.cfg");
    assert.match(spawnSync("git", ["diff"], { cwd: probe, env, encoding: "utf8" }).stderr, /LF will be replaced by CRLF/);
    const made = fiveKeysRepo("scan-autocrlf");
    assertFiveKeys(realScan(made.repo, [], spawnSync, env), made, "core.autocrlf true");
});

test("scan: the real gitleaks finds every committed key with a notes.displayRef that names no notes", realOnly, () => {
    // The measured case: git warned that the notes ref is invalid and the history scan read no commit, exit 0.
    const env = globalConfigEnv("scan-notes", "[notes]\n\tdisplayRef = refs/notes/none\n");
    const made = fiveKeysRepo("scan-notes");
    assert.match(spawnSync("git", ["log", "-1"], { cwd: made.repo, env, encoding: "utf8" }).stderr, /notes ref/);
    assertFiveKeys(realScan(made.repo, [], spawnSync, env), made, "notes.displayRef");
});

test("scan: the real gitleaks with a git that writes a warning no setting can turn off is not checked, exit 4", realOnly, () => {
    const key = fakeKey();
    const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
    const bin = tempDir("scan-git-warns");
    writeFileSync(join(bin, "git"), `#!/bin/sh\necho "warning: something odd near ${key}" >&2\nexec ${JSON.stringify(realGit)} "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);
    // A repository with no key: before, the scan said nothing found, exit 0.
    const repo = makeRepo(tempDir("scan-git-warns-repo"), { "notes.txt": "first\n" });
    writeFileSync(join(repo, "fresh.txt"), "second\n");
    const got = realScan(repo, [], spawnSync, { ...process.env, PATH: `${bin}:${process.env.PATH}` });
    const text = got.lines.join("\n");
    assert.equal(got.exit, 4, text);
    assert.ok(got.lines.includes("security: secrets: not checked; gitleaks logged an error and stopped early on the history scan"), text);
    assert.match(got.lines.at(-1), /; not checked: secrets$/);
    assert.equal(`${text}${readFileSync(join(got.out, SUMMARY_FILE), "utf8")}`.includes(key), false);
    assert.equal(text.includes("something odd"), false);
});

/** Runs code (an ES module body) in a child node whose folder holds an executable named git that writes a file when
 *  run, with "." first on PATH; gives { ran, out }: whether the planted program ran, and what the code printed. */
function withPlantedGit(code, folder = tempDir("planted")) {
    const marker = join(folder, "planted-ran.txt");
    writeFileSync(join(folder, "git"), `#!/bin/sh\necho ran > "${marker}"\nexit 0\n`);
    chmodSync(join(folder, "git"), 0o755);
    const ran = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
        cwd: folder, encoding: "utf8", env: { ...process.env, PATH: `.${delimiter}${process.env.PATH}` },
    });
    assert.equal(ran.status, 0, ran.stderr);
    return { ran: existsSync(marker), out: ran.stdout.trim() };
}

test("topOf: finds the repository of its folder, also with GIT_DIR and GIT_WORK_TREE naming another, and never runs a planted git", () => {
    const repo = realpathSync(makeRepo(tempDir("scan-top"), { "notes.txt": "one\n" }));
    const other = makeRepo(tempDir("scan-top-other"), { "notes.txt": "two\n" });
    const seen = withPlantedGit(`import { topOf } from ${JSON.stringify(new URL("./security-scan.mjs", import.meta.url).href)}; `
        + `process.env.GIT_DIR = ${JSON.stringify(join(other, ".git"))}; process.env.GIT_WORK_TREE = ${JSON.stringify(other)}; `
        + `console.log(topOf(process.cwd()));`, repo);
    assert.deepEqual(seen, { ran: false, out: repo });
    assert.equal(scanEnv({ PATH: [".", "/bin"].join(delimiter) }).PATH, "/bin");
});
