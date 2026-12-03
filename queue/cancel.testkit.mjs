// What the cancel tests share: a state folder of their own, a sandbox with a short kill grace, the real cli.mjs
// started as a job or a command, and readers of the journal, the slots and the status.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cleanEnv, isolateProcess, tempDir, track } from "./testkit.mjs";

isolateProcess("cancel");

export const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url)), NODE = process.execPath;
export const WIDE_OPEN = { loadPerCore: 1000, minFreeMemPct: 0, minFreeDiskGB: 0, minBatteryPct: 0 };
export const J = JSON.stringify;

export function sandbox(config = {}) {
    const home = tempDir("cancel-home"), work = tempDir("cancel-work");
    const limits = { killGraceMs: 250, ...config.limits };
    writeFileSync(join(home, "config.json"), J({ pollMs: 60, slots: 1, ...config, health: WIDE_OPEN, limits }));
    return { home, work, env: cleanEnv(home) };
}
export function start(box, args) {
    const child = track(spawn(NODE, [CLI, ...args], { cwd: box.work, env: box.env, stdio: ["ignore", "pipe", "pipe"] }));
    const seen = { stdout: "", stderr: "" };
    child.stdout.on("data", (text) => { seen.stdout += text; });
    child.stderr.on("data", (text) => { seen.stderr += text; });
    return { child, seen, done: new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal, ...seen }))) };
}
export const cli = (box, args) => start(box, args).done;
export const journal = (box) => {
    try {
        return readFileSync(join(box.home, "journal.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    } catch { return []; }
};
export const files = (box, dir) => {
    try { return readdirSync(join(box.home, dir)).filter((name) => name.endsWith(".json")); } catch { return []; }
};
export const dirs = (box) => ({ slots: join(box.home, "slots"), waitingLine: join(box.home, "line") });
export const statusOf = async (box) => (await cli(box, ["status"])).stdout;
