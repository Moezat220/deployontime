// Usage, status, and commands started from a folder that was removed; the slot count on computers of other sizes
// and platforms.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { asCores, asPlatform, cleanEnv, git as testGit, makeRepo, tempDir, track } from "./testkit.mjs";
import { CLI, cli, journal, NODE, sandbox, slots, WIDE_OPEN } from "./cli.testkit.mjs";

const { USAGE } = await import("./args.mjs");
const { DEFAULTS } = await import("./settings.mjs");

test("usage: exit 2 with a message for bad input, exit 0 for help", async () => {
    const box = sandbox();
    const noCommand = await cli(box, ["run", "--label", "docs-site: build"]);
    assert.deepEqual([noCommand.code, noCommand.stdout, noCommand.stderr], [2, "", `${USAGE}\n`]);
    const badDay = await cli(box, ["history", "--day", "yesterday"]);
    assert.deepEqual([badDay.code, badDay.stderr], [2, "dotime-queue: --day: needs a date as YYYY-MM-DD\n"]);
    const badWait = await cli(box, ["run", "--max-wait", "1h", "--", "make"]);
    assert.deepEqual([badWait.code, badWait.stderr], [2, "dotime-queue: --max-wait wants a number of minutes, 0 or more; 0 means no limit\n"]);
    const misspelledMatch = await cli(box, ["passed", "--mach", "lint"]);
    assert.deepEqual([misspelledMatch.code, misspelledMatch.stdout, misspelledMatch.stderr], [2, "", "dotime-queue: unknown option --mach\n"]);
    const misspelledRun = await cli(box, ["run", "--max-runn", "90", "--", NODE, "-e", "console.log('started')"]);
    assert.deepEqual([misspelledRun.code, misspelledRun.stdout, misspelledRun.stderr], [2, "", "dotime-queue: unknown option --max-runn\n"]);
    const emptyMatch = await cli(box, ["passed", "--match", ""]);
    assert.deepEqual([emptyMatch.code, emptyMatch.stdout, emptyMatch.stderr], [2, "", "dotime-queue: option --match needs a value\n"]);
    const labelAsValue = await cli(box, ["run", "--label", "--priority", "--", NODE, "-e", "console.log('started')"]);
    assert.deepEqual([labelAsValue.code, labelAsValue.stdout, labelAsValue.stderr], [
        2,
        "",
        'dotime-queue: option --label needs a value; give --label a value, or for the value "--priority" write --label=--priority\n',
    ]);
    const badDays = await cli(box, ["history", "--days", "abc"]);
    assert.deepEqual([badDays.code, badDays.stdout, badDays.stderr], [2, "", "dotime-queue: --days: needs a whole number of days, 1 or more\n"]);
    for (const days of ["0", "abc", "1.5", "-3"]) {
        const badFlakyDays = await cli(box, ["flaky", `--days=${days}`]);
        const wanted = [2, "", "dotime-queue: --days: needs a whole number of days, 1 or more\n"];
        assert.deepEqual([badFlakyDays.code, badFlakyDays.stdout, badFlakyDays.stderr], wanted, days);
    }
    const flakyFlag = await cli(box, ["flaky", "--day", "2040-01-01"]);
    assert.deepEqual([flakyFlag.code, flakyFlag.stderr], [2, "dotime-queue: unknown option --day\n"]);
    const statusFlag = await cli(box, ["status", "--all"]);
    assert.deepEqual([statusFlag.code, statusFlag.stderr], [2, "dotime-queue: unknown option --all\n"]);
    for (const word of ["help", "--help"]) assert.deepEqual([(await cli(box, [word])).code, (await cli(box, [word])).stdout], [0, `${USAGE}\n`]);
    assert.deepEqual(journal(box), []);
});

test("status: changes nothing in the state folder, also with the slot file of a dead job in it", async () => {
    const box = sandbox(), slot = join(box.home, "slots", "slot-0.json");
    assert.equal((await cli(box, ["status"])).code, 0);
    assert.deepEqual(readdirSync(box.home), ["config.json"]);
    mkdirSync(join(box.home, "slots"));
    writeFileSync(slot, JSON.stringify({ pid: 2 ** 30 + 7, label: "docs-site: build", at: Date.now() }));
    assert.equal((await cli(box, ["status"])).stdout, `slots: 0 of ${DEFAULTS.slots} taken, 0 waiting; ${DEFAULTS.slots}, set in settings\ngate: open\n`);
    assert.deepEqual([readdirSync(box.home).sort(), existsSync(slot)], [["config.json", "slots"], true]);
});

// Starts the queue in a folder that the shell enters and removes first.
function fromGone(box, args) {
    const gone = join(box.work, "removed-worktree");
    const words = [NODE, CLI, ...args].map((word) => JSON.stringify(word)).join(" ");
    mkdirSync(gone);
    const script = `cd ${JSON.stringify(gone)} && rmdir ${JSON.stringify(gone)} && exec ${words}`;
    return new Promise((resolve) => {
        const child = track(spawn("/bin/sh", ["-c", script], { env: box.env, stdio: ["ignore", "pipe", "pipe"] }));
        const seen = { stdout: "", stderr: "" };
        child.stdout.on("data", (text) => { seen.stdout += text; });
        child.stderr.on("data", (text) => { seen.stderr += text; });
        child.on("close", (code) => resolve({ code, ...seen }));
    });
}

