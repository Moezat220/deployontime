// The files a release is made from agree with each other, and the workflows keep their narrow rights: package.json
// and server.json name the same version, the changelog has its heading, every action is pinned to a commit, and
// only the hand-started publish workflow may ask GitHub for an identity token.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const pkg = JSON.parse(read("package.json"));
const server = JSON.parse(read("server.json"));
const workflows = readdirSync(new URL("../.github/workflows/", import.meta.url)).filter((f) => f.endsWith(".yml"));

test("package: package.json and every version in server.json name the same version", () => {
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.equal(server.version, pkg.version);
    for (const p of server.packages ?? []) assert.equal(p.version, pkg.version, p.identifier);
});

test("package: the changelog has a heading for the version in package.json", () => {
    assert.match(read("CHANGELOG.md"), new RegExp(`^## ${pkg.version.replaceAll(".", "\\.")}$`, "m"));
});

test("package: every action in every workflow is pinned to a full commit", () => {
    for (const file of workflows) {
        for (const [, ref] of read(`.github/workflows/${file}`).matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)) {
            assert.match(ref, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/, `${file}: ${ref}`);
        }
    }
});

test("package: only publish.yml asks for an identity token, and it starts only by hand from the version's tag", () => {
    for (const file of workflows) {
        const text = read(`.github/workflows/${file}`);
        assert.equal(/id-token:\s*write/.test(text), file === "publish.yml", file);
    }
    const publish = read(".github/workflows/publish.yml");
    const on = publish.match(/^on:\n((?:[ \t]+.*\n)+)/m)?.[1] ?? "";
    assert.deepEqual(on.trim().split("\n").map((l) => l.trim()), ["workflow_dispatch:"]);
    assert.match(publish, /"\$GITHUB_REF" != "refs\/tags\/v\$version"/);
    assert.match(publish, /already on npm/);
    assert.match(publish, /^\s*- run: npm test$/m);
});
