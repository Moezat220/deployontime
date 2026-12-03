// What the cli tests share: a state folder of their own, and a sandbox whose config.json sets short timers and health
// limits so wide that no reading of this computer shuts the gate, with notices that go to the log file only; the
// real cli.mjs started in it, and readers of its journal and slots. Signals are sent only to processes started here.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cleanEnv, isolateProcess, tempDir, track } from "./testkit.mjs";

isolateProcess("cli");
const { DEFAULTS } = await import("./settings.mjs");

export const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url)), NODE = process.execPath, MINUTE = 60_000;
export const WIDE_OPEN = { loadPerCore: 1000, minFreeMemPct: 0, minFreeDiskGB: 0, minBatteryPct: 0 };

// Extra slots are off unless config sets maxSlots, so the tests of the base slots do not depend on the cores or on
// how busy this computer is.
export function sandbox({ config = {}, env = {} } = {}) {
    const home = tempDir("cli-home"), work = tempDir("cli-work");
    const limits = { killGraceMs: 250, orphanCheckMs: 80, ...config.limits };
    // slots is always set, so the slot count is exactly that and does not depend on the cores of this computer.
    const slots = config.slots ?? DEFAULTS.slots;
    writeFileSync(join(home, "config.json"), JSON.stringify({ pollMs: 60, slots, ...config, health: { ...WIDE_OPEN, ...config.health }, limits }));
    return { home, work, env: cleanEnv(home, env) };
}
export function start(box, args, { cwd = box.work, env = box.env } = {}) {
    const child = track(spawn(NODE, [CLI, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] }));
    const seen = { stdout: "", stderr: "" };
    child.stdout.on("data", (text) => { seen.stdout += text; });
    child.stderr.on("data", (text) => { seen.stderr += text; });
    return { child, seen, done: new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal, ...seen }))) };
}
export const cli = (box, args, options) => start(box, args, options).done;
export const journal = (box) => {
    try {
        return readFileSync(join(box.home, "journal.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    } catch { return []; }
};
export const slots = (box) => {
    try {
        return readdirSync(join(box.home, "slots"))
            .filter((name) => name.endsWith(".json"))
            .map((name) => JSON.parse(readFileSync(join(box.home, "slots", name), "utf8")));
    } catch { return []; }
};

// Job scripts, run with `node -e`.
export const untilFile = (file) => `const fs = require("node:fs"); `
    + `const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(file)})) { clearInterval(t); } }, 20);`;

export const J = JSON.stringify;
