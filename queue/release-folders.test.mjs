// The folder and the commit each step of a release sees: --cwd of another repository or a linked worktree, a
// subfolder, and repository variables set for another one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cleanEnv, git as testGit, makeRepo, tempDir } from "./testkit.mjs";
import { cli, config, head, journal, NODE, read, releaseLog, WIDE_OPEN } from "./release.testkit.mjs";

const { DEFAULTS } = await import("./settings.mjs");
const { REPO_LOCATION_ENV } = await import("./git.mjs");
const { RELEASE_EXIT } = await import("./release.mjs");

// ---- the folder and the commit each step of a release sees ----

// A step that notes where it ran: the folder of its own file, the folder it was started in, and the top folder and
// the commit git names there. It is committed as scripts/where.cjs and named in the config by that relative path, so
// it also tells which repository's file a relative command found. As the fake gitleaks it notes every call. A step
// of the config also notes which of the variables that name a repository to git it was started with; the scan sets
// some of them itself for its own copies, so the fake gitleaks notes none.
const WHERE = `const fs = require("node:fs"), path = require("node:path"), { execFileSync } = require("node:child_process");
const quiet = { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] };
const git = (...args) => { try { return execFileSync("git", args, quiet).trim(); } catch { return null; } };
const tool = path.basename(process.argv[1]) === "gitleaks", args = process.argv.slice(2), file = process.env.STEPS_FILE;
const step = tool ? "gitleaks " + (args[0] === "version" ? "version" : args[1].split("=")[0]) : args[0];
const named = tool ? null : ${JSON.stringify(REPO_LOCATION_ENV)}.filter((name) => name in process.env);
const where = { step, script: __dirname, cwd: process.cwd(), named, top: git("rev-parse", "--show-toplevel"), head: git("rev-parse", "HEAD") };
fs.appendFileSync(file, JSON.stringify(where) + "\\n");
if (tool && args[0] === "version") console.log("8.30.1");
else if (tool) fs.writeFileSync(args.find((a) => a.startsWith("--report-path=")).slice(14), "[]");
if (step === "deploy" && fs.existsSync(file + ".deploy-fails")) process.exit(1);
`;
const whereStep = (step) => [NODE, "scripts/where.cjs", step];
const WHERE_CONFIG = {
    checks: [{ label: "tests", command: whereStep("tests") }, { label: "lint", command: whereStep("lint") }],
    build: whereStep("build"), deploy: whereStep("deploy"),
    verify: { command: whereStep("verify"), tries: 1, everySec: 1 }, rollback: whereStep("rollback"),
};
const SCANS = ["gitleaks version", "gitleaks --log-opts", "gitleaks --staged", "gitleaks --pre-commit"];
const UNTIL_DEPLOY = ["tests", "lint", ...SCANS, "build", "deploy"];

/** Two repositories that both hold scripts/where.cjs, "shop" with the release config and a folder sub, and "other"
 *  with a commit of its own, and a state folder with the noting gitleaks first on PATH. */
function folderBox() {
    const home = tempDir("release-home"), bin = tempDir("release-bin"), steps = join(tempDir("release-steps"), "steps.jsonl");
    writeFileSync(join(home, "config.json"), JSON.stringify({ pollMs: 60, slots: DEFAULTS.slots, health: WIDE_OPEN, limits: { killGraceMs: 250 } }));
    const files = { "scripts/where.cjs": WHERE, "sub/keep.txt": "kept\n" };
    const config = JSON.stringify(WHERE_CONFIG);
    const repo = makeRepo(join(tempDir("release-repo"), "shop"), { ...files, "notes.txt": "shop\n", "dotime.release.json": config });
    const other = makeRepo(join(tempDir("release-other"), "other"), { ...files, "notes.txt": "other\n" });
    writeFileSync(join(bin, "gitleaks"), `#!${NODE}\n${WHERE}`);
    chmodSync(join(bin, "gitleaks"), 0o755);
    const env = cleanEnv(home, { PATH: [bin, dirname(NODE), "/usr/bin", "/bin"].join(":"), STEPS_FILE: steps });
    const topOf = (dir) => testGit(dir, "rev-parse", "--show-toplevel").trim();
    return { home, repo, other: topOf(other), env, steps, top: topOf(repo), topOf };
}
/** What the steps noted, in order. The fake gitleaks is no file of a repository, so its own folder is left out. */
const noted = (box) => read(box.steps).split("\n").filter(Boolean).map((line) => JSON.parse(line))
    .map((row) => (row.step.startsWith("gitleaks") ? { ...row, script: null } : row));
/** What every step of a release must have noted: the released top folder and commit, that repository's own file, and
 *  none of the variables that name a repository. */
const stepsAt = (names, top, commit) => names.map((step) => ({
    step, script: step.startsWith("gitleaks") ? null : join(top, "scripts"), cwd: top, named: step.startsWith("gitleaks") ? null : [],
    top, head: commit,
}));

/** A release that passes, then one of a new commit whose deploy fails, both started with the same words in the folder
 *  cwd. Every step of both, the rollback and the verify after it too, must have noted the top folder of repo, the
 *  checkout that is released, and the commit released. Returns the two commits and what the steps noted. */
