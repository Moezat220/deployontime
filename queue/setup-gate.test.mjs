// The gate lines setup prints after the plan: read with the limits of config.json, never the room of this computer,
// and nothing written to the state folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { cleanEnv, tempDir } from "./testkit.mjs";
import { CLI, cli, WIDE_OPEN } from "./setup.testkit.mjs";

const { blockText, END } = await import("./setup.mjs");
const { cmdSetup, setupGateLines } = await import("./cli.mjs");
const { DEFAULTS } = await import("./settings.mjs");

const NEVER_MET = { ...WIDE_OPEN, minFreeDiskGB: 1e9 };
/** A state folder of its own whose config.json has these health limits. */
const homeWith = (health) => {
    const own = tempDir("setup-gate-home");
    writeFileSync(join(own, "config.json"), JSON.stringify({ health }));
    return own;
};

// ---- the health gate ----

const ROOMY = { load: 0.2, cores: 4, freePct: 60, diskGB: 120, battery: null };
const CONFIG = "/home/you/.dotime/config.json";
const gateLines = (reading) => setupGateLines(DEFAULTS, CONFIG, () => reading);

test("setupGateLines: nothing while the gate is open; when it is shut, why, that jobs wait, and the hint of run", () => {
    assert.deepEqual(gateLines(ROOMY), []);
    assert.deepEqual(gateLines({ ...ROOMY, freePct: 12 }), [
        "health gate: shut now: memory too low: 12% free, 20% needed; jobs wait until it opens",
        `hint: the job starts once there is more free memory; to start with less, lower health.minFreeMemPct in ${CONFIG}`,
    ]);
    assert.deepEqual(gateLines({ ...ROOMY, diskGB: 6.5 }), [
        "health gate: shut now: disk too low: 6.5 GB free, 10 GB needed; jobs wait until it opens",
        `hint: the job starts once there is more free disk; to start with less, lower health.minFreeDiskGB in ${CONFIG}`,
    ]);
    assert.deepEqual(gateLines({ ...ROOMY, freePct: 12, diskGB: 6.5 }), [
        "health gate: shut now: memory too low: 12% free, 20% needed; disk too low: 6.5 GB free, 10 GB needed; "
            + "jobs wait until it opens",
        "hint: the job starts once there is more free memory or disk; to start with less, lower health.minFreeMemPct "
            + `and health.minFreeDiskGB in ${CONFIG}`,
    ]);
    // A load that holds jobs has no setting hint, as in run.
    assert.deepEqual(gateLines({ ...ROOMY, load: 9, busyCpuPct: 99 }), [
        "health gate: shut now: load too high: 9.0 now, 4.0 allowed; CPU 99% busy now; jobs wait until it opens",
    ]);
});

test("setupGateLines: the reading is asked for with the gate limits as status does; a failed reading prints nothing", () => {
    const asked = [];
    setupGateLines(DEFAULTS, CONFIG, (options) => { asked.push(options); return ROOMY; });
    assert.deepEqual(asked, [{ limits: DEFAULTS.health, cpuSince: null }]);
    assert.deepEqual(setupGateLines(DEFAULTS, CONFIG, () => { throw new Error("EIO"); }), []);
    assert.deepEqual(setupGateLines(null, CONFIG, () => ROOMY), [], "settings that cannot be read");
});

test("cmdSetup: the gate lines come after the plan, with and without --write; with --mcp the gate is not read", () => {
    for (const args of [["setup"], ["setup", "--write"], ["setup", "--mcp"], ["setup", "--write", "--mcp"]]) {
        const dir = tempDir("setup-gate"), said = [], warned = [];
        let reads = 0;
        const gate = () => { reads += 1; return ["health gate: shut now: example", "hint: example"]; };
        const code = cmdSetup([...args, "--cwd", dir], { print: (l) => said.push(l), warn: (l) => warned.push(l), gate });
        assert.deepEqual([code, warned], [0, []], args.join(" "));
        const mcp = args.includes("--mcp");
        assert.equal(reads, mcp ? 0 : 1, args.join(" "));
        assert.equal(said.includes("health gate: shut now: example"), !mcp, args.join(" "));
        if (!mcp) assert.deepEqual(said.slice(-2), ["health gate: shut now: example", "hint: example"], args.join(" "));
    }
    const dir = tempDir("setup-gate-throws"), said = [];
    const code = cmdSetup(["setup", "--cwd", dir], { print: (l) => said.push(l), warn: () => {}, gate: () => { throw new Error("x"); } });
    assert.equal(code, 0, "a gate that throws never fails setup");
    assert.equal(said.at(-1), END, "the block of the dry run is the last line");
});

