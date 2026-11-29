import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, readSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanEnv, tempDir } from "./testkit.mjs";
import { journalWarning, readWindow, reportRows, runWindowMs } from "./journal-window.mjs";
import { DEFAULTS } from "./settings.mjs";

const DAY = 86_400_000, HOUR = 3_600_000;
const NOW = Date.UTC(2031, 3, 7, 9, 0);
const iso = (ms) => new Date(ms).toISOString();
const line = (endedAt, fields = {}) => `${JSON.stringify({ label: "shop-api: unit tests", outcome: "ran", exit: 0, endedAt: iso(endedAt), ...fields })}\n`;

/** readSync that counts the bytes it read, for the fs option. */
function counting() {
    const seen = { bytes: 0, reads: 0 };
    return { seen, fs: { readSync: (...args) => { const n = readSync(...args); seen.bytes += n; seen.reads += 1; return n; } } };
}

test("runWindowMs: the largest of the run-limit, flaky and fail-stop windows", () => {
    assert.equal(runWindowMs(DEFAULTS), 14 * DAY);
    assert.equal(runWindowMs({ ...DEFAULTS, flakyWindowDays: 30 }), 30 * DAY);
    assert.equal(runWindowMs({ flakyWindowDays: 1, limits: { windowDays: 1, failWindowHours: 48 } }), 48 * HOUR);
});

test("readWindow: reads from the end only as far back as the window, a day of slack included, and keeps the file order", () => {
    const file = join(tempDir("window"), "journal.jsonl");
    let old = "";
    for (let i = 0; i < 5000; i++) old += line(NOW - 60 * DAY + i * 1000, { cmd: `npm test -- part ${i}` });
    writeFileSync(file, old);
    const recent = [line(NOW - 3 * DAY, { exit: 1 }), line(NOW - 2 * HOUR), line(NOW - HOUR, { exit: 4 })].join("");
    appendFileSync(file, recent);
    const { seen, fs } = counting();
    const read = readWindow(file, { since: NOW - 14 * DAY, chunk: 4096, fs });
    assert.deepEqual(read.rows.map((r) => r.exit), [1, 0, 4]);
    assert.deepEqual([read.complete, read.problem, read.reachedAt], [true, null, NOW - 3 * DAY]);
    assert.equal(read.bytes, seen.bytes);
    assert.ok(seen.bytes <= Buffer.byteLength(recent) + 4096, `read ${seen.bytes} bytes of ${old.length + recent.length}`);
    assert.equal(readWindow(file).rows.length, 5003, "without since the whole journal is read");
});

test("readWindow: a line of JSON that is not an object is no row", () => {
    const file = join(tempDir("window"), "journal.jsonl");
    writeFileSync(file, `null\n7\n[1]\n"s"\n${line(NOW - HOUR, { exit: 2 })}true\n`);
    assert.deepEqual(readWindow(file).rows.map((r) => r.exit), [2]);
    assert.deepEqual(readWindow(file, { since: NOW - DAY }).rows.map((r) => r.exit), [2]);
});

test("readWindow: lines cut by chunk edges, text in several bytes, a last line without its newline and text that is not JSON", () => {
    const file = join(tempDir("window"), "journal.jsonl");
    const labels = ["café: build ✓", "shop-api: lint", "docs-site: e2e — nightly"];
    writeFileSync(file, `${line(NOW - 3, { label: labels[0] })}not json\n\n${line(NOW - 2, { label: labels[1] })}`
        + `${line(NOW - 1, { label: labels[2] }).trimEnd()}`);
    for (const chunk of [1, 3, 7, 64, 1 << 20]) {
        assert.deepEqual(readWindow(file, { chunk }).rows.map((r) => r.label), labels, `chunk ${chunk}`);
    }
});

test("readWindow: a missing file is an empty journal; one that cannot be read says why and is no empty journal", () => {
    const dir = tempDir("window");
    assert.deepEqual(readWindow(join(dir, "none.jsonl")), { rows: [], bytes: 0, complete: true, reachedAt: null, problem: null });
    const denied = { openSync: () => { throw Object.assign(new Error("permission denied"), { code: "EACCES" }); } };
    const read = readWindow(join(dir, "journal.jsonl"), { fs: denied });
    assert.deepEqual([read.rows, read.complete, read.problem], [[], false, "cannot be read (EACCES)"]);
    const broken = { readSync: () => { throw Object.assign(new Error("i/o error"), { code: "EIO" }); } };
    writeFileSync(join(dir, "journal.jsonl"), line(NOW));
    assert.equal(readWindow(join(dir, "journal.jsonl"), { fs: broken }).problem, "cannot be read (EIO)");
    assert.equal(readWindow(dir).problem?.startsWith("cannot be read ("), true, "a folder in place of the file");
});

