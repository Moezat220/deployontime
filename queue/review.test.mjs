// End-to-end tests of `dotime-queue review` through the real cli.mjs: the results, what a verdict maps to and
// which verdicts cannot be trusted. The other parts of review and its release step have files of their own.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { git as testGit, tempDir } from "./testkit.mjs";
import { calls, cli, head, journal, readText, review, sandbox, verdictFolders } from "./review.testkit.mjs";

/** A pass verdict as text that is `bytes` long once "@COMMIT@" stands for a full SHA-1 commit: JSON may end in spaces. */
const sized = (bytes) => {
    const text = '{"commit":"@COMMIT@","verdict":"pass"}';
    return text + " ".repeat(bytes - (text.length - "@COMMIT@".length + 40));
};

// ---- results ----

test("review: a pass verdict on exit 0 is exit 0, kind review, the default label, and the variables the command gets", async () => {
    const box = sandbox({ plan: { write: { reviewer: "example-reviewer", findings: [{ severity: "low", title: "naming", file: "src/a.js", line: 3 }] } } });
    const ran = await review(box);
    assert.equal(ran.code, 0, ran.stderr);
    const sha = head(box);
    assert.match(ran.stdout, /^finding: low, naming, src\/a\.js:3$/m);
    assert.match(ran.stdout, new RegExp(`^review: pass; findings: critical 0, high 0, medium 0, low 1; fail-on high; commit ${sha.slice(0, 8)}; `
        + "base none; reviewer example-reviewer$", "m"));
    const [call] = calls(box);
    assert.equal(call.commit, sha);
    assert.equal(call.base, "");
    assert.equal(call.cwd, testGit(box.repo, "rev-parse", "--show-toplevel").trim());
    assert.match(call.verdict, /verdict\.json$/);
    assert.equal(call.verdict.startsWith(box.home), true, "the verdict folder is under the state folder");
    assert.equal(call.verdict.startsWith(box.repo), false);
    const [row] = journal(box);
    assert.equal(row.label, "shop: review");
    assert.equal(row.kind, "review");
    assert.equal(row.exit, 0);
    assert.deepEqual(row.review, {
        verdict: "pass", critical: 0, high: 0, medium: 0, low: 1, commit: sha, base: null, failOn: "high", reviewer: "example-reviewer",
    });
    assert.equal(readText(join(box.home, "journal.jsonl")).includes("naming"), false, "no finding text in the journal");
    assert.deepEqual(verdictFolders(box), []);
});

test("review: verdict fail is exit 1, class review; a finding at or above fail-on is 1; one below it is 0", async () => {
    const failed = sandbox({ plan: { write: { verdict: "fail" } } });
    const fail = await review(failed);
    assert.equal(fail.code, 1, fail.stderr);
    assert.match(fail.stdout, /^review: fail; findings: critical 0, high 0, medium 0, low 0; fail-on high;/m);
    const [row] = journal(failed);
    assert.equal(row.review.verdict, "fail");
    assert.deepEqual(row.reason, { class: "review" });
    assert.deepEqual(verdictFolders(failed), [], "the private folders are gone after a failing review");

    const high = sandbox({ plan: { write: { findings: [{ severity: "high", title: "unchecked input", file: "api/x.js", line: 9 }] } } });
    const atLimit = await review(high);
    assert.equal(atLimit.code, 1, atLimit.stderr);
    assert.match(atLimit.stdout, /^finding: high, unchecked input, api\/x\.js:9$/m);
    assert.match(atLimit.stdout, /^review: fail; findings: critical 0, high 1, medium 0, low 0; fail-on high;/m);
    // The row says fail with its exit 1; the command's own word pass is kept as commandVerdict.
    const [highRow] = journal(high);
    assert.deepEqual([highRow.exit, highRow.review.verdict, highRow.review.commandVerdict], [1, "fail", "pass"]);
    assert.equal(row.review.commandVerdict, undefined, "a verdict fail on exit 1 needs no other word");

    const medium = sandbox({ plan: { write: { findings: [{ severity: "medium", title: "long function" }] } } });
    const below = await review(medium);
    assert.equal(below.code, 0, below.stderr);
    assert.match(below.stdout, /^finding: medium, long function$/m);
    const stricter = await review(medium, ["--fail-on", "medium"]);
    assert.equal(stricter.code, 1, stricter.stderr);
    assert.match(stricter.stdout, /fail-on medium;/);

    const critical = sandbox({ plan: { write: { findings: [{ severity: "critical", title: "open door" }, { severity: "low", title: "naming" }] } } });
    const above = await review(critical);
    assert.equal(above.code, 1, above.stderr);
    assert.match(above.stdout, /^review: fail; findings: critical 1, high 0, medium 0, low 1; fail-on high;/m);
    const aboveLow = await review(critical, ["--fail-on", "low"]);
    assert.equal(aboveLow.code, 1, aboveLow.stderr);
    const atTop = sandbox({ plan: { write: { findings: [{ severity: "high", title: "unchecked input" }] } } });
    assert.equal((await review(atTop, ["--fail-on", "critical"])).code, 0, "a finding below fail-on critical passes");
});

