// The one JSON result line of `review --json`: its fields for a pass, a fail and a review not checked, stdout that
// holds that line and nothing else, the words of each exit code, and `review` without the switch as it always was.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { tempDir } from "./testkit.mjs";
import { calls, cli, head, review, sandbox } from "./review.testkit.mjs";

const { REVIEW_MEANINGS, resultJson } = await import("./review-json.mjs");
const { EXIT } = await import("./run-end.mjs");

const FIELDS = ["verdict", "exit", "meaning", "findings", "commit", "base", "label"];
const NONE = { critical: 0, high: 0, medium: 0, low: 0 };
const SAID = "words the reviewer printed on its stdout\n";
const FAILING = {
    verdict: "fail", findings: [{ severity: "high", title: "unchecked input", file: "api/orders.js", line: 12 }, { severity: "low", title: "long line" }],
};

/** The one JSON line of a run: stdout must hold exactly one line, and it must parse. */
function oneJsonLine(ran) {
    const lines = ran.stdout.split("\n");
    assert.deepEqual([lines.length, lines[1]], [2, ""], `stdout is one line: ${JSON.stringify(ran.stdout)}`);
    const line = JSON.parse(lines[0]);
    assert.deepEqual(Object.keys(line), FIELDS, "the fields, in this order");
    assert.deepEqual(Object.keys(line.findings), ["critical", "high", "medium", "low"]);
    return line;
}

/** The verdict file of the review job's private folder, as the fake review command was given it. */
const givenVerdict = (box) => calls(box).at(-1).verdict;

/** The line names no path of the private verdict folder: it is removed before the line is printed. */
function namesNoVerdictFile(box, ran) {
    assert.equal(existsSync(givenVerdict(box)), false, "the verdict folder is gone once review ends");
    assert.equal(ran.stdout.includes(dirname(givenVerdict(box))), false, ran.stdout);
}

// ---- without --json: the output stays as it was, byte for byte ----

test("review without --json: the same lines on the same streams and the same exit codes as before", async () => {
    const cases = [
        [{ write: {} }, 0, (sha) => `review: pass; findings: critical 0, high 0, medium 0, low 0; fail-on high; commit ${sha}; base none\n`],
        [{ write: FAILING }, 1, (sha) => "finding: high, unchecked input, api/orders.js:12\nfinding: low, long line\n"
            + `review: fail; findings: critical 0, high 1, medium 0, low 1; fail-on high; commit ${sha}; base none\n`],
        [{}, 4, (sha) => `review: not checked: no verdict file was written; fail-on high; commit ${sha}; base none\n`],
    ];
    for (const [plan, code, stdout] of cases) {
        const box = sandbox({ plan: { ...plan, stdout: SAID } });
        const ran = await review(box);
        assert.deepEqual({ code: ran.code, stdout: ran.stdout, stderr: ran.stderr }, { code, stdout: SAID + stdout(head(box).slice(0, 8)), stderr: "" });
    }
});

test("review without --json: an environment that holds the switch of the job changes nothing", async () => {
    const box = sandbox({ plan: { write: {}, stdout: SAID } });
    const ran = await review(box, [], { env: { ...box.env, DOTIME_REVIEW_JSON: "1" } });
    assert.equal(ran.code, 0, ran.stderr);
    assert.equal(ran.stdout, `${SAID}review: pass; findings: critical 0, high 0, medium 0, low 0; fail-on high; commit ${head(box).slice(0, 8)}; base none\n`);
});

// ---- with --json ----

test("review --json: a pass is one JSON line on stdout; the result line and the reviewer's own words go to stderr", async () => {
    const box = sandbox({ plan: { write: {}, stdout: SAID } });
    const ran = await review(box, ["--json"]);
    assert.equal(ran.code, 0, ran.stderr);
    const line = oneJsonLine(ran);
    assert.deepEqual(line, {
        verdict: "pass", exit: 0, meaning: "passed", findings: NONE, commit: head(box), base: null, label: "shop: review",
    });
    namesNoVerdictFile(box, ran);
    assert.ok(ran.stderr.includes(SAID), ran.stderr);
    assert.match(ran.stderr, /^review: pass; findings: critical 0, high 0, medium 0, low 0; fail-on high; commit [0-9a-f]{8}; base none$/m);
});

