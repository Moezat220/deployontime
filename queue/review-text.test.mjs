// The text of a verdict: hidden and format characters taken out, and keys given twice refused.
import { test } from "node:test";
import assert from "node:assert/strict";
import { journal, review, sandbox } from "./review.testkit.mjs";

const reviewRun = await import("./review-run.mjs");

// ---- the text of a verdict ----

test("review: hidden characters in a title, a file and the reviewer are taken out: marks, zero-width characters and tags", async () => {
    const hidden = [0x061c, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x202e, 0x2060, 0x2061, 0x2064, 0x2066, 0xfeff, 0xe0001, 0xe0041, 0xe007f]
        .map((code) => String.fromCodePoint(code));
    const mixed = (word) => [...word].map((ch, i) => ch + hidden[i % hidden.length]).join("") + hidden.join("");
    const findings = [{ severity: "low", title: mixed("plain title"), file: mixed("src/a.js"), line: 2 }];
    const box = sandbox({ plan: { write: { reviewer: mixed("example-reviewer"), findings } } });
    const ran = await review(box);
    assert.equal(ran.code, 0, ran.stderr);
    for (const ch of hidden) assert.equal(ran.stdout.includes(ch), false, `U+${ch.codePointAt(0).toString(16)}`);
    assert.match(ran.stdout, /^finding: low, plain title, src\/a\.js:2$/m);
    assert.match(ran.stdout, /; reviewer example-reviewer$/m);
    assert.equal(journal(box)[0].review.reviewer, "example-reviewer");
    const { cleanText } = reviewRun;
    assert.equal(cleanText(`a${hidden.join("")}b`, 10), "ab");
    assert.equal(cleanText(hidden.join("").repeat(50) + "kept", 4), "kept", "the cut counts what is left");
});

test("cleanText: variation selectors, the soft hyphen and the other format characters are taken out as well", () => {
    const { cleanText } = reviewRun;
    const gone = [0x00ad, 0x180e, 0x2065, 0x206a, 0x206c, 0x206f, 0xfe00, 0xfe0f, 0xfff9, 0xfffa, 0xfffb, 0xe0100, 0xe0123, 0xe01ef];
    for (const code of gone) assert.equal(cleanText(`a${String.fromCodePoint(code)}b`, 10), "ab", `U+${code.toString(16)}`);
    const kept = [0x00ac, 0x00ae, 0x00e9, 0x180d, 0x180f, 0xfe10, 0xfffc, 0xe01f0, 0x1f600];
    for (const code of kept) {
        const ch = String.fromCodePoint(code);
        assert.equal(cleanText(`a${ch}b`, 10), `a${ch}b`, `U+${code.toString(16)} stays`);
    }
    const all = gone.map((code) => String.fromCodePoint(code)).join("");
    assert.equal(cleanText(`${all.repeat(30)}kept`, 4), "kept", "the cut counts what is left");
});

test("parseVerdict: a key given twice anywhere is refused, and text that only looks like one is not", () => {
    const { parseVerdict } = reviewRun;
    const sha = "d".repeat(40);
    const twice = [
        [`{"commit":"${sha}","verdict":"fail","verdict":"pass"}`, /verdict is given twice/],
        [`{"commit":"${sha}","commit":"${sha}","verdict":"pass"}`, /commit is given twice/],
        [`{"commit":"${sha}","verdict":"pass","findings":[],"findings":[]}`, /findings is given twice/],
        [`{"commit":"${sha}","verdict":"pass","findings":[{"severity":"low","title":"a","title":"b"}]}`, /title is given twice/],
        [`{"commit":"${sha}","verdict":"pass","findings":[{"severity":"low","title":"a"},{"severity":"high","sev\\u0065rity":"low","title":"b"}]}`,
            /severity is given twice/],
    ];
    for (const [text, why] of twice) assert.match(parseVerdict(text, sha).problem, why, text);
    assert.match(parseVerdict(JSON.stringify({ commit: sha, verdict: "pass", findings: null }), sha).problem, /findings are not a list/);
    const tricky = {
        commit: sha, verdict: "pass", reviewer: "verdict",
        findings: [
            { severity: "low", title: 'a "quoted" {brace}, [x] \\ "title": end', file: "severity" },
            { severity: "low", title: "title", file: 'x","title":"y' },
        ],
    };
    for (const text of [JSON.stringify(tricky), JSON.stringify(tricky, null, 2)]) {
        const read = parseVerdict(text, sha);
        assert.equal(read.problem, undefined, read.problem);
        assert.equal(read.verdict.findings.length, 2);
    }
    assert.equal(parseVerdict(JSON.stringify({ commit: sha, verdict: "pass" }), sha).verdict.findings.length, 0, "findings may be left out");
});
