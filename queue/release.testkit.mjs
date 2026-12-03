// What the release tests share. Nothing real is ever deployed: the target is a temp folder "live" whose deploy
// script writes the commit it was handed, whose rollback writes back the previous one, and whose verify reads it.
// flow() drives runRelease() with real deploy, verify and rollback processes and stand-ins for the checks, the
// security scan and the build; sandbox() and cli() run the real CLI with a fake gitleaks first on PATH.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cleanEnv, fakeGitleaks, git as testGit, isolateProcess, makeRepo, tempDir, track } from "./testkit.mjs";

isolateProcess("release-home");
const { DEFAULTS } = await import("./settings.mjs");
const { gitState, repoKey } = await import("./git.mjs");
const { parseReleaseConfig } = await import("./release.mjs");
const { readReleases } = await import("./release-log.mjs");
const { runDirect, runRelease } = await import("./release-job.mjs");

export const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url)), NODE = process.execPath;
export const WIDE_OPEN = { loadPerCore: 1000, minFreeMemPct: 0, minFreeDiskGB: 0, minBatteryPct: 0 };
export const fakeToken = () => ["tk", "Q7w", "E9r", "T1y", "U3i", "O5p"].join("_");
export const ID = "0123456789abcdef";

// The fake target. Each script appends what it did to live/calls; files in live/ steer it. current.txt is written under
// a temporary name and then renamed, so a test that sees it sees all of it.
export const DEPLOY = `const fs = require("node:fs"), path = require("node:path");
const live = __dirname, at = (f) => path.join(live, f);
const put = (f, text) => { fs.writeFileSync(at(f + ".part"), text); fs.renameSync(at(f + ".part"), at(f)); };
fs.appendFileSync(at("calls"), "deploy " + process.env.DOTIME_RELEASE_COMMIT + "\\n");
// The release job is the parent of the step relay, which is the deploy's own parent.
const job = () => Number(require("node:child_process").execFileSync("ps", ["-o", "ppid=", "-p", String(process.ppid)], { encoding: "utf8" }));
if (fs.existsSync(at("crash"))) process.kill(job(), "SIGKILL");
if (fs.existsSync(at("ignore-term"))) process.on("SIGTERM", () => fs.appendFileSync(at("calls"), "deploy got TERM\\n"));
if (fs.existsSync(at("deploy-hangs"))) setInterval(() => {}, 1000);
else {
    const go = () => {
        if (fs.existsSync(at("hold"))) return setTimeout(go, 50);
        if (fs.existsSync(at("deploy-fails"))) process.exit(1);
        put("current.txt", process.env.DOTIME_RELEASE_COMMIT);
    };
    go();
}
`;
export const ROLLBACK = `const fs = require("node:fs"), path = require("node:path");
const at = (f) => path.join(__dirname, f);
const put = (f, text) => { fs.writeFileSync(at(f + ".part"), text); fs.renameSync(at(f + ".part"), at(f)); };
fs.appendFileSync(at("calls"), "rollback " + process.env.DOTIME_PREVIOUS_RELEASE + "\\n");
if (!process.env.DOTIME_PREVIOUS_RELEASE || fs.existsSync(at("rollback-fails"))) process.exit(1);
put("current.txt", process.env.DOTIME_PREVIOUS_RELEASE);
`;
export const VERIFY = `const fs = require("node:fs"), path = require("node:path");
const at = (f) => path.join(__dirname, f), read = (f) => { try { return fs.readFileSync(at(f), "utf8").trim(); } catch { return ""; } };
fs.appendFileSync(at("calls"), "verify\\n");
if (fs.existsSync(at("verify-hangs"))) { setInterval(() => {}, 1000); return; }
const tries = read("calls").split("\\n").filter((l) => l === "verify").length;
const current = read("current.txt");
if (!current || read("bad.txt").split("\\n").includes(current)) process.exit(1);
process.exit(tries >= Number(read("pass-from") || 1) ? 0 : 1);
`;
export const MARK = `require("node:fs").appendFileSync(require("node:path").join(__dirname, "calls"), "check " + process.argv.slice(2).join(" ") + "\\n");
`;

export function liveTarget() {
    // Not named after a release: a command whose words name a build or a deploy is never skipped on a guessed kind.
    const live = tempDir("target-live");
    for (const [name, text] of [["deploy.cjs", DEPLOY], ["rollback.cjs", ROLLBACK], ["verify.cjs", VERIFY], ["mark.cjs", MARK]]) {
        writeFileSync(join(live, name), text);
    }
    return live;
}
export const calls = (live) => { try { return readFileSync(join(live, "calls"), "utf8").split("\n").filter(Boolean); } catch { return []; } };
export const current = (live) => { try { return readFileSync(join(live, "current.txt"), "utf8"); } catch { return null; } };
export const fullConfig = (live, more = {}) => ({
    checks: [{ label: "tests", command: [NODE, join(live, "mark.cjs"), "tests"] }],
    deploy: [NODE, join(live, "deploy.cjs")],
    verify: { command: [NODE, join(live, "verify.cjs")], tries: 3, everySec: 1 },
    rollback: [NODE, join(live, "rollback.cjs")],
    ...more,
});
export const config = (raw) => {
    const parsed = parseReleaseConfig(JSON.stringify(raw));
    assert.equal(parsed.error, undefined);
    return parsed.config;
};

