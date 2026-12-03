// Exit codes the tools' own output does not support, an error the scan did not expect, the reports' private
// folder, and the repository found for a folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, realpathSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { makeRepo, tempDir } from "./testkit.mjs";
import { fakeGit, fakeKey, fakePassword, fakeRun, leak, npmReport, registryWith, reportPath, scan } from "./security-scan.testkit.mjs";

const { CRASH_LINE, gitleaksArgs, main, runScan, scanEnv } = await import("./security-scan.mjs");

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
