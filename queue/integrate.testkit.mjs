// What the integrate tests share: a state folder of their own, a sandbox repository, the real cli.mjs, an isolated
// run to integrate, and readers of the branch, the status and the worktrees.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cleanEnv, git, isolateProcess, makeRepo, tempDir, track } from "./testkit.mjs";

isolateProcess("integrate");

export const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url)), NODE = process.execPath;
export const WIDE_OPEN = { loadPerCore: 1000, minFreeMemPct: 0, minFreeDiskGB: 0, minBatteryPct: 0 };
export const LINES = "one\ntwo\nthree\nfour\nfive\n";
export const PASS = [NODE, "-e", "process.exit(0)"];

export function sandbox({ config = {}, files = {} } = {}) {
    const home = tempDir("int-home");
    writeFileSync(join(home, "config.json"), JSON.stringify({ pollMs: 60, ...config, health: WIDE_OPEN, limits: { killGraceMs: 250 } }));
    const repo = makeRepo(join(tempDir("int-repo"), "shop-api"), { "notes.txt": LINES, ...files });
    return { home, repo, env: cleanEnv(home) };
}
export function cli(box, args, { cwd = box.repo } = {}) {
    const child = track(spawn(NODE, [CLI, ...args], { cwd, env: box.env, stdio: ["ignore", "pipe", "pipe"] }));
    const seen = { stdout: "", stderr: "" };
    child.stdout.on("data", (text) => { seen.stdout += text; });
    child.stderr.on("data", (text) => { seen.stderr += text; });
    return new Promise((resolve) => child.on("close", (code) => resolve({ code, ...seen })));
}
export const journal = (box) => readFileSync(join(box.home, "journal.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
export const branches = (repo) => git(repo, "branch", "--format=%(refname:short)").split("\n").filter(Boolean);
export const status = (repo) => git(repo, "status", "--porcelain");
export const worktreeCount = (repo) => git(repo, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length;
/** A node script that sets line n (from 1) of notes.txt, then exits with exit. */
export const editLine = (n, text, exit = 0) => [NODE, "-e", `const fs = require("node:fs"); `
    + `const l = fs.readFileSync("notes.txt", "utf8").split("\\n"); l[${n - 1}] = ${JSON.stringify(text)}; `
    + `fs.writeFileSync("notes.txt", l.join("\\n")); process.exit(${exit});`];
/** Runs an isolated job and gives its isolate facts from the journal. */
export async function isolated(box, label, command) {
    const ran = await cli(box, ["run", "--isolate", "--label", label, "--", ...command]);
    return { ...journal(box).at(-1).isolate, code: ran.code };
}

export const MY_BORN = Math.round(Date.now() - process.uptime() * 1000);
