// Tests for `dotime-queue setup`: the block in a file's text, the plan for a folder, and the command itself, started
// as a script in a temp project folder. Nothing outside the temp folders is written.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
    chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cleanEnv, isolateProcess, makeRepo, tempDir } from "./testkit.mjs";

const home = isolateProcess("setup");
const { applyPlan, BEGIN, BLOCK_LINES, blockText, END, fencedLines, importedPaths, mcpLines, planFolder, planText } =
    await import("./setup.mjs");
const { cmdSetup, setupGateLines } = await import("./cli.mjs");
const { DEFAULTS } = await import("./settings.mjs");

const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url));
// setup reads the health gate of the computer it runs on. The state folder of these runs holds a config.json whose
// limits no reading shuts, so what they print does not depend on the free memory or disk of the computer that runs
// the tests; the tests of the shut gate bring a config.json of their own, with a limit no computer meets.
const WIDE_OPEN = { loadPerCore: 1000, minFreeMemPct: 0, minFreeDiskGB: 0, minBatteryPct: 0 };
const NEVER_MET = { ...WIDE_OPEN, minFreeDiskGB: 1e9 };
writeFileSync(join(home, "config.json"), JSON.stringify({ health: WIDE_OPEN }));
const cli = (args, cwd, env = cleanEnv(home)) => spawnSync(process.execPath, [CLI, "setup", ...args], {
    cwd, env, encoding: "utf8", timeout: 30_000,
});
/** A state folder of its own whose config.json has these health limits. */
const homeWith = (health) => {
    const own = tempDir("setup-gate-home");
    writeFileSync(join(own, "config.json"), JSON.stringify({ health }));
    return own;
};
const read = (dir, name) => readFileSync(join(dir, name), "utf8");
// The files in dir with their text, so a test can tell that nothing changed.
const tree = (dir) => Object.fromEntries(readdirSync(dir).sort().map((name) => [name, read(dir, name)]));
const OWN = "# Shop API\n\nRun `make lint` before you commit.\n";
const isRoot = process.getuid?.() === 0;

// ---- planText ----

test("planText: a missing file gets the block alone; an empty one too", () => {
    assert.deepEqual(planText(null), { action: "create", text: `${blockText()}\n` });
    assert.deepEqual(planText(""), { action: "add", text: `${blockText()}\n` });
});

test("planText: a file without a block keeps every byte and gets the block after a blank line", () => {
    const added = planText(OWN);
    assert.equal(added.action, "add");
    assert.equal(added.text, `${OWN}\n${blockText()}\n`);
});

test("planText: a file without a trailing newline gets its last line ended, then the block", () => {
    const text = "# Shop API\nNo newline at the end";
    assert.equal(planText(text).text, `${text}\n\n${blockText()}\n`);
});

test("planText: a CRLF file gets the block in CRLF, and an update keeps CRLF", () => {
    const text = "# Shop API\r\nRun make lint.\r\n";
    const added = planText(text);
    assert.equal(added.text, `${text}\r\n${blockText("\r\n")}\r\n`);
    assert.equal(added.text.replaceAll("\r\n", "").includes("\n"), false);
    assert.deepEqual(planText(added.text), { action: "unchanged", text: added.text });
    const old = added.text.replace("Start every test run", "Start every run");
    assert.deepEqual(planText(old), { action: "update", text: added.text });
});

test("planText: an old block is replaced between the markers and the text around it stays byte for byte", () => {
    const before = "# Shop API\n\nIntro.\n\n", after = "\n## Style\n\nTabs, not spaces.";
    const text = `${before}${BEGIN}\nan old instruction\n${END}${after}`;
    const planned = planText(text);
    assert.equal(planned.action, "update");
    assert.equal(planned.text, `${before}${blockText()}${after}`);
    assert.deepEqual(planText(planned.text), { action: "unchanged", text: planned.text });
    const atStart = planText(`${BEGIN}\nold\n${END}`);
    assert.deepEqual(atStart, { action: "update", text: blockText() });
});

test("planText: a begin marker without an end, two blocks, or an end before the begin is refused", () => {
    for (const text of [`${BEGIN}\nold\n`, `${END}\n${BEGIN}\n`, `${blockText()}\n${blockText()}\n`, `x\n${END}\n`]) {
        assert.match(planText(text).error, /markers do not form one begin and one end/, text);
    }
});

