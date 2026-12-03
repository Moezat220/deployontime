// Checks on the shape of the code itself. Settings, file locations and the time zone are read in the entry points
// only (the modules that end by running main() when started as a script), and handed down from there: a library
// function that read them by itself would read config.json again on every call. The other layout checks are in
// layout-text, layout-imports and layout-size.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { cleanEnv, tempDir } from "./testkit.mjs";
import { code, HERE, PRODUCTION, source } from "./layout.testkit.mjs";

const isEntryPoint = (text) => text.includes("isMainModule(import.meta.url)");

const HIDDEN_READ = /(?<![\w.])(loadSettings|paths|timeZone|homeDir)\s*\(/g;

/** The hidden reads in a module's code, as "name: call()". In an entry point only the body of main() may read; code
 *  above main() and code below its closing brace may not. */
function hiddenReads(name, text) {
    const body = code(text);
    const mainAt = isEntryPoint(body) ? body.search(/^(export )?(async )?function main\(/m) : -1;
    const mainEnd = mainAt < 0 ? -1 : body.indexOf("\n}", mainAt);
    const inMain = (at) => mainAt >= 0 && at > mainAt && at < mainEnd;
    return [...body.matchAll(HIDDEN_READ)].filter((hit) => !inMain(hit.index)).map((hit) => `${name}: ${hit[1]}()`);
}

test("layout: only an entry point's main() reads the settings, the state folder or the zone", () => {
    assert.equal(PRODUCTION.includes("settings.mjs") && PRODUCTION.includes("cli.mjs"), true);
    const found = PRODUCTION.filter((file) => file !== "settings.mjs").flatMap((name) => hiddenReads(name, source(name)));
    assert.deepEqual(found, []);
});

test("layout: a read above main(), or in a helper below it, is found", () => {
    const entry = [
        "const early = paths();",
        "async function main() {",
        "    const files = paths();",
        "    return helper(files);",
        "}",
        "function helper() { return timeZone(); }",
        "if (isMainModule(import.meta.url)) await main();",
    ].join("\n");
    assert.deepEqual(hiddenReads("entry.mjs", entry), ["entry.mjs: paths()", "entry.mjs: timeZone()"]);
    assert.deepEqual(hiddenReads("library.mjs", "export const zone = () => timeZone();"), ["library.mjs: timeZone()"]);
});

test("layout: importing every module reads no config file", () => {
    const home = tempDir("layout-home");
    mkdirSync(join(home, "config.json"));
    const imports = PRODUCTION.map((name) => `await import(${JSON.stringify(join(HERE, name))});`).join(" ");
    const options = { env: cleanEnv(home), encoding: "utf8", timeout: 60_000 };
    const ran = spawnSync(process.execPath, ["--input-type=module", "-e", imports], options);
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(ran.stderr, "");
});
