// Git settings that could hide a key: core.attributesFile given with git -c, color and log settings, hostile values
// of the pinned settings, and the global config.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git as testGit, makeRepo, tempDir } from "./testkit.mjs";
import { diffReadingGitleaks, fakeKey, FOUR_WANT, fourKeysRepo, gitleaksOnPath, realOnly, realScan } from "./security-scan.testkit.mjs";

const { PINNED_GIT_CONFIG, scanConfigEnv, SUMMARY_FILE } = await import("./security-scan.mjs");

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