test("readWindow: a window larger than maxBytes is read up to the cap from the newest line back, and says it is not whole", () => {
    const file = join(tempDir("window"), "journal.jsonl");
    let text = "";
    for (let i = 0; i < 400; i++) text += line(NOW - (400 - i) * 60_000, { exit: i });
    writeFileSync(file, text);
    const { seen, fs } = counting();
    const read = readWindow(file, { since: NOW - DAY, maxBytes: 4096, chunk: 1000, fs });
    assert.equal(read.complete, false);
    assert.ok(seen.bytes <= 4096 && read.bytes === seen.bytes);
    assert.equal(read.rows.at(-1).exit, 399, "the newest line is read");
    assert.equal(read.reachedAt, Date.parse(read.rows[0].endedAt));
    const warning = journalWarning(read, file, { tz: "UTC", what: "no run is skipped on a pass stamp" });
    assert.equal(warning, `journal: ${file} holds more in the window than the 4096 bytes read at most; only its newest lines were `
        + `read, back to ${read.rows[0].endedAt.slice(0, 10)} ${read.rows[0].endedAt.slice(11, 16)} UTC; no run is skipped on a pass stamp; `
        + "hint: move the journal away to start a new one");
    assert.equal(journalWarning(readWindow(file), file, {}), null, "a whole read gives no warning");
    const unread = journalWarning({ problem: "cannot be read (EACCES)" }, file, { what: "the counts leave out what was not read" });
    assert.equal(unread, `journal: ${file} cannot be read (EACCES); the counts leave out what was not read; `
        + "hint: check the file, or move it away to start a new one");
});

test("reportRows: the rows from since on, and the warning handed on once when the read was not whole", () => {
    const file = join(tempDir("window"), "journal.jsonl");
    writeFileSync(file, line(NOW - 30 * DAY) + line(NOW - HOUR));
    const warned = [];
    assert.deepEqual(reportRows(file, NOW - 7 * DAY, { warn: (w) => warned.push(w) }).rows.length, 1);
    assert.deepEqual(warned, []);
    const denied = { openSync: () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); } };
    const read = reportRows(file, NOW - 7 * DAY, { warn: (w) => warned.push(w), options: { fs: denied } });
    assert.deepEqual([read.rows, warned.length, warned[0] === read.warning], [[], 1, true]);
});

test("readWindow: one line with a clock far in the past does not end the read, and the whole window comes back", () => {
    const file = join(tempDir("window"), "journal.jsonl");
    writeFileSync(file, line(NOW - HOUR, { exit: 1 }) + line(NOW - 30 * 60_000, { exit: 2 }) + line(Date.UTC(2001, 0, 1), { exit: 9 })
        + line(NOW - 60_000, { exit: 3 }));
    for (const chunk of [4096, 1 << 20]) {
        const read = readWindow(file, { since: NOW - 14 * DAY, chunk });
        assert.deepEqual(read.rows.map((r) => r.exit), [1, 2, 3], `chunk ${chunk}`);
        assert.deepEqual([read.complete, read.problem, journalWarning(read, file, {})], [true, null, null]);
    }
});

test("readWindow: lines in the day of slack before since are read past but not returned", () => {
    const file = join(tempDir("window"), "journal.jsonl");
    writeFileSync(file, line(NOW - 20 * DAY, { exit: 7 }) + line(NOW - 14 * DAY - 12 * HOUR, { exit: 8 }) + line(NOW - 14 * DAY + HOUR, { exit: 1 })
        + line(NOW - HOUR, { exit: 2 }));
    const read = readWindow(file, { since: NOW - 14 * DAY });
    assert.deepEqual(read.rows.map((r) => r.exit), [1, 2]);
    assert.equal(read.complete, true);
});