test("review: command exit 0 with verdict fail is 1, never a pass", async () => {
    const box = sandbox({ plan: { write: { verdict: "fail", findings: [{ severity: "critical", title: "key in code" }] }, exit: 0 } });
    const ran = await review(box);
    assert.equal(ran.code, 1, ran.stderr);
    assert.match(ran.stdout, /critical 1, high 0, medium 0, low 0/);
    assert.deepEqual(verdictFolders(box), [], "the private folders are gone after a failing review");
});

test("review: every verdict that cannot be trusted is not checked, exit 4, class not-checked, and none blocks", async () => {
    const probe = sandbox();
    const sha = head(probe);
    const passFile = join(tempDir("review-prepared"), "pass.json");
    writeFileSync(passFile, JSON.stringify({ commit: sha, verdict: "pass", findings: [] }));
    const big = JSON.stringify({ commit: "x", verdict: "pass", reviewer: "r".repeat(300 * 1024) });
    const many = Array.from({ length: 201 }, (_, i) => ({ severity: "low", title: `t${i}` }));
    const cases = [
        ["no file", { exit: 0 }, /no verdict file/],
        ["a link to a pass file", { write: "link", target: passFile }, /not a regular file/],
        ["a FIFO", { write: "fifo" }, /not a regular file/],
        ["a folder", { write: "folder" }, /not a regular file/],
        ["over 256 KB", { write: "text", text: big }, /larger than 256 KB/],
        ["one byte over 256 KB", { write: "text", text: sized(256 * 1024 + 1) }, /larger than 256 KB/],
        ["over 200 findings", { write: { findings: many } }, /more than 200 findings/],
        ["a field given twice", { write: "text", text: '{"commit":"@COMMIT@","verdict":"fail","verdict":"pass"}' }, /verdict is given twice/],
        ["a field given twice, once escaped", {
            write: "text", text: '{"commit":"@COMMIT@","verdict":"fail","\\u0076erdict":"pass"}',
        }, /verdict is given twice/],
        ["a field of a finding given twice", {
            write: "text", text: '{"commit":"@COMMIT@","verdict":"pass","findings":[{"severity":"critical","title":"t","severity":"low"}]}',
        }, /severity is given twice/],
        ["findings that are null", { write: { findings: null } }, /findings are not a list/],
        ["not JSON", { write: "text", text: "{ verdict: pass" }, /not JSON/],
        ["an array", { write: "text", text: "[]" }, /not one JSON object/],
        ["an extra field", { write: { score: 10 } }, /score is not a known field/],
        ["an extra field in a finding", { write: { findings: [{ severity: "low", title: "t", note: "n" }] } }, /findings\[0\]\.note is not a known field/],
        ["an unknown severity", { write: { findings: [{ severity: "urgent", title: "t" }] } }, /findings\[0\]\.severity/],
        ["a commit that does not match", { write: { commit: "0".repeat(40) } }, /is for commit 00000000, not/],
        ["pass with command exit 1", { write: {}, exit: 1 }, /exited 1 with verdict pass/],
    ];
    const check = async ([name, plan, why]) => {
        const box = sandbox({ plan });
        const ran = await review(box);
        assert.equal(ran.code, 4, `${name}: ${ran.stderr}`);
        assert.match(ran.stdout, /^review: not checked: /m, name);
        assert.match(ran.stdout, why, name);
        assert.doesNotMatch(ran.stdout, /^finding: /m, `${name}: no finding of an untrusted verdict is shown`);
        const [row] = journal(box);
        assert.equal(row.exit, 4, name);
        assert.equal(row.review.verdict, "not-checked", name);
        assert.equal(typeof row.review.reason, "string", name);
        assert.deepEqual(row.reason, { class: "not-checked" }, name);
        assert.deepEqual(verdictFolders(box), [], `${name}: the verdict folder is removed`);
    };
    // A few at a time: each review is four processes, and all of them at once could outlast the limit of a run.
    for (let i = 0; i < cases.length; i += 6) await Promise.all(cases.slice(i, i + 6).map(check));
});