test("planText: marker lines inside a fenced code block are an example, not the block", () => {
    for (const fence of ["```", "~~~~"]) {
        const text = `# Notes\n\n${fence}md\n${BEGIN}\nan example\n${END}\n${fence}\n`;
        assert.deepEqual(planText(text), { action: "add", text: `${text}\n${blockText()}\n` }, fence);
    }
    const real = `${"```"}\n${BEGIN}\n${END}\n${"```"}\n\n${BEGIN}\nold\n${END}\n`;
    assert.equal(planText(real).text, `${"```"}\n${BEGIN}\n${END}\n${"```"}\n\n${blockText()}\n`);
});

test("planText: spaces or a tab after a marker are tolerated, and the marker is written plain again", () => {
    const planned = planText(`# Notes\n${BEGIN}  \nold\n${END}\t\n`);
    assert.deepEqual(planned, { action: "update", text: `# Notes\n${blockText()}\n` });
    assert.equal(planText(`${BEGIN} \r\nold\r\n${END} \r\n`).text, `${blockText("\r\n")}\r\n`);
});

test("planText: a byte order mark at the start is kept; one in front of the begin marker is refused", () => {
    const bom = "\uFEFF# Shop API\n";
    assert.deepEqual(planText(bom), { action: "add", text: `${bom}\n${blockText()}\n` });
    assert.match(planText(`\uFEFF${blockText()}\n`).error, /markers do not form one begin and one end/);
});

test("the block names exits 75, 124, 8 and 3, and what to do after exit 3", () => {
    const text = BLOCK_LINES.join(" ");
    for (const part of ["Exit 75", "exit 124", "exit 8", "dotime-queue cancel", "Exit 3", "failed twice on unchanged code", "--after-fix"]) {
        assert.equal(text.includes(part), true, part);
    }
});

test("the block says a skipped test or lint run already passed, and that a review that passed is skipped the same way", () => {
    const text = BLOCK_LINES.join(" ");
    for (const part of ['prints "skipped:" already passed on this exact commit and exits 0', "--no-skip",
        "A review that passed on a commit is skipped the same way"]) {
        assert.equal(text.includes(part), true, part);
    }
});

test("AGENTS.md and the block in the root README say that a review is skipped like a test or lint run", () => {
    const read = (name) => readFileSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), "utf8").replace(/\s+/g, " ");
    assert.equal(read("AGENTS.md").includes("A test or lint run, or a review, that prints `skipped:` already passed"), true);
    assert.equal(read("README.md").includes("A review that passed on a commit is skipped the same way."), true);
});

test("the block says the queue's stderr line, not the exit code alone, tells its 3, 8, 75 and 124 from the job's own", () => {
    const text = BLOCK_LINES.join(" ");
    const parts = ["3, 8, 75 or 124", '"dotime-queue: refused:"', '"cancelled:"', '"gave up:"', '"timed out:"'];
    for (const part of [...parts, "without that line it is the job's own code"]) {
        assert.equal(text.includes(part), true, part);
    }
    for (const line of BLOCK_LINES) assert.ok(line.length <= 120, line);
});

test("fencedLines: backtick and tilde fences, a longer closing fence, and an unclosed one", () => {
    assert.deepEqual(fencedLines(["a", "```js", "b", "~~~", "````", "c"]), [false, true, true, true, true, false]);
    assert.deepEqual(fencedLines(["~~~", "```", "~~~ ", "d"]), [true, true, true, false]);
    assert.deepEqual(fencedLines(["```", "e"]), [true, true]);
    assert.deepEqual(fencedLines(["    ```", "f"]), [false, false]);
});

test("importedPaths: @ paths outside code, with an escaped space; none in a code span or block", () => {
    const text = ["@AGENTS.md", "See @docs/my\\ notes.md and `@skip.md`.", "```", "@fenced.md", "```", "the price is 3@5 each", ""]
        .join("\n");
    assert.deepEqual(importedPaths(text), ["AGENTS.md", "docs/my notes.md"]);
});

// ---- planFolder and applyPlan ----

const plan = (dir) => planFolder(dir).changes.map((c) => [c.file, c.action]);