test("readWindow: wrong-clock lines filling more than half a chunk are skipped and do not end the read", () => {
    const file = join(tempDir("window"), "journal.jsonl");
    let wrong = "";
    for (let i = 0; i < 900; i++) wrong += line(Date.UTC(2001, 0, 1) + i * 1000, { exit: 9 });
    writeFileSync(file, line(NOW - HOUR, { exit: 1 }) + line(NOW - 30 * 60_000, { exit: 2 }) + wrong + line(NOW - 60_000, { exit: 3 }));
    assert.ok(wrong.length > 4096 / 2);
    for (const chunk of [4096, 1 << 20]) {
        const read = readWindow(file, { since: NOW - 14 * DAY, now: NOW, chunk });
        assert.deepEqual(read.rows.map((r) => r.exit), [1, 2, 3], `chunk ${chunk}`);
        assert.deepEqual([read.complete, read.problem, journalWarning(read, file, {})], [true, null, null], `chunk ${chunk}`);
    }
    // The byte cap still ends a read through them, with the warning.
    const capped = readWindow(file, { since: NOW - 14 * DAY, now: NOW, chunk: 4096, maxBytes: 8192 });
    assert.deepEqual([capped.rows.map((r) => r.exit), capped.complete], [[3], false]);
    assert.match(journalWarning(capped, file, {}), /holds more in the window than the 8192 bytes read at most/);
});

test("readWindow: lines close below the window, within a window length, still end the read", () => {
    const file = join(tempDir("window"), "journal.jsonl");
    let old = "";
    for (let i = 0; i < 900; i++) old += line(NOW - 20 * DAY + i * 1000, { exit: 9 });
    writeFileSync(file, line(Date.UTC(2001, 0, 1), { exit: 8 }) + old + line(NOW - HOUR, { exit: 1 }));
    const { seen, fs } = counting();
    const read = readWindow(file, { since: NOW - 14 * DAY, now: NOW, chunk: 4096, fs });
    assert.deepEqual([read.rows.map((r) => r.exit), read.complete], [[1], true]);
    assert.ok(seen.bytes <= 2 * 4096, `read ${seen.bytes} bytes of ${old.length}`);
});

/** Runs code (an ES module body) in a child node with a time limit, so a read that waits forever fails the test
 *  instead of stopping it; gives what the code printed. */
function inChild(code) {
    const ran = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 20_000 });
    assert.equal(ran.signal, null, "the read did not wait on the FIFO");
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim();
}
/** A FIFO at a new path in a new folder. */
function fifo(name) {
    const path = join(tempDir(name), "fifo");
    const made = spawnSync("mkfifo", [path]);
    assert.equal(made.status, 0, "mkfifo is there");
    return path;
}

test("readWindow: a FIFO or a link in place of the journal is reported as not a regular file, and is never waited on", () => {
    const pipe = fifo("window-fifo");
    const mod = JSON.stringify(new URL("./journal-window.mjs", import.meta.url).href);
    const said = inChild(`import { readWindow } from ${mod}; console.log(readWindow(${JSON.stringify(pipe)}).problem);`);
    assert.equal(said, "cannot be read (it is not a regular file)");
    const dir = tempDir("window-link"), real = join(dir, "elsewhere.jsonl"), link = join(dir, "journal.jsonl");
    writeFileSync(real, line(NOW));
    symlinkSync(real, link);
    const got = readWindow(link, { now: NOW });
    assert.deepEqual([got.rows, got.complete, typeof got.problem], [[], false, "string"]);
});

test("history and run do not wait on a FIFO in place of the journal", () => {
    const home = tempDir("window-cli");
    writeFileSync(join(home, "config.json"), JSON.stringify({ pollMs: 60,
        health: { loadPerCore: 1000, minFreeMemPct: 0, minFreeDiskGB: 0, minBatteryPct: 0 } }));
    assert.equal(spawnSync("mkfifo", [join(home, "journal.jsonl")]).status, 0);
    const cli = fileURLToPath(new URL("./cli.mjs", import.meta.url));
    for (const words of [["history"], ["run", "--label", "shop-api: unit tests", "--", process.execPath, "-e", "0"]]) {
        const ran = spawnSync(process.execPath, [cli, ...words], { cwd: home, env: cleanEnv(home), encoding: "utf8", timeout: 60_000 });
        assert.equal(ran.signal, null, `${words[0]} did not wait on the FIFO`);
        assert.notEqual(ran.status, null, words[0]);
    }
});
