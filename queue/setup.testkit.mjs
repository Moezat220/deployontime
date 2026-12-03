// What the setup tests share: a state folder of their own whose config.json keeps the gate open, the command
// started as a script, and readers of the files of a temp project folder.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cleanEnv, isolateProcess } from "./testkit.mjs";

export const home = isolateProcess("setup");

export const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url));
// setup reads the health gate of the computer it runs on. The state folder of these runs holds a config.json whose
// limits no reading shuts, so what they print does not depend on the free memory or disk of the computer that runs
// the tests; the tests of the shut gate bring a config.json of their own, with a limit no computer meets.
export const WIDE_OPEN = { loadPerCore: 1000, minFreeMemPct: 0, minFreeDiskGB: 0, minBatteryPct: 0 };
writeFileSync(join(home, "config.json"), JSON.stringify({ health: WIDE_OPEN }));
export const cli = (args, cwd, env = cleanEnv(home)) => spawnSync(process.execPath, [CLI, "setup", ...args], {
    cwd, env, encoding: "utf8", timeout: 30_000,
});
export const read = (dir, name) => readFileSync(join(dir, name), "utf8");
export const OWN = "# Shop API\n\nRun `make lint` before you commit.\n";
