import "./testkit.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir } from "./testkit.mjs";
import { appendLine, dropOldTemps, readJson, readOwnFile, STALE_TEMP_MS, tempName, writeJsonAtomic } from "./files.mjs";

test("readJson: the content, or the fallback; only a file that exists but is unusable is reported", () => {
    const dir = tempDir("files"), seen = [], problem = (...args) => seen.push(args);
    writeFileSync(join(dir, "good.json"), '{"slots":3}');
    writeFileSync(join(dir, "broken.json"), "{");
    mkdirSync(join(dir, "folder.json"));
    assert.deepEqual(readJson(join(dir, "good.json"), {}, problem), { slots: 3 });
    assert.deepEqual(readJson(join(dir, "absent.json"), { none: true }, problem), { none: true });
    assert.equal(readJson(join(dir, "broken.json"), null, problem), null);
    assert.equal(readJson(join(dir, "folder.json"), null, problem), null);
    assert.deepEqual(seen, [["invalid"], ["unreadable", "EISDIR"]]);
    assert.equal(readJson(join(dir, "broken.json")), null);
});

test("readJson: a FIFO in place of a settings file is reported as unreadable at once, never waited on", () => {
    const dir = tempDir("files-fifo"), fifo = join(dir, "config.json");
    assert.equal(spawnSync("mkfifo", [fifo]).status, 0, "mkfifo made the FIFO");
    const files = fileURLToPath(new URL("./files.mjs", import.meta.url));
    const script = `const { readJson } = await import(${JSON.stringify(files)}); const seen = [];
        const value = readJson(${JSON.stringify(fifo)}, { fallback: true }, (...args) => seen.push(args));
        process.stdout.write(JSON.stringify({ value, seen }));`;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 10_000 });
    assert.equal(child.signal, null, "the read returned instead of waiting for a writer");
    assert.deepEqual(JSON.parse(child.stdout), { value: { fallback: true }, seen: [["unreadable", "not a regular file"]] });
});

test("readJson: a settings file that is a link to a regular file is still read", () => {
    const dir = tempDir("files-link");
    writeFileSync(join(dir, "real.json"), '{"slots":2}');
    symlinkSync(join(dir, "real.json"), join(dir, "config.json"));
    assert.deepEqual(readJson(join(dir, "config.json"), {}), { slots: 2 });
});

test("writeJsonAtomic: creates the folder, writes the whole value and leaves no temporary file", () => {
    const dir = tempDir("files"), file = join(dir, "deep", "state.json");
    writeJsonAtomic(file, { streak: 2 });
    writeJsonAtomic(file, { streak: 3 }, 1);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { streak: 3 });
    assert.deepEqual(readdirSync(join(dir, "deep")), ["state.json"]);
    assert.equal(tempName(file).endsWith(".json"), false);
});

test("writeJsonAtomic: throws when the file cannot be written", () => {
    const blocker = join(tempDir("files"), "plain-file");
    writeFileSync(blocker, "");
    assert.throws(() => writeJsonAtomic(join(blocker, "state.json"), {}));
});

test("writeJsonAtomic: removes its temporary file when the move into place fails", () => {
    const dir = tempDir("files"), file = join(dir, "health.json");
    mkdirSync(join(file, "taken"), { recursive: true });
    assert.throws(() => writeJsonAtomic(file, { at: 1 }));
    assert.deepEqual(readdirSync(dir), ["health.json"]);
});

test("appendLine: adds to the end, creating the folder, and is false instead of throwing on failure", () => {
    const dir = tempDir("files"), file = join(dir, "logs", "notify.log");
    assert.equal(appendLine(file, "one\n"), true);
    assert.equal(appendLine(file, "two\n"), true);
    assert.equal(readFileSync(file, "utf8"), "one\ntwo\n");
    const blocker = join(dir, "plain-file");
    writeFileSync(blocker, "");
    assert.equal(appendLine(join(blocker, "notify.log"), "three\n"), false);
});