test("review --json: a fail gives the counts by severity, the --base ref as given and the --label", async () => {
    const box = sandbox({ plan: { write: FAILING, stdout: SAID } });
    const ran = await review(box, ["--json", "--base", "HEAD", "--label", "shop: pre-merge review"]);
    assert.equal(ran.code, 1, ran.stderr);
    assert.deepEqual(oneJsonLine(ran), {
        verdict: "fail", exit: 1, meaning: "findings", findings: { critical: 0, high: 1, medium: 0, low: 1 },
        commit: head(box), base: "HEAD", label: "shop: pre-merge review",
    });
    namesNoVerdictFile(box, ran);
    assert.match(ran.stderr, /^finding: high, unchecked input, api\/orders\.js:12$/m);
    assert.match(ran.stderr, /^review: fail; findings: critical 0, high 1, medium 0, low 1;/m);
});

test("review --json: a review not checked is exit 4 with zero counts, and the reason stays on stderr", async () => {
    const box = sandbox({ plan: { stdout: SAID } });
    const ran = await review(box, ["--json"]);
    assert.equal(ran.code, 4, ran.stderr);
    assert.deepEqual(oneJsonLine(ran), {
        verdict: "not-checked", exit: 4, meaning: "not-checked", findings: NONE, commit: head(box), base: null, label: "shop: review",
    });
    assert.match(ran.stderr, /^review: not checked: no verdict file was written;/m);
});

test("review --json: a review skipped on its stamp is a pass whose command was not started; the stamp is shared both ways", async () => {
    const box = sandbox({ plan: { write: {}, stdout: SAID } });
    assert.equal((await review(box)).code, 0);
    const skipped = await review(box, ["--json"]);
    assert.equal(skipped.code, 0, skipped.stderr);
    assert.match(skipped.stderr, /skipped:/);
    assert.deepEqual(oneJsonLine(skipped), {
        verdict: "pass", exit: 0, meaning: "passed", findings: NONE, commit: head(box), base: null, label: "shop: review",
    });
    assert.equal(calls(box).length, 1, "the command ran once");
    const other = sandbox({ plan: { write: {} } });
    assert.equal((await review(other, ["--json"])).code, 0);
    const plain = await review(other);
    assert.deepEqual([plain.code, plain.stdout, calls(other).length], [0, "", 1], plain.stderr);
    assert.match(plain.stderr, /skipped:/);
});

test("cmdReview --json: an end that run gives before the job's own end has its meaning", async () => {
    const { cmdReview } = await import("./review.mjs");
    const { loadSettings, paths } = await import("./settings.mjs");
    const box = sandbox();
    const env = { DOTIME_HOME: box.home };
    const ctx = { settings: loadSettings(env), files: paths(env), tz: "UTC", cwd: box.repo };
    const ends = [[EXIT.refused, "refused"], [EXIT.cancelled, "cancelled"], [75, "gave-up"], [124, "timed-out"], [127, "could-not-start"], [130, "left"]];
    for (const [code, meaning] of ends) {
        const printed = [], said = [];
        let jobEnv = null;
        // run as it ends for a job that was refused, cancelled, gave up or was stopped: endFields is never called.
        const run = async (args, more) => { jobEnv = more.jobEnv; return code; };
        const deps = { say: (text) => said.push(text), out: (text) => printed.push(text), cwd: () => box.repo, run };
        assert.equal(await cmdReview(["review", "--json", "--", ...box.command], ctx, deps), code, said.join("\n"));
        assert.equal(jobEnv.DOTIME_REVIEW_JSON, "1");
        assert.equal(printed.length, 1, String(code));
        assert.deepEqual(JSON.parse(printed[0]), {
            verdict: "not-checked", exit: code, meaning, findings: NONE, commit: head(box), base: null, label: "shop: review",
        }, String(code));
    }
});

test("review --json: given twice it is refused with exit 2 before anything is queued, and stdout stays empty", async () => {
    const box = sandbox();
    const ran = await review(box, ["--json", "--json"]);
    assert.deepEqual([ran.code, ran.stdout, ran.stderr], [2, "", "dotime-queue: option --json is given twice\n"]);
    assert.equal(calls(box).length, 0);
});

test("review --json: a usage error prints today's line on stderr and no JSON line", async () => {
    const box = sandbox();
    const noCommand = await cli(box, ["review", "--json"]).done;
    assert.equal(noCommand.code, 2);
    assert.equal(noCommand.stdout, "");
    assert.match(noCommand.stderr, /^dotime-queue: review: no review command: give one after --/);
    const outside = await cli(box, ["review", "--json", "--", ...box.command], { cwd: tempDir("review-json-outside") }).done;
    assert.deepEqual([outside.code, outside.stdout], [2, ""]);
    assert.match(outside.stderr, /^dotime-queue: review: this folder is not in a git repository; run it in a checkout$/m);
});

