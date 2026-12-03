// What the security tests share: gitleaks, npm and osv-scanner replaced by node scripts first on PATH, which
// answer from a JSON file named in FAKE_TOOLS and log each call to it; nothing touches the network. Fake keys are
// built from parts at run time. Every fake tool must end with its test file.
import { after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cleanEnv, isolateProcess, makeRepo, tempDir, track, until } from "./testkit.mjs";

isolateProcess("security");
const { DEFAULTS } = await import("./settings.mjs");

export const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url)), NODE = process.execPath;
export const WIDE_OPEN = { loadPerCore: 1000, minFreeMemPct: 0, minFreeDiskGB: 0, minBatteryPct: 0 };
export const fakeKey = () => ["gh", "p_", "Zy9Xw8Vu7Ts6", "Rq5Po4Nm3Lk2", "Ji1Hg0FeDcBa"].join("");

// The fake tools. Each reads FAKE_TOOLS for its answers and appends { tool, args } to the calls file beside it.
export const FAKE = (tool) => `#!${NODE}
const fs = require("node:fs");
const config = JSON.parse(fs.readFileSync(process.env.FAKE_TOOLS, "utf8"));
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_TOOLS + ".calls", JSON.stringify({ tool: ${JSON.stringify(tool)}, args }) + "\\n");
const own = config[${JSON.stringify(tool)}] || {};
if (args[0] === "version" || args[0] === "--version") { console.log(own.version || "1.2.3"); process.exit(0); }
if (own.killParent) {
    // Wait like a working scanner, but never outlive the parent it stopped: exit once it is gone, or after 30 s.
    const parent = process.ppid;
    process.kill(parent, own.killParent);
    const started = Date.now();
    setInterval(() => { if (process.ppid !== parent || Date.now() - started > 30000) process.exit(0); }, 100);
    return;
}
if (${JSON.stringify(tool)} === "gitleaks") {
    const scope = args.includes("--staged") ? "staged" : args.includes("--pre-commit") ? "unstaged" : "history";
    const report = args.find((a) => a.startsWith("--report-path=")).slice(14);
    fs.writeFileSync(report, JSON.stringify(own[scope] || []));
    process.exit(own.exit || 0);
}
process.stdout.write(own.stdout || "");
process.stderr.write(own.stderr || "");
process.exit(own.status || 0);
`;

// Every fake tool must end with its test: one still running from this file's bin folders fails the file.
export const bins = [];
export const fakesLeft = () => {
    const ps = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" }).stdout ?? "";
    return ps.split("\n").filter((l) => bins.some((b) => l.includes(`${b}/`)));
};
after(async () => {
    try { await until(() => fakesLeft().length === 0, 5_000); } catch {
        const left = fakesLeft();
        for (const l of left) { try { process.kill(Number(l.trim().split(/\s+/)[0]), "SIGKILL"); } catch { /* already gone */ } }
        assert.fail(`fake tools still running after the tests (now stopped):\n${left.join("\n")}`);
    }
});

/** A state folder, a repository and a bin folder with the fake tools named in tools (gitleaks, npm, osv-scanner),
 *  first on PATH; answers: what they say. */
export function sandbox({ tools = ["gitleaks", "npm"], answers = {}, files } = {}) {
    const home = tempDir("security-home");
    writeFileSync(join(home, "config.json"), JSON.stringify({ pollMs: 60, slots: DEFAULTS.slots, health: WIDE_OPEN, limits: { killGraceMs: 250 } }));
    const repo = makeRepo(join(tempDir("security-repo"), "shop"), files);
    const bin = tempDir("security-bin");
    bins.push(bin);
    for (const tool of tools) {
        writeFileSync(join(bin, tool), FAKE(tool));
        chmodSync(join(bin, tool), 0o755);
    }
    const config = join(tempDir("security-fake"), "tools.json");
    writeFileSync(config, JSON.stringify(answers));
    // git and node stay reachable; a real gitleaks, npm or osv-scanner on this computer does not.
    const PATH = [bin, dirname(NODE), "/usr/bin", "/bin"].join(":");
    return { home, repo, bin, config, env: cleanEnv(home, { PATH, FAKE_TOOLS: config }) };
}
export const answer = (box, answers) => writeFileSync(box.config, JSON.stringify(answers));
export const calls = (box) => {
    try { return readFileSync(`${box.config}.calls`, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
};
export function cli(box, args, { cwd = box.repo } = {}) {
    const child = track(spawn(NODE, [CLI, ...args], { cwd, env: box.env, stdio: ["ignore", "pipe", "pipe"] }));
    const seen = { stdout: "", stderr: "" };
    child.stdout.on("data", (t) => { seen.stdout += t; });
    child.stderr.on("data", (t) => { seen.stderr += t; });
    return new Promise((resolve) => child.on("close", (code) => resolve({ code, ...seen })));
}
export const journalText = (box) => { try { return readFileSync(join(box.home, "journal.jsonl"), "utf8"); } catch { return ""; } };
export const journal = (box) => journalText(box).split("\n").filter(Boolean).map((l) => JSON.parse(l));
export const leak = (key, file = "config.txt", commit = "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567") => ({
    RuleID: "github-pat", StartLine: 1, File: file, Commit: commit, Secret: key, Match: `token = "${key}"`, Line: key,
    Author: "tester", Email: "tester@example.com", Message: key, Fingerprint: `${commit}:${file}:github-pat:1`,
});
/** Gives the box's commands a temp folder of their own, so a test file running at the same time cannot add to it. */
export const privateTemp = (box) => { const dir = tempDir("tmp"); box.env = { ...box.env, TMPDIR: dir }; return dir; };
export const ownTempFolders = (dir = tmpdir()) => readdirSync(dir).filter((n) => n.startsWith("dotime-security-"));
