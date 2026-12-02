// Checks that docs/HOW-THIS-WAS-BUILT.md claims no more than the repository shows: the checks it lists hold from
// the version they came with, not for every change ever made, and the facts it states agree with the workflow files
// and the changelog. Only files of the checkout are read, so a shallow clone runs these tests too.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const PAGE = read("docs/HOW-THIS-WAS-BUILT.md");
const CHANGELOG = read("CHANGELOG.md");
const TESTS = read(".github/workflows/test.yml");

/** The text of the page's section whose heading starts with the words given. */
function section(text, heading) {
    const at = text.search(new RegExp(`^## ${heading}`, "m"));
    assert.ok(at >= 0, `no section "${heading}"`);
    const end = text.indexOf("\n## ", at + 1);
    return text.slice(at, end < 0 ? text.length : end);
}

/** The changelog's version sections, as { version, unpublished }, newest first. */
function versions(text) {
    return [...text.matchAll(/^## (\d+\.\d+\.\d+)(.*)$/gm)]
        .map((hit) => ({ version: hit[1], unpublished: hit[2].includes("tagged, not published") }));
}
const before = (a, b) => a.split(".").map(Number).reduce((order, part, i) => order || part - b.split(".")[i], 0) < 0;
const published = versions(CHANGELOG).filter((entry) => !entry.unpublished).map((entry) => entry.version);

test("how built: the list of checks is the one at 0.7.0, not a claim about every change ever made", () => {
    assert.doesNotMatch(PAGE, /^## What every change/m);
    assert.match(PAGE, /^## What a change has to pass at version 0\.7\.0$/m);
});

test("how built: the CI sentence states the matrix of test.yml, macOS and Linux on each Node version", () => {
    assert.match(TESTS, /runs-on: macos-latest/);
    assert.match(TESTS, /runs-on: ubuntu-latest/);
    assert.equal([...TESTS.matchAll(/node: \[22, 24, 26\]/g)].length, 2);
    assert.match(section(PAGE, "What a change"), /on macOS and on Linux, each on Node 22, 24 and 26/);
});

test("how built: the page says that the first commits ran no Linux jobs, and the first two no tests at all", () => {
    const notClaimed = section(PAGE, "What this page does not claim");
    assert.match(notClaimed, /test workflow came with the third commit/);
    assert.match(notClaimed, /Linux jobs with the 108th/);
});

test("how built: staging with provenance and a person's approval is claimed from 0.4.0 on, as the changelog says", () => {
    const changelog040 = section(CHANGELOG, "0\\.4\\.0");
    assert.match(changelog040, /from this release on, the hand-started `publish` workflow\s+stages each version/);
    assert.match(changelog040, /goes live only when a maintainer approves it/);
    const checks = section(PAGE, "What a change");
    assert.match(checks, /From version 0\.4\.0 on, a workflow stages each release on npm/);
    assert.match(checks, /From 0\.4\.0 on, a staged version goes live only when a maintainer approves it/);
    assert.doesNotMatch(checks, /^- A workflow stages each release/m);
});

test("how built: the page counts the published versions before 0.4.0 that no workflow staged", () => {
    const early = published.filter((version) => before(version, "0.4.0"));
    assert.deepEqual(early, ["0.3.2", "0.3.0", "0.2.0", "0.1.1", "0.1.0"]);
    // The page gives its numbers at 0.7.0, so later versions are not counted.
    assert.equal(published.filter((version) => !before("0.7.0", version)).length, 11);
    const notClaimed = section(PAGE, "What this page does not claim");
    assert.match(notClaimed, new RegExp(`The ${early.length} versions published before 0\\.4\\.0 `
        + `\\(${[...early].reverse().join(", ").replace(/\./g, "\\.")}\\) were not staged`));
});