test("planFolder: a .claude/CLAUDE.md gets the block, and no AGENTS.md is created beside it", () => {
    const dir = tempDir("setup-dotclaude");
    mkdirSync(join(dir, ".claude"));
    writeFileSync(join(dir, ".claude", "CLAUDE.md"), OWN);
    assert.deepEqual(plan(dir), [[".claude/CLAUDE.md", "add"]]);
    writeFileSync(join(dir, "AGENTS.md"), OWN);
    assert.deepEqual(plan(dir), [["AGENTS.md", "add"], [".claude/CLAUDE.md", "add"]]);
});

test("planFolder: a lone CLAUDE.local.md gets the block, beside a new AGENTS.md, with a note that says why", () => {
    const dir = tempDir("setup-local");
    writeFileSync(join(dir, "CLAUDE.local.md"), OWN);
    const planned = planFolder(dir);
    const actions = planned.changes.map((c) => [c.file, c.action]);
    assert.deepEqual(actions, [["AGENTS.md", "create"], ["CLAUDE.local.md", "add"]]);
    assert.match(planned.notes.join(" "), /^note: CLAUDE\.local\.md gets the block because Claude Code reads it/);
    writeFileSync(join(dir, "AGENTS.md"), OWN);
    assert.deepEqual(plan(dir), [["AGENTS.md", "add"], ["CLAUDE.local.md", "add"]]);
});

test("planFolder: beside a CLAUDE.md, a CLAUDE.local.md is left alone unless it holds the block already", () => {
    const dir = tempDir("setup-local-shared");
    writeFileSync(join(dir, "CLAUDE.md"), OWN);
    writeFileSync(join(dir, "CLAUDE.local.md"), OWN);
    assert.deepEqual(planFolder(dir).notes, []);
    assert.deepEqual(plan(dir), [["CLAUDE.md", "add"]]);
    writeFileSync(join(dir, "CLAUDE.local.md"), `${OWN}\n${BEGIN}\nold\n${END}\n`);
    assert.deepEqual(plan(dir), [["CLAUDE.md", "add"], ["CLAUDE.local.md", "update"]]);
});

test("planFolder: a Claude Code file that imports AGENTS.md is skipped when AGENTS.md gets the block", () => {
    const dir = tempDir("setup-import");
    writeFileSync(join(dir, "CLAUDE.md"), "@AGENTS.md\n\nSay hello first.\n");
    assert.deepEqual(plan(dir), [["CLAUDE.md", "add"]]);
    writeFileSync(join(dir, "AGENTS.md"), OWN);
    const planned = planFolder(dir);
    assert.deepEqual(planned.changes.map((c) => [c.file, c.action]), [["AGENTS.md", "add"], ["CLAUDE.md", "imported"]]);
    assert.deepEqual(applyPlan(planned).lines,
        ["would add the block to AGENTS.md", "would skip CLAUDE.md: it imports AGENTS.md, which holds the block"]);
    mkdirSync(join(dir, ".claude"));
    writeFileSync(join(dir, ".claude", "CLAUDE.md"), "Read @../AGENTS.md first.\n");
    writeFileSync(join(dir, "CLAUDE.md"), "Not an import: `@AGENTS.md`.\n");
    assert.deepEqual(plan(dir), [["AGENTS.md", "add"], ["CLAUDE.md", "add"], [".claude/CLAUDE.md", "imported"]]);
});

test("planFolder: a Claude Code file in a folder above gets a note when no file in the project has the block", () => {
    const parent = tempDir("setup-above");
    writeFileSync(join(parent, "CLAUDE.md"), OWN);
    mkdirSync(join(parent, "shop-api"));
    const planned = planFolder(join(parent, "shop-api"));
    assert.deepEqual(planned.changes.map((c) => [c.file, c.action]), [["AGENTS.md", "create"]]);
    const above = join(realpathSync(parent), "CLAUDE.md");
    assert.deepEqual(planned.notes, [
        `note: Claude Code reads ${above} and not AGENTS.md; to give it the block, add the`,
        "line @shop-api/AGENTS.md to that file, or run setup in its folder",
    ]);
    writeFileSync(join(parent, "shop-api", "CLAUDE.md"), OWN);
    assert.deepEqual(planFolder(join(parent, "shop-api")).notes, []);
});