test("review: --json after -- belongs to the review command, not to review", async () => {
    const box = sandbox({ plan: { write: {} } });
    const ran = await cli(box, ["review", "--", ...box.command, "--json"]).done;
    assert.equal(ran.code, 0, ran.stderr);
    assert.match(ran.stdout, /^review: pass; /);
    assert.deepEqual(calls(box)[0].argv, ["--json"]);
});

// ---- the words of the line ----

test("resultJson: the verdict and the meaning of each exit code of review, null for any other code", () => {
    const seen = { commit: "a".repeat(40), base: null, label: "shop: review", review: null };
    const words = [[0, "pass", "passed"], [1, "fail", "findings"], [4, "not-checked", "not-checked"], [EXIT.refused, "not-checked", "refused"],
        [75, "not-checked", "gave-up"], [124, "not-checked", "timed-out"], [EXIT.cancelled, "not-checked", "cancelled"],
        [127, "not-checked", "could-not-start"], [130, "not-checked", "left"], [9, "not-checked", null]];
    for (const [exit, verdict, meaning] of words) {
        const line = resultJson(exit, seen);
        assert.deepEqual([line.verdict, line.exit, line.meaning, line.findings], [verdict, exit, meaning, NONE], String(exit));
    }
    const codes = [0, 1, 4, 75, 124, 127, 130, EXIT.refused, EXIT.cancelled].sort((a, b) => a - b);
    assert.deepEqual(Object.keys(REVIEW_MEANINGS).map(Number).sort((a, b) => a - b), codes);
});

test("resultJson: the counts come from the review that was read, the other fields from what review knew", () => {
    const review = { verdict: "fail", critical: 2, high: 1, medium: 0, low: 3, commit: "b".repeat(40), base: null, failOn: "high" };
    const seen = { commit: "b".repeat(40), base: "main", label: "shop: review", review };
    assert.deepEqual(resultJson(1, seen), {
        verdict: "fail", exit: 1, meaning: "findings", findings: { critical: 2, high: 1, medium: 0, low: 3 },
        commit: "b".repeat(40), base: "main", label: "shop: review",
    });
});

test("printResult: prints the line through out as one line, and nothing for exit 2", async () => {
    const { printResult } = await import("./review-json.mjs");
    const printed = [];
    const seen = { commit: "c".repeat(40), base: null, label: "shop: review", review: null };
    printResult(2, seen, (text) => printed.push(text));
    assert.deepEqual(printed, []);
    printResult(0, seen, (text) => printed.push(text));
    assert.deepEqual(printed.map((text) => JSON.parse(text).exit), [0]);
    assert.equal(printed.every((text) => !text.includes("\n")), true);
});

test("resultJson: commit and label may be null when git did not answer", () => {
    const seen = { commit: null, base: null, label: null, review: null };
    assert.deepEqual([resultJson(4, seen).commit, resultJson(4, seen).label], [null, null]);
});

test("printResult: a label with C1 and direction characters parses back exactly, and out() strips nothing", async () => {
    const { printResult } = await import("./review-json.mjs");
    const { printable } = await import("./redact.mjs");
    const label = "shop\u0085: re\u202eview\u007f";
    const printed = [];
    printResult(0, { commit: "d".repeat(40), base: "ma\u200fin", label, review: null }, (text) => printed.push(printable(text)));
    assert.equal(printed.length, 1);
    assert.deepEqual([JSON.parse(printed[0]).label, JSON.parse(printed[0]).base], [label, "ma\u200fin"]);
    assert.equal(/[\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(printed[0]), false, "no raw character left to strip");
});

test("parseReviewArgs: json is true only for --json in front of the --, and left out otherwise", async () => {
    const { parseReviewArgs } = await import("./review.mjs");
    const settings = { maxWaitMin: 0 };
    assert.equal(parseReviewArgs(["review", "--json", "--", "make", "review"], settings).json, true);
    assert.equal("json" in parseReviewArgs(["review", "--", "make", "review", "--json"], settings), false);
    assert.equal("json" in parseReviewArgs(["review", "--no-skip"], settings), false);
});
