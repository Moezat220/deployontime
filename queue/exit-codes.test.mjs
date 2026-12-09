// The two sets of exit codes for a refusal and a cancel: which one is in force, what each set must stay clear of, and
// that every text that names a code names the one in force. The documents name the default set.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cleanEnv, makeRepo, tempDir } from "./testkit.mjs";
import { cli, NODE, sandbox } from "./cli.testkit.mjs";
import { CANCEL_EXIT, EXIT_CODE_SETS, exitCodes, REFUSED_EXIT } from "./exit-codes.mjs";
import { reviewRefusal } from "./release-checks.mjs";
import { EXIT } from "./run-end.mjs";
import { BLOCK_LINES, blockLines } from "./setup.mjs";
import { TOOLS } from "../mcp/tools-list.mjs";

const { classic, rare } = EXIT_CODE_SETS;
const doc = (name) => readFileSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), "utf8");

test("the default set is 3 and 8; only DOTIME_EXIT_CODES=rare picks 111 and 112", () => {
    assert.deepEqual([classic, rare], [{ refused: 3, cancelled: 8 }, { refused: 111, cancelled: 112 }]);
    for (const env of [{}, { DOTIME_EXIT_CODES: "" }, { DOTIME_EXIT_CODES: "classic" }, { DOTIME_EXIT_CODES: "RARE" }, { DOTIME_EXIT_CODES: "1" }]) {
        assert.equal(exitCodes(env), classic, JSON.stringify(env));
    }
    assert.equal(exitCodes({ DOTIME_EXIT_CODES: "rare" }), rare);
});

// The rare codes must not be codes that common programs use for their own errors: 1 to 5 (test runners: pytest exits 3
// on an internal error), 64 to 78 (sysexits.h meanings), or 125 and up (the shell's and the signals'). 75 is kept on
// purpose: it is EX_TEMPFAIL, which is what giving up on a slot means.
test("the rare codes are outside 1 to 5, 64 to 78 and 125 and up; no set repeats another code of the queue", () => {
    for (const code of Object.values(rare)) {
        assert.ok(code > 5 && !(code >= 64 && code <= 78) && code < 125, `exit ${code}`);
    }
    for (const set of [classic, rare]) {
        const all = Object.values({ ...EXIT, ...set });
        assert.equal(new Set(all).size, all.length, JSON.stringify(set));
    }
});

test("this process uses the set its environment names, in the run, the release reason, the block and the MCP texts", () => {
    const inForce = exitCodes(), other = inForce === rare ? classic : rare;
    assert.deepEqual([EXIT.refused, EXIT.cancelled, REFUSED_EXIT, CANCEL_EXIT], [inForce.refused, inForce.cancelled, inForce.refused, inForce.cancelled]);
    assert.match(reviewRefusal({ exit: inForce.refused, ran: true }, "high", "abc"), new RegExp(String.raw`^review was refused \(exit ${inForce.refused}\): `));
    assert.equal(reviewRefusal({ exit: other.refused, ran: true }, "high", "abc"), `review exited ${other.refused}`);
    assert.deepEqual(BLOCK_LINES, blockLines(inForce));
    const texts = Object.fromEntries(TOOLS.map((tool) => [tool.name, tool.description]));
    for (const part of [`${inForce.refused}: refused, the review failed twice`, `${inForce.cancelled}: cancelled;`]) {
        assert.equal(texts.queue_review.includes(part), true, part);
    }
    for (const part of [`refused (${inForce.refused}: it failed twice`, `cancelled (${inForce.cancelled})`]) {
        assert.equal(texts.queue_job.includes(part), true, part);
    }
    assert.equal(texts.queue_cancel.includes(`finishes with exit ${inForce.cancelled}, outcome cancelled`), true);
});

test("the block names each set's codes in rising order, in lines of 120 characters or less", () => {
    assert.equal(blockLines(classic).join(" ").includes("exit 8 means dotime-queue cancel took the job out. Exit 3 means"), true);
    assert.equal(blockLines(classic).join(" ").includes("A code of 3, 8, 75 or 124 is the queue's only"), true);
    assert.equal(blockLines(rare).join(" ").includes("exit 112 means dotime-queue cancel took the job out. Exit 111 means"), true);
    assert.equal(blockLines(rare).join(" ").includes("A code of 75, 111, 112 or 124 is the queue's only"), true);
    for (const line of [...blockLines(classic), ...blockLines(rare)]) assert.ok(line.length <= 120, line);
});

test("run: the third failure is refused with exit 3 by default and with exit 111 under DOTIME_EXIT_CODES=rare", async () => {
    for (const [value, code] of [[undefined, 3], ["", 3], ["other", 3], ["rare", 111]]) {
        const box = sandbox(), args = ["run", "--label", "shop-api: unit tests", "--", NODE, "-e", "process.exit(4)"];
        const env = { ...box.env };
        delete env.DOTIME_EXIT_CODES;
        if (value !== undefined) env.DOTIME_EXIT_CODES = value;
        const codes = [];
        for (let i = 0; i < 3; i++) codes.push(await cli(box, args, { env }));
        assert.deepEqual(codes.map((ran) => ran.code), [4, 4, code], String(value));
        assert.equal(codes[2].stderr.startsWith(`dotime-queue: refused: exit ${code}; same check failed twice on unchanged code: `), true, codes[2].stderr);
    }
});

test("setup: the block it prints names 3 and 8 by default and 111 and 112 under DOTIME_EXIT_CODES=rare", async () => {
    for (const [value, set] of [[undefined, classic], ["rare", rare]]) {
        const dir = makeRepo(tempDir("exit-codes-setup-")), env = cleanEnv(tempDir("exit-codes-home-"));
        delete env.DOTIME_EXIT_CODES;
        if (value !== undefined) env.DOTIME_EXIT_CODES = value;
        const ran = await cli({ work: dir, env }, ["setup"]);
        assert.equal(ran.code, 0, ran.stderr);
        assert.equal(ran.stdout.includes(blockLines(set).join("\n")), true, ran.stdout);
    }
});

test("the documents name the default set, and name 111 or 112 only beside the variable that picks them", () => {
    for (const name of ["README.md", "docs/install.md", "queue/README.md"]) {
        assert.equal(doc(name).includes("3, 8, 75 or 124"), true, name);
    }
    for (const name of ["README.md", "AGENTS.md", "docs/install.md", "docs/ARCHITECTURE.md", "docs/mcp.md", "queue/README.md"]) {
        for (const paragraph of doc(name).split(/\n\s*\n/)) {
            if (/\b11[12]\b/.test(paragraph)) assert.match(paragraph, /DOTIME_EXIT_CODES/, `${name}: ${paragraph.slice(0, 80)}`);
        }
    }
    assert.match(doc("queue/README.md"), /DOTIME_EXIT_CODES=rare/);
});
