// --base and --full: which history is scanned, and when the dependencies are skipped because no lockfile or
// manifest changed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeKey, leak, scan, scopeOf } from "./security-scan.testkit.mjs";

const { historyLogOpts } = await import("./security-scan.mjs");

const npmAudits = (got) => got.calls.filter((c) => c.program === "npm" && c.args[0] === "audit");
const SKIP_LINE = "dependencies: skipped, no lockfile or manifest change since aaaaaaaa; run without --base for the full check";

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
