// Redaction of command words (redact.mjs): redacting twice changes nothing, and the keyed hash of a raw command.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHmac, randomBytes } from "node:crypto";
import { isolateProcess, tempDir, track } from "./testkit.mjs";

isolateProcess("redact");
const { COMMAND_KEY_FILE, commandHash, commandKey, redactArgs } = await import("./redact.mjs");
const { cmdString } = await import("./journal.mjs");

// A made-up value, new on every run, so no real-looking key is ever written down.
const fake = () => `fake${randomBytes(6).toString("hex")}`;

test("redactArgs and commandKey: redacting a redacted command again changes nothing, -u and --user included", () => {
    const parts = ["-u", "--user", "-H", "-t", "-p", "--token", "Authorization:", "Cookie:", "X-Api-Key:", "Bearer", "user:pw",
        "a:b", "--user=me:pw", "TOKEN=x", "https://me:pw@host", "plain", "\"Authorization: x\"", "-u Authorization:", "--user=x",
        "joe --token=x", "admin -p x", "me:pw -t x", "-u joe"];
    const seen = [];
    for (const a of parts) for (const b of parts) for (const c of ["", ...parts.slice(0, 6)]) seen.push(c ? [a, b, c] : [a, b]);
    for (const words of seen) {
        const once = redactArgs(words);
        assert.deepEqual(redactArgs(once), once, JSON.stringify(words));
        const line = cmdString(words);
        assert.equal(commandKey(commandKey(line)), commandKey(line), line);
    }
    assert.equal(commandKey(cmdString(["curl", "--user", "Authorization:"])), 'curl --user "Authorization:***"');
});

test("commandHash: the key is made once, 0600, and the hash tells apart what redaction hides", () => {
    const home = tempDir("redact-home");
    const a = commandHash(home, `npm test -t ${fake()}`), b = commandHash(home, "npm test -t logout");
    assert.match(a, /^[0-9a-f]{32}$/);
    assert.notEqual(a, b);
    assert.equal(commandHash(home, "npm test -t logout"), b, "the same command, the same hash");
    const file = join(home, COMMAND_KEY_FILE);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(readFileSync(file).length, 32);
    assert.notEqual(commandHash(tempDir("redact-other"), "npm test -t logout"), b, "another state folder has its own key");
    assert.equal(commandHash(join(home, "missing", "folder"), "npm test"), null, "no key, no hash");
});

test("commandHash: a key file another process made is read, never replaced", () => {
    const home = tempDir("redact-made");
    const key = randomBytes(32);
    writeFileSync(join(home, COMMAND_KEY_FILE), key, { mode: 0o600 });
    const hash = commandHash(home, "npm test");
    assert.deepEqual(readFileSync(join(home, COMMAND_KEY_FILE)), key);
    assert.equal(hash, createHmac("sha256", key).update("npm test").digest("hex").slice(0, 32));
});

test("redactArgs: a word after -u or --user without a colon is looked at piece by piece", () => {
    const secret = fake();
    assert.deepEqual(redactArgs(["x", "-u", `joe --token=${secret}`]), ["x", "-u", "joe --token=***"]);
    assert.deepEqual(redactArgs(["bash", "-c", "psql -u", `admin -p ${secret}`]), ["bash", "-c", "psql -u", "admin -p ***"]);
    assert.deepEqual(redactArgs(["curl", "--user", `me:${secret} x`]), ["curl", "--user", "me:***"], "a colon: the whole word");
    for (const words of [["x", "-u", "joe --token=abc"], ["bash", "-c", "psql -u", "admin -p hunter2"]]) {
        assert.deepEqual(redactArgs(redactArgs(words)), redactArgs(words));
    }
});

const REDACT = new URL("./redact.mjs", import.meta.url).href;
// Starts count processes at once, each the first of its kind to need the key of home, and gives their hashes of one line.
async function firstProcesses(home, count) {
    const code = `const { commandHash } = await import(${JSON.stringify(REDACT)}); process.stdout.write(String(commandHash(process.argv[1], "npm test")));`;
    const runs = Array.from({ length: count }, () => new Promise((done, fail) => {
        const child = track(spawn(process.execPath, ["--input-type=module", "-e", code, home], { stdio: ["ignore", "pipe", "inherit"] }));
        let out = "";
        child.stdout.on("data", (d) => { out += d; });
        child.on("error", fail);
        child.on("close", () => done(out));
    }));
    return Promise.all(runs);
}

const keyHash = (home) => createHmac("sha256", readFileSync(join(home, COMMAND_KEY_FILE))).update("npm test").digest("hex").slice(0, 32);

test("commandHash: 16 first processes at once all use one key", async () => {
    const home = tempDir("redact-race");
    const hashes = await firstProcesses(home, 16);
    assert.equal(new Set(hashes).size, 1, hashes.join(" "));
    assert.equal(hashes[0], keyHash(home));
    assert.equal(statSync(join(home, COMMAND_KEY_FILE)).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(home), [COMMAND_KEY_FILE], "no temporary file is left");
});

test("commandHash: an empty or cut-off key file left by a process that died is replaced, by one key for all", async () => {
    for (const left of [Buffer.alloc(0), randomBytes(5)]) {
        const home = tempDir("redact-empty");
        const file = join(home, COMMAND_KEY_FILE);
        writeFileSync(file, left, { mode: 0o600 });
        const old = new Date(Date.now() - 60_000);
        utimesSync(file, old, old);
        const hashes = await firstProcesses(home, 16);
        assert.equal(new Set(hashes).size, 1, hashes.join(" "));
        assert.match(hashes[0], /^[0-9a-f]{32}$/);
        assert.equal(readFileSync(file).length, 32);
        assert.equal(hashes[0], keyHash(home));
        assert.equal(statSync(file).mode & 0o777, 0o600);
        assert.deepEqual(readdirSync(home), [COMMAND_KEY_FILE], "no temporary file is left");
    }
});

test("commandHash: a young empty key file, which an older version may still be writing, is replaced only later", () => {
    const home = tempDir("redact-young");
    const file = join(home, COMMAND_KEY_FILE);
    writeFileSync(file, Buffer.alloc(0), { mode: 0o600 });
    const started = Date.now();
    const hash = commandHash(home, "npm test");
    assert.ok(Date.now() - started >= 900, "waited for the writer first");
    assert.equal(hash, keyHash(home));
    assert.equal(readFileSync(file).length, 32);
});