test("planFolder: an agent file with a second hard link is refused, and the other name is not written", () => {
    const dir = tempDir("setup-hardlink"), elsewhere = tempDir("setup-hardlink-elsewhere");
    writeFileSync(join(elsewhere, "notes.md"), OWN);
    linkSync(join(elsewhere, "notes.md"), join(dir, "CLAUDE.md"));
    assert.equal(planFolder(dir).error,
        "CLAUDE.md: has 2 hard links; setup does not write through one; replace it by a plain file");
    const ran = cli(["--write"], dir);
    assert.deepEqual([ran.status, ran.stdout], [1, ""]);
    assert.equal(read(elsewhere, "notes.md"), OWN);
    assert.deepEqual(readdirSync(dir), ["CLAUDE.md"]);
});

test("planFolder: an agent file name that is a folder is not a file", () => {
    const dir = tempDir("setup-notfile");
    mkdirSync(join(dir, "CLAUDE.md"));
    assert.deepEqual(planFolder(dir), { error: "CLAUDE.md: is not a file" });
    const ran = cli(["--write"], dir);
    assert.deepEqual([ran.status, ran.stdout, ran.stderr], [1, "", "dotime-queue: setup: CLAUDE.md: is not a file\n"]);
});

test("planFolder: with no agent file, AGENTS.md is the one to create", () => {
    const dir = tempDir("setup-empty");
    const plan = planFolder(dir);
    assert.deepEqual(plan.changes.map((c) => [c.file, c.action]), [["AGENTS.md", "create"]]);
    assert.deepEqual(applyPlan(plan).lines, ["would create AGENTS.md"]);
    assert.deepEqual(readdirSync(dir), []);
});

test("planFolder: a CLAUDE.md that links to AGENTS.md is planned once", () => {
    const dir = tempDir("setup-link");
    writeFileSync(join(dir, "AGENTS.md"), OWN);
    symlinkSync("AGENTS.md", join(dir, "CLAUDE.md"));
    assert.deepEqual(planFolder(dir).changes.map((c) => [c.file, c.action]), [["AGENTS.md", "add"]]);
});

test("planFolder: an agent file that links outside the project folder is refused", () => {
    const dir = tempDir("setup-outside"), elsewhere = tempDir("setup-elsewhere");
    writeFileSync(join(elsewhere, "notes.md"), OWN);
    symlinkSync(join(elsewhere, "notes.md"), join(dir, "CLAUDE.md"));
    assert.match(planFolder(dir).error, /^CLAUDE\.md: is a link to .*, outside the project folder$/);
    assert.equal(read(elsewhere, "notes.md"), OWN);
});

test("planFolder: a folder that does not exist, and a file in place of a folder, are named", () => {
    const dir = tempDir("setup-missing");
    assert.deepEqual(planFolder(join(dir, "gone")), { error: `${join(dir, "gone")}: no such folder`, folder: true });
    writeFileSync(join(dir, "plain.txt"), "x");
    assert.equal(planFolder(join(dir, "plain.txt")).folder, true);
});

test("applyPlan: a write that fails part way names the file and what was written before it", () => {
    const dir = tempDir("setup-partial");
    writeFileSync(join(dir, "AGENTS.md"), OWN);
    writeFileSync(join(dir, "CLAUDE.md"), OWN);
    let calls = 0;
    const writeFile = (path, text) => {
        if (++calls === 2) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
        writeFileSync(path, text);
    };
    const done = applyPlan(planFolder(dir), { write: true, writeFile });
    assert.deepEqual(done, {
        lines: ["added the block to AGENTS.md"], changed: ["AGENTS.md"], error: "CLAUDE.md: cannot be written (ENOSPC)",
    });
});

test("cmdSetup: a removed current folder without --cwd is a usage error", () => {
    const said = [], warned = [];
    const code = cmdSetup(["setup"], {
        cwd: () => { throw new Error("ENOENT"); }, print: (line) => said.push(line), warn: (line) => warned.push(line),
    });
    assert.deepEqual([code, said], [2, []]);
    assert.deepEqual(warned, [
        "the current folder was removed; run setup from a folder that exists, or name one with --cwd <dir>",
    ]);
});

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

// ---- the command ----