// ---- the flow, with real deploy, verify and rollback processes ----

export function flow({ live, raw = fullConfig(live), previous = null, deployLimitMs = 60_000, over = {} }) {
    const repo = makeRepo(join(tempDir("release-flow"), "shop"));
    const top = testGit(repo, "rev-parse", "--show-toplevel").trim();
    const log = previous ? [{ v: 1, id: "fedcba9876543210", repo: top, event: "end", outcome: "released", commit: previous, verifyTries: 1 }] : [];
    const seen = { lines: [], log, notices: [], steps: [] };
    const deps = {
        say: (text) => seen.lines.push(text), now: Date.now, gitState,
        log: { rows: () => log, append: (row) => { log.push(row); return true; } },
        check: async (step) => { seen.steps.push(["check", step.label]); return 0; },
        build: async (step) => { seen.steps.push(["build", step.label]); return 0; },
        security: async () => { seen.steps.push(["security"]); return { exit: 0, summary: { secrets: 0 } }; },
        spawnStep: (argv, { env, limitMs }) => runDirect(argv, { cwd: top, env: { ...process.env, ...env }, limitMs, graceMs: 200 }),
        sleep: async () => {}, stopped: () => null, notify: (title, message) => seen.notices.push({ title, message }),
        ...over,
    };
    const plan = { top, commit: gitState(top).head, id: ID, project: "shop", config: config(raw), deployLimitMs };
    return { repo, top, plan, deps, seen, go: () => runRelease(plan, deps) };
}
export const outcomeOf = (seen) => seen.log.filter((r) => r.id === ID && r.event === "end").map((r) => r.outcome);

// A verify that checks what a real one would: the live target serves the commit it was told to find, and that commit
// is not a broken one.
export const VERIFY_COMMIT = `const fs = require("node:fs"), path = require("node:path");
const at = (f) => path.join(__dirname, f), read = (f) => { try { return fs.readFileSync(at(f), "utf8").trim(); } catch { return ""; } };
fs.appendFileSync(at("calls"), "verify " + process.env.DOTIME_VERIFY_AFTER + " " + process.env.DOTIME_VERIFY_COMMIT + "\\n");
const current = read("current.txt");
if (!current || current !== process.env.DOTIME_VERIFY_COMMIT || read("bad.txt").split("\\n").includes(current)) process.exit(1);
`;

// ---- the command, end to end ----

/** A state folder, a fake target, a repository with dotime.release.json committed, and a bin folder with a fake
 *  gitleaks first on PATH (none with gitleaks: false). */
export function sandbox({ raw = null, settings = {}, gitleaks = true } = {}) {
    const home = tempDir("release-home");
    writeFileSync(join(home, "config.json"), JSON.stringify({
        pollMs: 60, slots: DEFAULTS.slots, health: WIDE_OPEN, limits: { killGraceMs: 250 }, ...settings,
    }));
    const live = liveTarget();
    const repo = makeRepo(join(tempDir("release-repo"), "shop"), { "notes.txt": "first\n", "dotime.release.json": JSON.stringify(raw ?? fullConfig(live)) });
    const bin = tempDir("release-bin");
    if (gitleaks) fakeGitleaks(bin);
    const PATH = [bin, dirname(NODE), "/usr/bin", "/bin"].join(":");
    const top = testGit(repo, "rev-parse", "--show-toplevel").trim();
    return { home, live, repo, env: cleanEnv(home, { PATH }), top, key: repoKey(repo) };
}
export const setConfig = (box, raw) => {
    writeFileSync(join(box.repo, "dotime.release.json"), JSON.stringify(raw));
    testGit(box.repo, "commit", "-q", "-am", "config");
};
/** Runs the CLI. With limitMs, a run still going after that is stopped and ends with code null and a "still running" line,
 *  so a release that should have been refused fails the test at once instead of waiting on a held deploy. */
export function cli(box, args, { limitMs = 0, cwd = box.repo } = {}) {
    const child = track(spawn(NODE, [CLI, ...args], { cwd, env: box.env, stdio: ["ignore", "pipe", "pipe"] }));
    const seen = { stdout: "", stderr: "" };
    child.stdout.on("data", (t) => { seen.stdout += t; });
    child.stderr.on("data", (t) => { seen.stderr += t; });
    const stop = () => { seen.stderr += `\n(test: still running after ${limitMs} ms, stopped)`; child.kill("SIGKILL"); };
    const limit = limitMs > 0 ? setTimeout(stop, limitMs) : null;
    return new Promise((resolve) => child.on("close", (code) => { clearTimeout(limit); resolve({ code, ...seen }); }));
}
export const read = (file) => { try { return readFileSync(file, "utf8"); } catch { return ""; } };
export const releaseLog = (box) => readReleases(join(box.home, "releases.jsonl"));
export const journal = (box) => read(join(box.home, "journal.jsonl")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
export const head = (box) => testGit(box.repo, "rev-parse", "HEAD").trim();
