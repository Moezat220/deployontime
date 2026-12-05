// What the review tests share: a sandbox repository, the real cli.mjs, journal readers, and the review command, a
// node script written here that follows a JSON plan named in FAKE_REVIEW and writes a good, bad or broken verdict
// file itself, as the queue brings no reviewer. Every fake review command must end with its test file.
import { after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cleanEnv, git as testGit, isolateProcess, makeRepo, tempDir, track, until } from "./testkit.mjs";

isolateProcess("review");
const { DEFAULTS } = await import("./settings.mjs");
const reviewRun = await import("./review-run.mjs");

export const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url)), NODE = process.execPath;
export const REVIEW_JOB = fileURLToPath(new URL("./review-run.mjs", import.meta.url));
export const WIDE_OPEN = { loadPerCore: 1000, minFreeMemPct: 0, minFreeDiskGB: 0, minBatteryPct: 0 };

// The fake review command. plan.write: absent for no file, "link", "fifo", "folder", "text" (plan.text as it is), or
// an object merged into a good pass verdict for DOTIME_REVIEW_COMMIT. plan.exit: its exit code; plan.hang: it writes
// its pid and waits until it is stopped; plan.waitFor: it writes its pid and goes on only once that file is there.
// "@COMMIT@" in plan.text stands for DOTIME_REVIEW_COMMIT. plan.plant: a summary it writes, read-only, into every
// summary folder it finds beside the verdict folder, whose names it logs; plan.lockDir: it leaves a folder that
// cannot be removed in the verdict folder; plan.killParent: the signal it sends to the review job that started it;
// plan.stdout: text it writes to its own stdout before it writes anything else.
export const FAKE_REVIEW = `const fs = require("node:fs"), path = require("node:path");
const planFile = process.env.FAKE_REVIEW;
const plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
const out = process.env.DOTIME_REVIEW_VERDICT;
if (plan.stdout) process.stdout.write(plan.stdout);
fs.appendFileSync(planFile + ".calls", JSON.stringify({
    argv: process.argv.slice(2), commit: process.env.DOTIME_REVIEW_COMMIT, base: process.env.DOTIME_REVIEW_BASE,
    verdict: out, cwd: process.cwd(),
    ...(plan.plant ? { beside: fs.readdirSync(path.dirname(path.dirname(out))) } : {}),
}) + "\\n");
const commit = process.env.DOTIME_REVIEW_COMMIT;
const good = (more) => JSON.stringify({ commit: process.env.DOTIME_REVIEW_COMMIT, verdict: "pass", findings: [], ...more });
const finish = () => {
    if (plan.write === "link") fs.symlinkSync(plan.target, out);
    else if (plan.write === "fifo") require("node:child_process").execFileSync("mkfifo", [out]);
    else if (plan.write === "folder") fs.mkdirSync(out);
    else if (plan.write === "text") fs.writeFileSync(out, plan.text.replaceAll("@COMMIT@", commit));
    else if (plan.write) fs.writeFileSync(out, good(plan.write));
    if (plan.plant) {
        const parent = path.dirname(path.dirname(out));
        for (const name of fs.readdirSync(parent).filter((n) => n.startsWith("summary-"))) {
            fs.writeFileSync(path.join(parent, name, "summary.json"), JSON.stringify(plan.plant).replaceAll("@COMMIT@", commit), { mode: 0o400 });
        }
    }
    if (plan.lockDir) {
        const locked = path.join(path.dirname(out), "locked");
        fs.mkdirSync(locked);
        fs.writeFileSync(path.join(locked, "kept.txt"), "kept");
        fs.chmodSync(locked, 0);
    }
    if (plan.killParent) process.kill(process.ppid, plan.killParent);
    if (plan.hang) { fs.writeFileSync(planFile + ".pid", String(process.pid)); setInterval(() => {}, 1000); }
    else process.exitCode = plan.exit ?? 0;
};
if (plan.waitFor) {
    fs.writeFileSync(planFile + ".pid", String(process.pid));
    const timer = setInterval(() => { if (fs.existsSync(plan.waitFor)) { clearInterval(timer); finish(); } }, 20);
} else finish();
`;
export const MARK = `require("node:fs").appendFileSync(require("node:path").join(__dirname, "calls"), process.argv[2] + "\\n");
`;
export const FAKE_GITLEAKS = `#!${NODE}
const fs = require("node:fs"), args = process.argv.slice(2);
if (args[0] === "version") { console.log("8.30.1"); process.exit(0); }
fs.writeFileSync(args.find((a) => a.startsWith("--report-path=")).slice(14), "[]");
`;