test("setup: the command reads the gate with the limits of config.json and writes nothing to the state folder", () => {
    const run = (health, text = JSON.stringify({ health })) => {
        const own = tempDir("setup-gate-home");
        writeFileSync(join(own, "config.json"), text);
        const dir = tempDir("setup-gate-cli");
        const ran = spawnSync(process.execPath, [CLI, "setup"], { cwd: dir, env: cleanEnv(own), encoding: "utf8", timeout: 30_000 });
        assert.deepEqual(readdirSync(own), ["config.json"]);
        return ran;
    };
    const shut = run({ loadPerCore: 1000, minFreeMemPct: 0, minFreeDiskGB: 1e9, minBatteryPct: 0 });
    assert.equal(shut.status, 0, shut.stderr);
    assert.match(shut.stdout, /^health gate: shut now: disk too low: [\d.]+ GB free, 1000000000 GB needed; jobs wait until it opens$/m);
    assert.match(shut.stdout, /^hint: the job starts once there is more free disk; to start with less, lower health\.minFreeDiskGB in .*config\.json$/m);
    const open = run({ loadPerCore: 1000, minFreeMemPct: 0, minFreeDiskGB: 0, minBatteryPct: 0 });
    assert.equal(open.status, 0, open.stderr);
    assert.doesNotMatch(open.stdout, /health gate|hint:/);
    // A config.json that is not JSON is named, as by every other command, and setup still does its work.
    const broken = run(null, "{ not json");
    assert.equal(broken.status, 0, broken.stderr);
    assert.match(broken.stderr, /^dotime-queue: config\.json ignored: it is not valid JSON$/m);
    assert.match(broken.stdout, /^dry run: nothing was changed/m);
});

test("setup: what it prints follows the limits in config.json, not the room of this computer, with and without --write", () => {
    const shutLines = /\nhealth gate: shut now: disk too low: [\d.]+ GB free, 1000000000 GB needed; jobs wait until it opens\n/;
    const hint = (own) => "hint: the job starts once there is more free disk; to start with less, lower health.minFreeDiskGB "
        + `in ${join(own, "config.json")}\n`;
    for (const args of [[], ["--write"]]) {
        const open = homeWith(WIDE_OPEN), shut = homeWith(NEVER_MET);
        const calm = cli(args, tempDir("setup-gate-open"), cleanEnv(open));
        const held = cli(args, tempDir("setup-gate-shut"), cleanEnv(shut));
        assert.deepEqual([calm.status, calm.stderr, held.status, held.stderr], [0, "", 0, ""], args.join(" "));
        // The open run ends with its last line of the plan or the block; the shut run is that text and the two lines.
        const last = args.length ? "created AGENTS.md\nchanged: AGENTS.md\n" : `${blockText()}\n`;
        assert.equal(calm.stdout.endsWith(last), true, calm.stdout);
        const plain = (text) => text.replace(/^setup: project folder .*\n/, "");
        assert.equal(plain(held.stdout).startsWith(plain(calm.stdout)), true, held.stdout);
        const more = plain(held.stdout).slice(plain(calm.stdout).length - 1);
        assert.match(more, shutLines, args.join(" "));
        assert.equal(more.endsWith(hint(shut)), true, more);
        assert.equal(more.split("\n").length, 4, "the gate line and the hint, nothing else");
        assert.deepEqual([readdirSync(open), readdirSync(shut)], [["config.json"], ["config.json"]]);
    }
});

