// The reaper started as a script: through a symlink, as on Linux, as a dry run and with bad options, and how it
// prints another program's command name. Its own file because these tests start real processes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { asPlatform, cleanEnv, tempDir } from "./testkit.mjs";
import { NOW } from "./reaper.testkit.mjs";

const { reaperLine } = await import("./reaper.mjs");
const { snapshot } = await import("./slots.mjs");

test("main: runs when the script is started through a symlink", () => {
    const link = join(tempDir("reaper-link"), "reaper-link.mjs");
    symlinkSync(fileURLToPath(new URL("./reaper.mjs", import.meta.url)), link);
    const home = tempDir("reaper-home");
    const ran = spawnSync(process.execPath, [link, "--dry"], { env: cleanEnv(home), encoding: "utf8", timeout: 60_000 });
    assert.equal(ran.status, 0, "the reaper did not exit cleanly");
    assert.equal(/ reaper: /.test(ran.stdout), true, "the reaper printed no report line");
    assert.deepEqual(readdirSync(home), []);
});

test("main: a dry run as on Linux reports and exits cleanly, also where /proc and /sys cannot be read", () => {
    const home = tempDir("reaper-home");
    const script = fileURLToPath(new URL("./reaper.mjs", import.meta.url));
    const ran = spawnSync(process.execPath, [...asPlatform("linux"), script, "--dry"], {
        env: cleanEnv(home), encoding: "utf8", timeout: 60_000,
    });
    assert.deepEqual([ran.status, ran.stderr], [0, ""]);
    assert.equal(/ reaper: /.test(ran.stdout), true, "the reaper printed no report line");
    assert.deepEqual(readdirSync(home), []);
});

test("main: a dry run leaves the slot file of a dead holder in place", () => {
    const home = tempDir("reaper-home"), slot = join(home, "slots", "slot-0.json");
    mkdirSync(join(home, "slots"));
    writeFileSync(slot, JSON.stringify({ pid: 2 ** 30 + 7, label: "docs-site: build", at: NOW }));
    const script = fileURLToPath(new URL("./reaper.mjs", import.meta.url));
    const ran = spawnSync(process.execPath, [script, "--dry"], { env: cleanEnv(home), encoding: "utf8", timeout: 60_000 });
    assert.equal(ran.status, 0, "the reaper did not exit cleanly");
    assert.deepEqual([existsSync(slot), readdirSync(home)], [true, ["slots"]]);
    // The same file is cleared away by a pruning snapshot, which shows that the holder does count as dead.
    assert.deepEqual(snapshot({ dirs: { slots: join(home, "slots"), waitingLine: join(home, "line") }, prune: true }).holders, []);
    assert.equal(existsSync(slot), false);
});

test("main: an option it does not know, or one given twice, is refused with exit 2, and nothing runs", () => {
    const home = tempDir("reaper-home"), script = fileURLToPath(new URL("./reaper.mjs", import.meta.url));
    const ran = spawnSync(process.execPath, [script, "--dry", "--verbose"], { env: cleanEnv(home), encoding: "utf8", timeout: 60_000 });
    assert.deepEqual([ran.status, ran.stdout, ran.stderr], [2, "", "reaper: unknown option --verbose; usage: reaper.mjs [--dry]\n"]);
    const twice = spawnSync(process.execPath, [script, "--dry", "--dry"], { env: cleanEnv(home), encoding: "utf8", timeout: 60_000 });
    assert.deepEqual([twice.status, twice.stdout, twice.stderr], [2, "", "reaper: option --dry is given twice; usage: reaper.mjs [--dry]\n"]);
    assert.deepEqual(readdirSync(home), []);
});

test("reaperLine: another program's command name is printed without control characters and on one line", () => {
    const now = Date.UTC(2031, 4, 6, 10, 0);
    assert.equal(reaperLine(now, "stopped idle server pid 4242 (vite\u001b[2J\nreaper: forged\u202e)"),
        "2031-05-06T10:00:00.000Z reaper: stopped idle server pid 4242 (vite[2J reaper: forged)");
});