// Every fake must end with its test: one still running from this file's folders fails the file.
export const fakeDirs = [];
export const fakesLeft = () => {
    const ps = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" }).stdout ?? "";
    return ps.split("\n").filter((l) => fakeDirs.some((d) => l.includes(`${d}/`)));
};
after(async () => {
    try { await until(() => fakesLeft().length === 0, 5_000); } catch {
        const left = fakesLeft();
        for (const l of left) { try { process.kill(Number(l.trim().split(/\s+/)[0]), "SIGKILL"); } catch { /* already gone */ } }
        assert.fail(`fake review commands still running after the tests (now stopped):\n${left.join("\n")}`);
    }
});

/** A state folder, a repository "shop" and the fake review command, with plan as its first plan. config: more of
 *  config.json. files: the repository's first commit. */
export function sandbox({ plan = { write: {} }, config = {}, files } = {}) {
    const home = tempDir("review-home");
    writeFileSync(join(home, "config.json"), JSON.stringify({
        pollMs: 60, slots: DEFAULTS.slots, health: WIDE_OPEN, limits: { killGraceMs: 250 }, ...config,
    }));
    const repo = makeRepo(join(tempDir("review-repo"), "shop"), files);
    const fakes = tempDir("review-fake");
    fakeDirs.push(fakes);
    writeFileSync(join(fakes, "review.cjs"), FAKE_REVIEW);
    writeFileSync(join(fakes, "mark.cjs"), MARK);
    writeFileSync(join(fakes, "gitleaks"), FAKE_GITLEAKS);
    chmodSync(join(fakes, "gitleaks"), 0o755);
    const planFile = join(fakes, "plan.json");
    writeFileSync(planFile, JSON.stringify(plan));
    const PATH = [fakes, dirname(NODE), "/usr/bin", "/bin"].join(":");
    const box = { home, repo, fakes, planFile, env: cleanEnv(home, { PATH, FAKE_REVIEW: planFile }) };
    box.command = [NODE, join(fakes, "review.cjs")];
    return box;
}
export const setPlan = (box, plan) => writeFileSync(box.planFile, JSON.stringify(plan));
export const calls = (box) => {
    try { return readFileSync(`${box.planFile}.calls`, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
};
/** Runs the CLI. A run still going after limitMs is stopped and ends with code null. */
export function cli(box, args, { limitMs = 20_000, env = box.env, cwd = box.repo } = {}) {
    const child = track(spawn(NODE, [CLI, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] }));
    const seen = { stdout: "", stderr: "", child };
    child.stdout.on("data", (t) => { seen.stdout += t; });
    child.stderr.on("data", (t) => { seen.stderr += t; });
    const stop = () => { seen.stderr += `\n(test: still running after ${limitMs} ms, stopped)`; child.kill("SIGKILL"); };
    const limit = setTimeout(stop, limitMs);
    seen.done = new Promise((resolve) => child.on("close", (code) => { clearTimeout(limit); resolve({ code, ...seen }); }));
    return seen;
}
export const review = (box, more = [], options) => cli(box, ["review", ...more, "--", ...box.command], options).done;
export const readText = (file) => { try { return readFileSync(file, "utf8"); } catch { return ""; } };
export const journal = (box) => readText(join(box.home, "journal.jsonl")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
export const head = (box) => testGit(box.repo, "rev-parse", "HEAD").trim();
export const verdictFolders = (box) => { try { return readdirSync(join(box.home, "review")); } catch { return []; } };
export const newCommit = (box, text) => {
    writeFileSync(join(box.repo, "notes.txt"), text);
    testGit(box.repo, "commit", "-q", "-am", text.trim());
    return head(box);
};

// ---- release ----

/** A box whose repository holds a dotime.release.json with a build, a deploy and the review step. */
export function releaseBox(plan, review = {}) {
    const box = sandbox({ plan });
    const mark = (word) => [NODE, join(box.fakes, "mark.cjs"), word];
    const raw = { build: mark("build"), deploy: mark("deploy"), review: { command: box.command, ...review } };
    writeFileSync(join(box.repo, "dotime.release.json"), JSON.stringify(raw));
    testGit(box.repo, "add", "dotime.release.json");
    testGit(box.repo, "commit", "-q", "-m", "config");
    return box;
}

/** Starts the review job itself, as review.mjs would: { out, summary, expected } are the folders and the commit. */
export const reviewJob = (box, { out = tempDir("review-job-out"), summary = join(tempDir("review-job-summary"), "summary"), expected } = {}) =>
    spawnSync(NODE, [REVIEW_JOB, "--fail-on=high", "--", ...box.command], {
        cwd: box.repo, encoding: "utf8",
        env: { ...box.env, [reviewRun.OUT_ENV]: out, [reviewRun.SUMMARY_ENV]: summary, ...(expected ? { [reviewRun.HEAD_ENV]: expected } : {}) },
    });