test("setup: the warnings of config.json are printed without --mcp; with --mcp the file is not read", () => {
    const own = tempDir("setup-warn-home");
    writeFileSync(join(own, "config.json"), JSON.stringify({ health: WIDE_OPEN, slotz: 3 }));
    const plain = cli([], tempDir("setup-warn"), cleanEnv(own));
    assert.deepEqual([plain.status, plain.stderr], [0, "dotime-queue: setting ignored: slotz is not a known setting\n"]);
    assert.equal(plain.stdout.endsWith(`${blockText()}\n`), true, plain.stdout);
    const written = cli(["--write"], tempDir("setup-warn-write"), cleanEnv(own));
    assert.deepEqual([written.status, written.stderr], [0, "dotime-queue: setting ignored: slotz is not a known setting\n"]);
    assert.equal(written.stdout.endsWith("created AGENTS.md\nchanged: AGENTS.md\n"), true, written.stdout);
    for (const text of [JSON.stringify({ slotz: 3 }), "{ not json"]) {
        writeFileSync(join(own, "config.json"), text);
        const mcp = cli(["--mcp"], tempDir("setup-warn-mcp"), cleanEnv(own));
        assert.deepEqual([mcp.status, mcp.stderr], [0, ""], text);
        assert.doesNotMatch(mcp.stdout, /health gate|hint:/);
    }
    assert.deepEqual(readdirSync(own), ["config.json"]);
});

// A made-up calm reading of this computer for a run of the command: no load, and memory, disk and battery unknown,
// which pass. Only the readings are replaced; git and the files setup reads and writes are the real ones.
const CALM_READING = ["--import", `data:text/javascript,${encodeURIComponent([
    "import os from \"node:os\"; import fs from \"node:fs\"; import cp from \"node:child_process\";",
    "import { syncBuiltinESMExports } from \"node:module\";",
    "const unknown = (path) => /^\\/(proc|sys)\\//.test(String(path));",
    "const gone = () => Object.assign(new Error(\"no reading in this test\"), { code: \"ENOENT\" });",
    "const { readFileSync, readdirSync, spawnSync } = { ...fs, ...cp };",
    "os.loadavg = () => [0, 0, 0];",
    "fs.statfsSync = () => { throw gone(); };",
    "fs.readFileSync = (path, ...rest) => { if (unknown(path)) throw gone(); return readFileSync(path, ...rest); };",
    "fs.readdirSync = (path, ...rest) => { if (unknown(path)) throw gone(); return readdirSync(path, ...rest); };",
    "cp.spawnSync = (file, ...rest) => (file === \"git\" ? spawnSync(file, ...rest)",
    "    : { status: 1, signal: null, stdout: \"\", stderr: \"\", output: [] });",
    "syncBuiltinESMExports();",
].join("\n"))}`];

test("setup: on an empty state folder, with and without --write, the folder stays empty and the gate says nothing", () => {
    const empty = tempDir("setup-empty-home");
    for (const args of [[], ["--write"]]) {
        const dir = tempDir("setup-empty");
        const ran = spawnSync(process.execPath, [...CALM_READING, CLI, "setup", ...args], {
            cwd: dir, env: cleanEnv(empty), encoding: "utf8", timeout: 30_000,
        });
        assert.deepEqual([ran.status, ran.stderr], [0, ""], args.join(" "));
        const end = args.length ? "created AGENTS.md\nchanged: AGENTS.md\n" : `${blockText()}\n`;
        assert.equal(ran.stdout.endsWith(end), true, ran.stdout);
        assert.doesNotMatch(ran.stdout, /health gate|hint:/);
        assert.deepEqual(readdirSync(empty), [], `setup ${args.join(" ")} made or wrote nothing in the state folder`);
        assert.deepEqual(readdirSync(dir), args.length ? ["AGENTS.md"] : [], "the project folder");
    }
});
