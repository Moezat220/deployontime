// The setup command started as a script in a temp project folder: dry run, --write, --cwd, --mcp, read-only files
// and bad words.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeRepo, tempDir } from "./testkit.mjs";
import { cli, home, OWN, read } from "./setup.testkit.mjs";

const { BEGIN, blockText, END, mcpLines } = await import("./setup.mjs");

// The files in dir with their text, so a test can tell that nothing changed.
const tree = (dir) => Object.fromEntries(readdirSync(dir).sort().map((name) => [name, read(dir, name)]));
const isRoot = process.getuid?.() === 0;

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
