// The words review takes: bad ones exit 2, --base and the command from dotime.release.json, run --kind review,
// and the minimal review command of the README.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { git as testGit, tempDir } from "./testkit.mjs";
import { calls, cli, head, journal, newCommit, review, sandbox, setPlan } from "./review.testkit.mjs";

// ---- bad words ----

test("review: a bad --base, a bad --fail-on, no command, a missing command after -- and a folder outside git exit 2 and run nothing", async () => {
    const box = sandbox();
    const blob = testGit(box.repo, "rev-parse", "HEAD:notes.txt").trim();
    const bad = [
        [["--base", "-x"], /--base: "-x" names no commit/],
        [["--base=--upload-pack=x"], /--base: "--upload-pack=x" names no commit/],
        [["--base", "--upload-pack=x"], /option --base needs a value/],
        [["--base", blob], /names no commit/],
        [["--base", "no-such-branch"], /names no commit/],
        [["--fail-on", "moderate"], /--fail-on wants one of low, medium, high, critical/],
        [["--max-wait", "soon"], /--max-wait/],
        [["--label", "shop: a\nb"], /--label must not contain line breaks/],
        [["--nope"], /unknown option --nope/],
    ];
    for (const [words, why] of bad) {
        const ran = await review(box, words);
        assert.equal(ran.code, 2, `${words.join(" ")}: ${ran.stderr}`);
        assert.match(ran.stderr, why, words.join(" "));
    }
    const none = await cli(box, ["review"]).done;
    assert.equal(none.code, 2);
    assert.match(none.stderr, /review: no review command: give one after --, or set review\.command in dotime\.release\.json/);
    const empty = await cli(box, ["review", "--"]).done;
    assert.equal(empty.code, 2);
    assert.match(empty.stderr, /review: no command after --/);
    const outside = { ...box, repo: tempDir("review-outside") };
    const notGit = await review(outside);
    assert.equal(notGit.code, 2);
    assert.match(notGit.stderr, /review: this folder is not in a git repository/);
    assert.deepEqual(calls(box), []);
    assert.deepEqual(journal(box), []);
});

test("review: --base names a full commit for the command; the result line shows it", async () => {
    const box = sandbox();
    const first = head(box);
    newCommit(box, "second\n");
    const ran = await review(box, ["--base", "HEAD~1"]);
    assert.equal(ran.code, 0, ran.stderr);
    assert.equal(calls(box)[0].base, first);
    assert.match(ran.stdout, new RegExp(`; base ${first.slice(0, 8)}$`, "m"));
    assert.equal(journal(box)[0].review.base, first);
});

test("review: without --, the command is review.command of dotime.release.json as HEAD holds it, not the working copy", async () => {
    const box = sandbox();
    const committed = { deploy: ["true"], review: { command: [...box.command, "committed"], failOn: "critical" } };
    writeFileSync(join(box.repo, "dotime.release.json"), JSON.stringify(committed));
    testGit(box.repo, "add", "dotime.release.json");
    testGit(box.repo, "commit", "-q", "-m", "config");
    writeFileSync(join(box.repo, "dotime.release.json"), JSON.stringify({ ...committed, review: { command: [...box.command, "working"] } }));
    setPlan(box, { write: { findings: [{ severity: "high", title: "below critical" }] } });
    const ran = await cli(box, ["review"]).done;
    assert.equal(ran.code, 0, ran.stderr);
    assert.deepEqual(calls(box).map((c) => c.argv), [["committed"]]);
    assert.match(ran.stdout, /fail-on critical;/);

    const brokenConfig = JSON.stringify({ deploy: ["true"], review: { command: ["x"], extra: 1 } });
    const broken = sandbox({ files: { "notes.txt": "x\n", "dotime.release.json": brokenConfig } });
    const bad = await cli(broken, ["review"]).done;
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /dotime\.release\.json: review\.extra is not a known field; review has command and failOn/);
});

// ---- the README ----

test("README: the minimal review command, saved as scripts/review.mjs, gives review: pass", async () => {
    const readme = readFileSync(fileURLToPath(new URL("./README.md", import.meta.url)), "utf8");
    const from = readme.indexOf("A minimal review command");
    assert.notEqual(from, -1);
    const example = /```js\n([\s\S]*?)```/.exec(readme.slice(from));
    assert.match(readme.slice(from, from + example.index), /`scripts\/review\.mjs`/, "the text names the file");
    const box = sandbox({ files: { "notes.txt": "first\n", "scripts/review.mjs": example[1] } });
    const ran = await cli(box, ["review", "--", "node", "scripts/review.mjs"]).done;
    assert.equal(ran.code, 0, `${ran.stdout}\n${ran.stderr}`);
    assert.match(ran.stdout, /^review: pass; findings: critical 0, high 0, medium 0, low 0; fail-on high; /m);
});

// ---- the kind and the journal rows ----

test("review: run --kind review is refused with exit 2, so only dotime-queue review sets the kind", async () => {
    const box = sandbox();
    const ran = await cli(box, ["run", "--kind", "review", "--label", "shop: review", "--", "true"]).done;
    assert.equal(ran.code, 2, ran.stderr);
    assert.match(ran.stderr, /--kind must be one of/);
    assert.deepEqual(journal(box), []);
});