test("status, history and passed --cwd: work from a folder that was removed", async () => {
    const box = sandbox();
    const repo = makeRepo(join(box.work, "shop-api"));
    const history = await fromGone(box, ["history", "--days", "1"]);
    assert.deepEqual([history.code, history.stderr], [0, ""]);
    assert.equal(history.stdout.endsWith(", jobs 0\n"), true);
    const status = await fromGone(box, ["status"]);
    assert.deepEqual([status.code, status.stderr], [0, ""]);
    const passed = await fromGone(box, ["passed", "--cwd", repo]);
    assert.deepEqual([passed.code, passed.stderr], [1, ""]);
    assert.equal(passed.stdout.startsWith("no stamp: "), true);
});

test("passed: without --cwd, from a folder that was removed, one clear line and the usage exit code", async () => {
    const passed = await fromGone(sandbox(), ["passed"]);
    assert.deepEqual([passed.code, passed.stdout, passed.stderr],
        [2, "", "dotime-queue: the current folder was removed; run passed from a folder that exists, or name one with --cwd <dir>\n"]);
});

test("passed: a repository with no commits yet is named as such, exit 1", async () => {
    const box = sandbox(), empty = join(box.work, "new-library"), plain = join(box.work, "plain-folder");
    mkdirSync(empty);
    mkdirSync(plain);
    testGit(empty, "init", "-q");
    const fresh = await cli(box, ["passed"], { cwd: empty });
    assert.deepEqual([fresh.code, fresh.stdout], [1, "no stamp: the current branch has no commits yet\n"]);
    const outside = await cli(box, ["passed", "--cwd", plain]);
    assert.deepEqual([outside.code, outside.stdout], [1, "no stamp: this folder is not a git checkout\n"]);
});

test("run: from a folder that was removed, a usage error is reported as usual and a valid run is refused", async () => {
    const box = sandbox();
    const noCommand = await fromGone(box, ["run", "--label", "docs-site: build"]);
    assert.deepEqual([noCommand.code, noCommand.stdout, noCommand.stderr], [2, "", `${USAGE}\n`]);
    const unknown = await fromGone(box, ["frobnicate"]);
    assert.deepEqual([unknown.code, unknown.stdout, unknown.stderr], [2, "", `${USAGE}\n`]);
    const badLimit = await fromGone(box, ["run", "--label", "docs-site: build", "--max-run", "0", "--", "true"]);
    assert.deepEqual([badLimit.code, badLimit.stdout, badLimit.stderr], [2, "", "dotime-queue: --max-run wants a positive number of minutes\n"]);
    const valid = await fromGone(box, ["run", "--label", "docs-site: build", "--", "true"]);
    assert.deepEqual([valid.code, valid.stdout, valid.stderr],
        [2, "", "dotime-queue: the current folder was removed; start the job from a folder that exists\n"]);
    assert.deepEqual([journal(box), slots(box)], [[], []]);
});

test("status: with no slots in config.json the count follows the CPU budget of the computer, 1 slot under 2 CPUs", () => {
    // The command is started as a computer with a set core count and no control group, so the lines do not depend on
    // the one that runs the test.
    const status = (config, cores) => {
        const home = tempDir("cli-budget-home");
        writeFileSync(join(home, "config.json"), JSON.stringify({ ...config, health: WIDE_OPEN }));
        const ran = spawnSync(NODE, [...asPlatform("darwin"), ...asCores(cores), CLI, "status"], {
            cwd: tempDir("cli-budget-work"), env: cleanEnv(home), encoding: "utf8", timeout: 60_000,
        });
        assert.equal(ran.status, 0, ran.stderr);
        return [ran.stdout, ran.stderr];
    };
    const lines = (first) => [`slots: ${first}\ngate: open\n`, ""];
    const under2 = "1, the CPU budget is 1 CPU, under 2; set slots in config.json for more";
    assert.deepEqual(status({}, 1), lines(`0 of 1 taken, 0 waiting; ${under2}`));
    assert.deepEqual(status({}, 2), lines("0 of 2 taken, 0 waiting; 2, this computer has 2 cores"));
    assert.deepEqual(status({}, 8), lines("0 of 2 taken, 0 waiting; up to 4 while the CPU has room (half of 8 cores)"));
    // What the file sets wins: a slots is never lowered, maxSlots 1 is the base of 1 there, and maxSlots 3 gives more.
    assert.deepEqual(status({ slots: 2 }, 1), lines("0 of 2 taken, 0 waiting; 2, set in settings"));
    assert.deepEqual(status({ maxSlots: 1 }, 1), lines("0 of 1 taken, 0 waiting; 1, set in settings"));
    assert.deepEqual(status({ maxSlots: 3 }, 1), lines("0 of 1 taken, 0 waiting; up to 3 while the CPU has room (maxSlots set in settings)"));
    assert.deepEqual(status({ maxSlots: 1 }, 8), [`slots: 0 of 2 taken, 0 waiting; 2, set in settings\ngate: open\n`,
        "dotime-queue: setting ignored: maxSlots is 1, needs a whole number of at least slots (2), so the most is the base slots: "
            + "no extra slots until it is fixed\n"]);
});

test("status: the same lines with the macOS and the Linux readings, also where /proc and /sys cannot be read", () => {
    const box = sandbox();
    for (const platform of ["darwin", "linux"]) {
        const ran = spawnSync(NODE, [...asPlatform(platform), CLI, "status"], {
            cwd: box.work, env: box.env, encoding: "utf8", timeout: 60_000,
        });
        const lines = "slots: 0 of 2 taken, 0 waiting; 2, set in settings\ngate: open\n";
        assert.deepEqual([ran.status, ran.stdout, ran.stderr], [0, lines, ""], platform);
    }
});