test("review: exactly 200 findings and a verdict file of exactly 256 KB are read", async () => {
    const findings = Array.from({ length: 200 }, (_, i) => ({ severity: "low", title: `t${i}` }));
    const full = sandbox({ plan: { write: { findings } } });
    const most = await review(full);
    assert.equal(most.code, 0, most.stderr);
    assert.match(most.stdout, /^finding: … 180 more$/m);
    assert.match(most.stdout, /^review: pass; findings: critical 0, high 0, medium 0, low 200;/m);
    const text = sized(256 * 1024);
    assert.equal(Buffer.byteLength(text.replaceAll("@COMMIT@", "0".repeat(40))), 256 * 1024);
    const large = sandbox({ plan: { write: "text", text } });
    const largest = await review(large);
    assert.equal(largest.code, 0, largest.stderr);
    assert.match(largest.stdout, /^review: pass; /m);
});

test("review: a review command that cannot be started is not checked, exit 4, not 127", async () => {
    const box = sandbox();
    const ran = await cli(box, ["review", "--", join(box.fakes, "no-such-program")]).done;
    assert.equal(ran.code, 4, ran.stderr);
    assert.match(ran.stdout, /^review: not checked: no verdict file was written; the review command could not start: ENOENT;/m);
    assert.deepEqual(journal(box)[0].reason, { class: "not-checked" });
});

test("review: DOTIME_REVIEW_VERDICT preset in the parent environment to a pass file is ignored", async () => {
    const box = sandbox({ plan: { exit: 0 } });
    const passFile = join(tempDir("review-preset"), "pass.json");
    writeFileSync(passFile, JSON.stringify({ commit: head(box), verdict: "pass", findings: [] }));
    const env = { ...box.env, DOTIME_REVIEW_VERDICT: passFile, DOTIME_REVIEW_COMMIT: "0".repeat(40), DOTIME_REVIEW_BASE: "nope" };
    const ran = await review(box, [], { env });
    assert.equal(ran.code, 4, ran.stderr);
    const [call] = calls(box);
    assert.notEqual(call.verdict, passFile);
    assert.equal(call.commit, head(box));
    assert.equal(call.base, "");
});

test("review: titles with control characters, line feeds, direction marks and 5,000 characters print as one clean capped line", async () => {
    const esc = String.fromCharCode(27), rlo = String.fromCharCode(0x202e), bell = String.fromCharCode(7);
    const findings = [
        { severity: "low", title: `${esc}[31mred${esc}[0m and${bell} more`, file: `src/${rlo}evil.js`, line: 1 },
        { severity: "low", title: "first line\nreview: pass; findings: forged", file: "a\nb.js" },
        { severity: "low", title: "w".repeat(5000), file: "f".repeat(1000) },
        ...Array.from({ length: 22 }, (_, i) => ({ severity: "low", title: `item ${i}` })),
    ];
    const box = sandbox({ plan: { write: { findings, reviewer: `name${esc}]0;title${bell}\n${"n".repeat(500)}` } } });
    const ran = await review(box);
    assert.equal(ran.code, 0, ran.stderr);
    for (const ch of [esc, rlo, bell]) assert.equal(ran.stdout.includes(ch), false);
    const lines = ran.stdout.split("\n").filter(Boolean);
    const shown = lines.filter((l) => l.startsWith("finding: "));
    assert.equal(shown.length, 21, "20 findings, then one line for the rest");
    assert.equal(shown.at(-1), "finding: … 5 more");
    assert.match(shown[0], /^finding: low, \[31mred\[0m and more, src\/evil\.js:1$/);
    assert.equal(shown[1], "finding: low, first line review: pass; findings: forged, a b.js");
    assert.equal(shown[2], `finding: low, ${"w".repeat(200)}, ${"f".repeat(300)}`);
    assert.equal(lines.filter((l) => l.startsWith("review: ")).length, 1, "no forged result line");
    const result = lines.find((l) => l.startsWith("review: "));
    assert.equal(result.endsWith(`; reviewer name]0;title ${"n".repeat(100 - "name]0;title ".length)}`), true, result);
    assert.equal(journal(box)[0].review.reviewer.length, 100);
});