test("setup: a dry run prints what it would do and the block, and changes nothing", () => {
    const dir = tempDir("setup-dry");
    writeFileSync(join(dir, "CLAUDE.md"), OWN);
    const before = tree(dir);
    const ran = cli([], dir);
    assert.equal(ran.status, 0, ran.stderr);
    assert.match(ran.stdout, /^would add the block to CLAUDE\.md$/m);
    assert.match(ran.stdout, /^dry run: nothing was changed; add --write to make these changes/m);
    assert.equal(ran.stdout.includes(blockText()), true);
    assert.deepEqual(tree(dir), before);
    assert.deepEqual(readdirSync(home), ["config.json"], "the state folder holds only the settings the tests wrote");
    // Every line is the plan or the block: with the gate open, setup says nothing about it.
    assert.equal(ran.stdout.endsWith(`${blockText()}\n`), true, ran.stdout);
    assert.doesNotMatch(ran.stdout, /health gate|hint:/);
});

test("setup --write: creates AGENTS.md when the folder has no agent file", () => {
    const dir = tempDir("setup-create");
    const ran = cli(["--write"], dir);
    assert.equal(ran.status, 0, ran.stderr);
    assert.match(ran.stdout, /^created AGENTS\.md\nchanged: AGENTS\.md$/m);
    assert.equal(read(dir, "AGENTS.md"), `${blockText()}\n`);
    assert.deepEqual(readdirSync(dir), ["AGENTS.md"]);
});

test("setup --write: updates AGENTS.md and CLAUDE.md in place, the rest byte for byte; a rerun changes nothing", () => {
    const dir = tempDir("setup-update");
    const agentsBefore = "# Shop API\r\n\r\nUse pnpm.\r\n", agentsAfter = "\r\n## More\r\nKeep this.";
    writeFileSync(join(dir, "AGENTS.md"), `${agentsBefore}${BEGIN}\r\nold text\r\n${END}${agentsAfter}`);
    writeFileSync(join(dir, "CLAUDE.md"), "Say hello first.");
    const ran = cli(["--write"], dir);
    assert.equal(ran.status, 0, ran.stderr);
    const done = "updated the block in AGENTS.md\nadded the block to CLAUDE.md\nchanged: AGENTS.md, CLAUDE.md\n";
    assert.equal(ran.stdout.endsWith(done), true, ran.stdout);
    assert.equal(read(dir, "AGENTS.md"), `${agentsBefore}${blockText("\r\n")}${agentsAfter}`);
    assert.equal(read(dir, "CLAUDE.md"), `Say hello first.\n\n${blockText()}\n`);
    const after = tree(dir);
    const again = cli(["--write"], dir);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /^unchanged: AGENTS\.md\nunchanged: CLAUDE\.md\nchanged: nothing$/m);
    assert.deepEqual(tree(dir), after);
});

test("setup --cwd: works on another folder and leaves the current one alone", () => {
    const here = tempDir("setup-here"), there = tempDir("setup-there");
    const ran = cli(["--write", "--cwd", there], here);
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(read(there, "AGENTS.md"), `${blockText()}\n`);
    assert.deepEqual(readdirSync(here), []);
    const missing = cli(["--cwd", join(there, "gone")], here);
    assert.deepEqual([missing.status, missing.stdout], [2, ""]);
    assert.equal(missing.stderr, `dotime-queue: setup: ${join(there, "gone")}: no such folder\n`);
});

test("setup --write: an AGENTS.md that is a dangling link is not followed, and nothing is created", () => {
    const dir = tempDir("setup-dangling"), elsewhere = tempDir("setup-dangling-elsewhere");
    symlinkSync(join(elsewhere, "made.md"), join(dir, "AGENTS.md"));
    const ran = cli(["--write"], dir);
    assert.equal(ran.status, 1);
    assert.match(ran.stderr, /^dotime-queue: setup: AGENTS\.md: cannot be written \(EEXIST\)$/m);
    assert.deepEqual([readdirSync(elsewhere), existsSync(join(dir, "AGENTS.md"))], [[], false]);
});

