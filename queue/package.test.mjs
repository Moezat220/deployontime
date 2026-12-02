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

test("package: the Linux job runs the real gitleaks on the lowest and the middle Node version, and requires it there", () => {
    const tests = read(".github/workflows/test.yml");
    const linux = tests.slice(tests.indexOf("test-linux:"));
    const step = linux.match(/^      - if: (.+)\n((?:        .*\n)+)/m);
    assert.ok(step, "the Linux job has a step with a condition");
    assert.match(step[2], /GITLEAKS_SHA256: [0-9a-f]{64}/);
    assert.match(step[2], /sha256sum -c -/);
    assert.match(step[2], /REQUIRE_GITLEAKS=1/);
    // The condition is read as written, one "matrix.node == N" per version, joined by "||".
    assert.match(step[1], /^matrix\.node == \d+( \|\| matrix\.node == \d+)*$/);
    assert.deepEqual([...step[1].matchAll(/== (\d+)/g)].map((hit) => Number(hit[1])), [22, 24]);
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
    // Staged only: the workflow never publishes a version directly; a maintainer approves it on npm.
    assert.match(publish, /^\s*- run: npm stage publish --access public$/m);
    assert.equal(/^\s*- run: npm publish\b/m.test(publish), false);
    assert.match(publish, /^\s*- run: npm install --global npm@\d+\.\d+\.\d+$/m, "the npm CLI is an exact version");
});

const { BOX, claVerdict } = await import("../.github/scripts/cla-check.mjs");
const template = read(".github/pull_request_template.md");
const box = template.split("\n").find((line) => line.includes("I have read [CLA.md]"));

test("cla: the owner and bots pass; anyone else passes only with the box ticked", () => {
    const ticked = box.replace("[ ]", "[x]");
    assert.equal(claVerdict({ author: "owner-login", owner: "owner-login", body: "" }).ok, true);
    assert.equal(claVerdict({ author: "dependabot[bot]", owner: "owner-login", body: null }).ok, true);
    assert.equal(claVerdict({ author: "someone", owner: "owner-login", body: template }).ok, false);
    assert.equal(claVerdict({ author: "someone", owner: "owner-login", body: `notes\n\n${ticked}\n` }).ok, true);
    assert.equal(claVerdict({ author: "someone", owner: "owner-login", body: ticked.replace("[x]", "[X]") }).ok, true);
    assert.equal(claVerdict({ author: "someone", owner: "owner-login", body: null }).ok, false);
    assert.equal(claVerdict({ author: "someone", owner: "owner-login", body: `> ${ticked}` }).ok, false, "a quoted box is not a tick");
    assert.equal(claVerdict({ author: undefined, owner: "owner-login", body: ticked }).ok, false);
    assert.match(claVerdict({ author: "someone", owner: "owner-login", body: "" }).reason, /tick the box/);
});

test("cla: the template has exactly one agreement box, unticked, and it links to CLA.md", () => {
    assert.equal(template.split("\n").filter((line) => line.includes("I have read [CLA.md]")).length, 1);
    assert.match(box, /^- \[ \] /);
    assert.equal(BOX.test(box), false);
    assert.match(box, /\(https:\/\/github\.com\/[\w.-]+\/deployontime\/blob\/main\/CLA\.md\)/);
    assert.match(read("CLA.md"), /stays available to everyone in the public repository under the GNU Affero General/);
});

test("cla: the workflow runs on pull_request only, read-only, and reads the check from the default branch", () => {
    const cla = read(".github/workflows/cla.yml");
    assert.equal(/pull_request_target/.test(cla.replace(/^\s*#.*$/gm, "")), false);
    assert.match(cla, /^on:\n  pull_request:\n    types: \[opened, edited, reopened, synchronize\]\n/m);
    assert.match(cla, /^permissions:\n  contents: read\n/m);
    assert.match(cla, /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/);
    assert.match(cla, /persist-credentials: false/);
    assert.equal(/\$\{\{\s*github\.event\.pull_request/.test(cla), false, "no pull request text is put into the workflow");
});
