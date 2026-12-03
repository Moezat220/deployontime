// npm: its errors and the registry address never print a password, the repository's .npmrc is named, and with the
// real npm, offline and omit settings never pass as clean.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeRepo, tempDir } from "./testkit.mjs";
import { fakePassword, fakeRun, registryWith, scan } from "./security-scan.testkit.mjs";

const { NPM_AUDIT_ARGS, runScan } = await import("./security-scan.mjs");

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