test("appendLine: never writes through a link, and the file the link names is left unchanged", () => {
    const dir = tempDir("files-append-link"), other = join(dir, "other.txt"), journal = join(dir, "journal.jsonl");
    writeFileSync(other, "keep\n");
    symlinkSync(other, journal);
    assert.equal(appendLine(journal, '{"v":1}\n'), false);
    assert.equal(readFileSync(other, "utf8"), "keep\n");
});

test("appendLine: a cut-off last line gets its line feed first, so the new line stays whole", () => {
    const dir = tempDir("files-append-cut"), journal = join(dir, "journal.jsonl");
    writeFileSync(journal, '{"v":1,"label":"partial"');
    assert.equal(appendLine(journal, '{"v":1,"label":"whole"}\n'), true);
    const lines = readFileSync(journal, "utf8").split("\n");
    assert.deepEqual(lines, ['{"v":1,"label":"partial"', '{"v":1,"label":"whole"}', ""]);
    assert.deepEqual(JSON.parse(lines[1]), { v: 1, label: "whole" });
    assert.equal(appendLine(journal, '{"v":1,"label":"next"}\n'), true);
    assert.equal(readFileSync(journal, "utf8").split("\n").length, 4, "a whole last line gets no extra line feed");
});

test("dropOldTemps: removes only the temporary files of that file that are older than STALE_TEMP_MS", () => {
    const dir = tempDir("files-temp"), file = join(dir, "settings.json");
    const now = Date.now(), old = new Date(now - STALE_TEMP_MS - 1000);
    for (const name of ["settings.json", "settings.json.tmp-501", "settings.json.tmp-502", "journal.json.tmp-503"]) {
        writeFileSync(join(dir, name), "{}");
    }
    for (const name of ["settings.json", "settings.json.tmp-501", "journal.json.tmp-503"]) utimesSync(join(dir, name), old, old);
    dropOldTemps(file, now);
    assert.deepEqual(readdirSync(dir).sort(), ["journal.json.tmp-503", "settings.json", "settings.json.tmp-502"]);
    dropOldTemps(join(dir, "absent", "settings.json"), now);
});

test("writeJsonAtomic and appendLine: new files are 0600 in new 0700 folders, and an old 0644 file is made 0600", () => {
    const dir = join(tempDir("files-modes"), "state");
    const mode = (path) => statSync(path).mode & 0o777;
    writeJsonAtomic(join(dir, "slots", "slot-0.json"), { pid: 1 });
    assert.deepEqual([mode(join(dir, "slots")), mode(join(dir, "slots", "slot-0.json"))], [0o700, 0o600]);
    writeJsonAtomic(join(dir, "kept.json"), { pid: 1 }, undefined, 0o640);
    assert.equal(mode(join(dir, "kept.json")), 0o640, "a mode asked for is kept");
    assert.equal(appendLine(join(dir, "logs", "notify.log"), "one\n"), true);
    assert.deepEqual([mode(join(dir, "logs")), mode(join(dir, "logs", "notify.log"))], [0o700, 0o600]);
    const old = join(dir, "journal.jsonl");
    writeFileSync(old, "old\n");
    chmodSync(old, 0o644);
    assert.equal(appendLine(old, "new\n"), true);
    assert.deepEqual([mode(old), readFileSync(old, "utf8")], [0o600, "old\nnew\n"]);
});

test("readOwnFile: another user's file is refused, unless anyOwner asks for a file the system keeps", () => {
    const dir = tempDir("files-owner");
    writeFileSync(join(dir, "note"), "text\n");
    assert.deepEqual(readOwnFile(join(dir, "note"), 100), { text: "text\n" });
    assert.deepEqual(readOwnFile(join(dir, "note"), 100, { uid: 4_000_000 }), { problem: "another user's" });
    assert.deepEqual(readOwnFile(join(dir, "note"), 100, { uid: 4_000_000, anyOwner: true }), { text: "text\n" });
    assert.deepEqual(readOwnFile(join(dir, "note"), 3, { anyOwner: true }), { problem: "too large" });
});
