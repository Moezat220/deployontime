// The plan for a folder: which agent file gets the block, which are left alone or refused, and a write that fails
// part way.
import { test } from "node:test";
import assert from "node:assert/strict";
import { linkSync, mkdirSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./testkit.mjs";
import { cli, OWN, read } from "./setup.testkit.mjs";

const { applyPlan, BEGIN, END, planFolder } = await import("./setup.mjs");
const { cmdSetup } = await import("./cli.mjs");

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