test("setup: without --cwd, works in the top folder of the git repository, and says which folder it used", () => {
    const repo = makeRepo(join(tempDir("setup-git"), "shop-api"), { "src/main.txt": "x\n" });
    const ran = cli(["--write"], join(repo, "src"));
    assert.equal(ran.status, 0, ran.stderr);
    const top = `setup: project folder ${realpathSync(repo)} (the top folder of the git repository)\n`;
    assert.equal(ran.stdout.startsWith(top), true, ran.stdout);
    assert.equal(read(repo, "AGENTS.md"), `${blockText()}\n`);
    assert.deepEqual(readdirSync(join(repo, "src")), ["main.txt"]);
    const plain = tempDir("setup-nogit");
    const outside = cli([], plain);
    const here = `setup: project folder ${realpathSync(plain)} (the current folder, which is not in git)\n`;
    assert.equal(outside.stdout.startsWith(here), true, outside.stdout);
    const named = cli(["--cwd", join(repo, "src")], plain);
    assert.equal(named.stdout.startsWith(`setup: project folder ${realpathSync(join(repo, "src"))}\n`), true);
});

test("setup --write: a lone CLAUDE.local.md gets the block, and the note is printed", () => {
    const dir = tempDir("setup-local-cli");
    writeFileSync(join(dir, "CLAUDE.local.md"), OWN);
    const ran = cli(["--write"], dir);
    assert.equal(ran.status, 0, ran.stderr);
    const lines = /^created AGENTS\.md\nadded the block to CLAUDE\.local\.md\nnote: CLAUDE\.local\.md gets/m;
    assert.match(ran.stdout, lines);
    assert.equal(read(dir, "CLAUDE.local.md"), `${OWN}\n${blockText()}\n`);
    assert.equal(read(dir, "AGENTS.md"), `${blockText()}\n`);
});

const asRoot = { skip: isRoot && "root may write a read-only file" };

test("setup --write: a read-only agent file is named, exit 1, and no other file is written", asRoot, () => {
    const dir = tempDir("setup-readonly");
    writeFileSync(join(dir, "AGENTS.md"), OWN);
    writeFileSync(join(dir, "CLAUDE.md"), OWN);
    chmodSync(join(dir, "CLAUDE.md"), 0o444);
    const ran = cli(["--write"], dir);
    assert.deepEqual([ran.status, ran.stdout], [1, ""]);
    const why = "CLAUDE.md: cannot be written (EACCES); make it writable and run setup again";
    assert.equal(ran.stderr, `dotime-queue: setup: ${why}\n`);
    assert.deepEqual([read(dir, "AGENTS.md"), read(dir, "CLAUDE.md")], [OWN, OWN]);
});

test("setup --write: a read-only project folder with no agent file is named, exit 1", asRoot, () => {
    const dir = tempDir("setup-locked");
    mkdirSync(join(dir, "project"));
    chmodSync(join(dir, "project"), 0o555);
    const ran = cli(["--write", "--cwd", join(dir, "project")], dir);
    chmodSync(join(dir, "project"), 0o755);
    assert.equal(ran.status, 1);
    assert.match(ran.stderr, /cannot create AGENTS\.md in it \(EACCES\)/);
    assert.deepEqual(readdirSync(join(dir, "project")), []);
});

test("setup --mcp: prints the generic entry, the Claude Code command and the form without npm link", () => {
    const dir = tempDir("setup-mcp");
    const ran = cli(["--mcp"], dir);
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(ran.stdout.endsWith(`${mcpLines().join("\n")}\n`), true);
    assert.deepEqual(readdirSync(dir), []);
    const lines = mcpLines("/opt/deployontime/mcp/server.mjs");
    const text = lines.join("\n");
    const entry = { mcpServers: { "dotime-queue": { command: "dotime-mcp" } } };
    assert.equal(text.includes(JSON.stringify(entry, null, 2)), true);
    assert.equal(lines.includes("claude mcp add --transport stdio dotime-queue -- dotime-mcp"), true);
    assert.equal(text.includes('"/opt/deployontime/mcp/server.mjs"'), true);
});

test("setup: a misspelled flag, a stray word or a missing value is refused with the usage exit code", () => {
    const dir = tempDir("setup-flags");
    for (const [args, message] of [
        [["--wirte"], "unknown option --wirte"],
        [["--cwd"], "option --cwd needs a value"],
        [["--mcp=yes"], "option --mcp takes no value"],
        [["write"], 'unexpected word "write"'],
    ]) {
        const ran = cli(args, dir);
        assert.deepEqual([ran.status, ran.stdout, ran.stderr], [2, "", `dotime-queue: ${message}\n`], args.join(" "));
    }
    assert.deepEqual(readdirSync(dir), []);
});
