// Tests of the security scan with the tools replaced: what gitleaks, npm audit and osv-scanner find or fail at,
// and how the findings are counted and printed. The other topics have security-scan-*.test.mjs files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { fakeKey, leak, npmReport, scan, scopeOf } from "./security-scan.testkit.mjs";

const {
    cleanText, cvssSeverity, gitleaksArgs, historyLogOpts, lockfilesAt, osvLockfile, parseGitleaks, parseNpmAudit,
    parseOsv, PRINT_CAP, SUMMARY_FILE,
} = await import("./security-scan.mjs");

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
