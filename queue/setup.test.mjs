// Tests for `dotime-queue setup`: the block in a file's text and what the block says. The plan for a folder, the
// gate lines and the command itself have files of their own. Nothing outside the temp folders is written.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CANCEL_EXIT, REFUSED_EXIT } from "./exit-codes.mjs";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { OWN, read } from "./setup.testkit.mjs";

const { BEGIN, BLOCK_LINES, blockText, END, fencedLines, importedPaths, planText } = await import("./setup.mjs");

// ---- planText ----

test("planText: a missing file gets the block alone; an empty one too", () => {
    assert.deepEqual(planText(null), { action: "create", text: `${blockText()}\n` });
    assert.deepEqual(planText(""), { action: "add", text: `${blockText()}\n` });
});

test("planText: a file without a block keeps every byte and gets the block after a blank line", () => {
    const added = planText(OWN);
    assert.equal(added.action, "add");
    assert.equal(added.text, `${OWN}\n${blockText()}\n`);
});

test("planText: a file without a trailing newline gets its last line ended, then the block", () => {
    const text = "# Shop API\nNo newline at the end";
    assert.equal(planText(text).text, `${text}\n\n${blockText()}\n`);
});

test("planText: a CRLF file gets the block in CRLF, and an update keeps CRLF", () => {
    const text = "# Shop API\r\nRun make lint.\r\n";
    const added = planText(text);
    assert.equal(added.text, `${text}\r\n${blockText("\r\n")}\r\n`);
    assert.equal(added.text.replaceAll("\r\n", "").includes("\n"), false);
    assert.deepEqual(planText(added.text), { action: "unchanged", text: added.text });
    const old = added.text.replace("Start every test run", "Start every run");
    assert.deepEqual(planText(old), { action: "update", text: added.text });
});

test("planText: an old block is replaced between the markers and the text around it stays byte for byte", () => {
    const before = "# Shop API\n\nIntro.\n\n", after = "\n## Style\n\nTabs, not spaces.";
    const text = `${before}${BEGIN}\nan old instruction\n${END}${after}`;
    const planned = planText(text);
    assert.equal(planned.action, "update");
    assert.equal(planned.text, `${before}${blockText()}${after}`);
    assert.deepEqual(planText(planned.text), { action: "unchanged", text: planned.text });
    const atStart = planText(`${BEGIN}\nold\n${END}`);
    assert.deepEqual(atStart, { action: "update", text: blockText() });
});

test("planText: a begin marker without an end, two blocks, or an end before the begin is refused", () => {
    for (const text of [`${BEGIN}\nold\n`, `${END}\n${BEGIN}\n`, `${blockText()}\n${blockText()}\n`, `x\n${END}\n`]) {
        assert.match(planText(text).error, /markers do not form one begin and one end/, text);
    }
});

test("planText: marker lines inside a fenced code block are an example, not the block", () => {
    for (const fence of ["```", "~~~~"]) {
        const text = `# Notes\n\n${fence}md\n${BEGIN}\nan example\n${END}\n${fence}\n`;
        assert.deepEqual(planText(text), { action: "add", text: `${text}\n${blockText()}\n` }, fence);
    }
    const real = `${"```"}\n${BEGIN}\n${END}\n${"```"}\n\n${BEGIN}\nold\n${END}\n`;
    assert.equal(planText(real).text, `${"```"}\n${BEGIN}\n${END}\n${"```"}\n\n${blockText()}\n`);
});

test("planText: spaces or a tab after a marker are tolerated, and the marker is written plain again", () => {
    const planned = planText(`# Notes\n${BEGIN}  \nold\n${END}\t\n`);
    assert.deepEqual(planned, { action: "update", text: `# Notes\n${blockText()}\n` });
    assert.equal(planText(`${BEGIN} \r\nold\r\n${END} \r\n`).text, `${blockText("\r\n")}\r\n`);
});

test("planText: a byte order mark at the start is kept; one in front of the begin marker is refused", () => {
    const bom = "\uFEFF# Shop API\n";
    assert.deepEqual(planText(bom), { action: "add", text: `${bom}\n${blockText()}\n` });
    assert.match(planText(`\uFEFF${blockText()}\n`).error, /markers do not form one begin and one end/);
});

test("the block names exits 75 and 124 and the cancelled and refused exits in force, and what to do after a refusal", () => {
    const text = BLOCK_LINES.join(" ");
    const codes = [`exit ${CANCEL_EXIT}`, `Exit ${REFUSED_EXIT}`];
    for (const part of ["Exit 75", "exit 124", ...codes, "dotime-queue cancel", "failed twice on unchanged code", "--after-fix"]) {
        assert.equal(text.includes(part), true, part);
    }
});

test("the block says a skipped test or lint run already passed, and that a review that passed is skipped the same way", () => {
    const text = BLOCK_LINES.join(" ");
    for (const part of ['prints "skipped:" already passed on this exact commit and exits 0', "--no-skip",
        "A review that passed on a commit is skipped the same way"]) {
        assert.equal(text.includes(part), true, part);
    }
});

test("AGENTS.md and the block in the root README say that a review is skipped like a test or lint run", () => {
    const read = (name) => readFileSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), "utf8").replace(/\s+/g, " ");
    assert.equal(read("AGENTS.md").includes("A test or lint run, or a review, that prints `skipped:` already passed"), true);
    assert.equal(read("README.md").includes("A review that passed on a commit is skipped the same way."), true);
});

test("the block says the queue's stderr line, not the exit code alone, tells its four codes from the job's own", () => {
    const text = BLOCK_LINES.join(" ");
    const parts = [REFUSED_EXIT === 3 ? "3, 8, 75 or 124" : "75, 111, 112 or 124", '"dotime-queue: refused:"', '"cancelled:"', '"gave up:"', '"timed out:"'];
    for (const part of [...parts, "without that line it is the job's own code"]) {
        assert.equal(text.includes(part), true, part);
    }
    for (const line of BLOCK_LINES) assert.ok(line.length <= 120, line);
});

test("fencedLines: backtick and tilde fences, a longer closing fence, and an unclosed one", () => {
    assert.deepEqual(fencedLines(["a", "```js", "b", "~~~", "````", "c"]), [false, true, true, true, true, false]);
    assert.deepEqual(fencedLines(["~~~", "```", "~~~ ", "d"]), [true, true, true, false]);
    assert.deepEqual(fencedLines(["```", "e"]), [true, true]);
    assert.deepEqual(fencedLines(["    ```", "f"]), [false, false]);
});

test("importedPaths: @ paths outside code, with an escaped space; none in a code span or block", () => {
    const text = ["@AGENTS.md", "See @docs/my\\ notes.md and `@skip.md`.", "```", "@fenced.md", "```", "the price is 3@5 each", ""]
        .join("\n");
    assert.deepEqual(importedPaths(text), ["AGENTS.md", "docs/my notes.md"]);
});