async function releaseTwice(box, words, { cwd, repo = box.repo }) {
    const top = box.topOf(repo), commitOf = () => testGit(repo, "rev-parse", "HEAD").trim();
    const first = commitOf();
    const ran = await cli(box, words, { cwd });
    assert.equal(ran.code, 0, ran.stderr);
    const steps = noted(box);
    assert.deepEqual(steps, stepsAt([...UNTIL_DEPLOY, "verify"], top, first));
    rmSync(box.steps);
    writeFileSync(join(repo, "notes.txt"), "second\n");
    testGit(repo, "commit", "-q", "-am", "second");
    const second = commitOf();
    writeFileSync(`${box.steps}.deploy-fails`, "");
    const back = await cli(box, words, { cwd });
    assert.equal(back.code, RELEASE_EXIT.rolledBack, back.stderr);
    assert.deepEqual(noted(box), stepsAt([...UNTIL_DEPLOY, "rollback", "verify"], top, second));
    return { first, second, steps: [...steps, ...noted(box)] };
}

test("release --cwd from a folder of another repository: every step runs at the released top folder, on its commit", async () => {
    const box = folderBox();
    assert.notEqual(head(box), testGit(box.other, "rev-parse", "HEAD").trim());
    const { first, second, steps } = await releaseTwice(box, ["release", "--cwd", box.repo], { cwd: box.other });
    // The pass stamp of a check names the folder and the commit the check itself noted when it ran.
    const ranAt = steps.filter((row) => row.step === "tests").map((row) => [row.cwd, row.head, "ran", 0]);
    const stamped = journal(box).filter((row) => row.label === "shop: tests");
    assert.deepEqual(stamped.map((row) => [row.cwd, row.head, row.outcome, row.exit]), ranAt);
    assert.deepEqual(ranAt, [[box.top, first, "ran", 0], [box.top, second, "ran", 0]]);
    assert.equal((await cli(box, ["passed", "--match", "shop: tests", "--cwd", box.repo], { cwd: box.other })).code, 0);
    assert.equal((await cli(box, ["passed", "--match", "shop: tests"], { cwd: box.other })).code, 1, "no stamp for the other repository");
});

test("release from a folder below the top folder: the relative commands of the config run at the top folder", async () => {
    const box = folderBox();
    await releaseTwice(box, ["release"], { cwd: join(box.top, "sub") });
});

test("release --cwd of a linked worktree, from the main one at another commit: every step runs in the worktree", async () => {
    const box = folderBox();
    const wt = join(tempDir("release-wt"), "shop-wt");
    testGit(box.repo, "worktree", "add", "-q", "-b", "wt", wt);
    writeFileSync(join(wt, "notes.txt"), "in the worktree\n");
    testGit(wt, "commit", "-q", "-am", "worktree");
    assert.notEqual(testGit(wt, "rev-parse", "HEAD").trim(), head(box));
    await releaseTwice(box, ["release", "--cwd", wt], { cwd: box.repo, repo: wt });
});

test("release started with the variables that name a repository set for another one: every step's own git reads the released one", async () => {
    const box = folderBox(), elsewhere = join(box.other, ".git");
    const names = {
        GIT_DIR: elsewhere, GIT_WORK_TREE: box.other, GIT_INDEX_FILE: join(elsewhere, "index"), GIT_COMMON_DIR: elsewhere,
        GIT_OBJECT_DIRECTORY: join(elsewhere, "objects"), GIT_ALTERNATE_OBJECT_DIRECTORIES: join(elsewhere, "objects"),
    };
    assert.deepEqual(Object.keys(names).sort(), [...REPO_LOCATION_ENV].sort());
    Object.assign(box.env, names);
    await releaseTwice(box, ["release"], { cwd: box.repo });
    // Only a release takes them out: the job of a plain run gets the environment it was started with.
    rmSync(box.steps);
    const plain = await cli(box, ["run", "--label", "shop: where", "--", NODE, "scripts/where.cjs", "plain"]);
    assert.equal(plain.code, 0, plain.stderr);
    assert.deepEqual(noted(box).map((row) => [row.step, row.cwd, row.named]), [["plain", box.top, [...REPO_LOCATION_ENV]]]);
});

test("release --cwd of a folder in no repository, or of none at all: refused with exit 5 from inside a repository too, nothing run", async () => {
    const box = folderBox(), plain = tempDir("release-plain");
    for (const dir of [plain, join(plain, "gone")]) {
        const ran = await cli(box, ["release", "--cwd", dir]);
        assert.deepEqual([ran.code, ran.stdout], [RELEASE_EXIT.refused, ""]);
        assert.equal(ran.stderr, `dotime-queue: release: refused: exit 5; ${dir} is not in a git repository; nothing was deployed\n`);
        const dry = await cli(box, ["release", "--dry-run", "--cwd", dir]);
        assert.deepEqual([dry.code, dry.stdout], [2, ""]);
        assert.equal(dry.stderr, `dotime-queue: release: ${dir} is not in a git repository; dotime.release.json is read at its top folder\n`);
    }
    assert.deepEqual([noted(box), journal(box), releaseLog(box)], [[], [], []]);
});
