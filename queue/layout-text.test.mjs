// Checks on the text of the code and docs: lines short enough to read, in the tests as well, no doubled blank
// lines, and one row per module in the README's code layout table.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HERE, MCP, MCP_CODE, PRODUCTION, source } from "./layout.testkit.mjs";

const ALL_CODE = readdirSync(HERE).filter((name) => name.endsWith(".mjs"));

test("layout: no line of code or tests is longer than 160 characters, in queue/ and in mcp/", () => {
    assert.equal(MCP_CODE.includes("mcp/tools.mjs") && MCP_CODE.includes("mcp/server.test.mjs"), true);
    const files = [...ALL_CODE.map((name) => [name, join(HERE, name)]), ...MCP_CODE.map((name) => [name, join(MCP, "..", name)])];
    const long = [];
    for (const [name, file] of files) {
        readFileSync(file, "utf8").split("\n").forEach((line, i) => {
            if (line.length > 160) long.push(`${name}:${i + 1} (${line.length})`);
        });
    }
    assert.deepEqual(long, []);
});

test("layout: no line of prose in the README is longer than 120 characters; table rows and code blocks may be", () => {
    const long = [];
    let inCode = false;
    source("README.md").split("\n").forEach((line, i) => {
        if (line.startsWith("```")) inCode = !inCode;
        else if (!inCode && !line.startsWith("|") && line.length > 120) long.push(`README.md:${i + 1} (${line.length})`);
    });
    assert.deepEqual(long, []);
});

/** The text of the newest section of a CHANGELOG: under its first "## " heading, "Unreleased" or a version, up to the
 *  next "## " heading. A CHANGELOG without such a heading throws, so the check of its lines never passes on nothing. */
function newestOf(text) {
    const newest = text.split(/^## /m).slice(1)[0];
    if (newest === undefined) throw new Error("CHANGELOG.md has no \"## \" heading; add one above its entries");
    return newest;
}

test("layout: no line of prose in the newest section of the CHANGELOG is longer than 120 characters", () => {
    const newest = newestOf(readFileSync(join(HERE, "..", "CHANGELOG.md"), "utf8"));
    const long = newest.split("\n").filter((line) => !line.startsWith("|") && line.length > 120).map((line) => line.length);
    assert.deepEqual(long, []);
});

test("layout: a CHANGELOG without a section heading fails the CHANGELOG check with a message that says so", () => {
    assert.throws(() => newestOf("# Changelog\n\n- A line.\n"), {
        message: "CHANGELOG.md has no \"## \" heading; add one above its entries",
    });
    assert.equal(newestOf("# Changelog\n\n## Unreleased\n\n- New.\n\n## 1.2.0\n\n- Old.\n"), "Unreleased\n\n- New.\n\n");
    assert.equal(newestOf("# Changelog\n\n## 1.3.0\n\n- New.\n\n## 1.2.0\n\n- Old.\n"), "1.3.0\n\n- New.\n\n");
});

test("layout: no file has two blank lines in a row", () => {
    const doubled = ALL_CODE.filter((name) => /\n\s*\n\s*\n/.test(source(name).replace(/[ \t]+\n/g, "\n")));
    assert.deepEqual(doubled, []);
});

test("layout: the code layout table in the README has one row per module, and no other", () => {
    const rows = [...source("README.md").matchAll(/^\| `([\w-]+\.mjs)` \|/gm)].map((m) => m[1]).sort();
    assert.deepEqual(rows, [...PRODUCTION, "testkit.mjs"].sort());
});
