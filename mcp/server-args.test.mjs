// The arguments of the tools: every bad argument is a tool error that says what is wrong, and the words handed to
// dotime-queue are built from the good ones.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { jobFilesOf, sandbox, startServer } from "./server.testkit.mjs";

const { argumentProblems, queueArgs, TOOLS } = await import("./tools.mjs");
const { tailLines } = await import("./jobs.mjs");

test("argument checks: every bad argument is a tool error that says what is wrong, and nothing is started", async () => {
    const box = sandbox();
    const server = startServer(box);
    const file = join(box.repo, "notes.txt");
    const run = { label: "shop: unit tests", command: ["npm", "test"] };
    const cases = [
        ["queue_run", { ...run, command: "npm test" }, /command must be an array of strings/],
        ["queue_run", { ...run, command: [] }, /command must have at least 1 item/],
        ["queue_run", { ...run, command: ["npm", 3] }, /command\[1\]: item must be a string/],
        ["queue_run", { ...run, command: [" ", "test"] }, /command\[0\] must name the program/],
        ["queue_run", { ...run, command: ["npm", "a\u0000b"] }, /command\[1\] must not contain a NUL/],
        ["queue_run", { command: ["npm", "test"] }, /label is required/],
        ["queue_run", { ...run, label: "no colon here" }, /label must look like "<project>: <task>"/],
        ["queue_run", { ...run, label: `${"p".repeat(41)}: tests` }, /at most 40 characters before the colon/],
        ["queue_run", { ...run, label: "shop: tests\nmore" }, /control characters/],
        ["queue_run", { ...run, label: "shop: tests\u202emore" }, /line breaks, other control characters or direction marks/],
        ["queue_run", { ...run, label: "shop: tests\u0085more" }, /line breaks, other control characters or direction marks/],
        ["queue_run", { ...run, shell: true }, /unknown argument "shell"/],
        ["queue_run", { ...run, cwd: "shop" }, /cwd must be an absolute path/],
        ["queue_run", { ...run, cwd: join(box.repo, "missing") }, /cwd does not exist/],
        ["queue_run", { ...run, cwd: file }, /cwd is not a folder/],
        ["queue_run", { ...run, kind: "fast" }, /kind must be one of test, lint, build, deploy, security, debug, other/],
        ["queue_run", { ...run, maxRunMin: 0 }, /maxRunMin must be above 0/],
        ["queue_run", { ...run, maxRunMin: "5" }, /maxRunMin must be a number/],
        ["queue_run", { ...run, noSkip: "yes" }, /noSkip must be a boolean/],
        ["queue_run", { ...run, afterFix: "" }, /afterFix must not be empty/],
        ["queue_run", { ...run, afterFix: "fixed\nit" }, /afterFix must be one line/],
        ["queue_passed", {}, /match is required/],
        ["queue_passed", { match: "x", cwd: "/no/such/folder/here" }, /cwd does not exist/],
        ["queue_passed", { match: "x", kind: "security" }, /kind must be one of test, lint, build, deploy, debug, other, review/],
        ["queue_history", { days: 0 }, /days must be at least 1/],
        ["queue_history", { days: 1.5 }, /days must be a whole number/],
        ["queue_history", { days: "7" }, /days must be a whole number/],
        ["queue_job", {}, /jobId is required/],
        ["queue_job", { jobId: "../../journal" }, /is not a job id/],
        ["queue_job", { jobId: "0".repeat(24), tailLines: -1 }, /tailLines must be at least 0/],
        ["queue_status", { verbose: true }, /unknown argument "verbose"/],
        ["queue_cancel", {}, /give pid or jobId$/],
        ["queue_cancel", { pid: 4120, jobId: "0".repeat(24) }, /give pid or jobId, not both/],
        ["queue_cancel", { pid: 1 }, /pid must be at least 2/],
        ["queue_cancel", { pid: 41.5 }, /pid must be a whole number/],
        ["queue_cancel", { pid: "4120" }, /pid must be a whole number/],
        ["queue_cancel", { jobId: "../../journal" }, /is not a job id/],
        ["queue_cancel", { pid: 4120, force: true }, /unknown argument "force"/],
    ];
    for (const [name, args, message] of cases) {
        const out = await server.call(name, args);
        assert.equal(out.isError, true, `${name} ${JSON.stringify(args)}`);
        assert.match(out.content[0].text, new RegExp(`^invalid arguments for ${name}: `));
        assert.match(out.content[0].text, message, `${name} ${JSON.stringify(args)}`);
    }
    assert.deepEqual(jobFilesOf(box), []);
    await server.close();
});

// ---- the job files ----

test("queueArgs: every value is joined to its flag, and the command follows --", () => {
    const args = queueArgs({ label: "--x: y", command: ["npm", "--", "test"], kind: "test", maxRunMin: 2.5, noSkip: true, afterFix: "--fixed" });
    assert.deepEqual(args, ["run", "--label=--x: y", "--kind=test", "--max-run=2.5", "--no-skip", "--after-fix=--fixed", "--", "npm", "--", "test"]);
    assert.deepEqual(queueArgs({ label: "a: b", command: ["make"] }), ["run", "--label=a: b", "--", "make"]);
});

test("queueArgs: isolate adds --isolate in front of the --, and false or absent adds nothing", () => {
    assert.deepEqual(queueArgs({ label: "a: b", command: ["make"], isolate: true }), ["run", "--label=a: b", "--isolate", "--", "make"]);
    assert.deepEqual(queueArgs({ label: "a: b", command: ["make"], isolate: false }), ["run", "--label=a: b", "--", "make"]);
});

test("argumentProblems: names every problem at once", () => {
    const schema = TOOLS.find((t) => t.name === "queue_run").inputSchema;
    assert.deepEqual(argumentProblems({ extra: 1, label: 5 }, schema), [
        'unknown argument "extra"', "command is required", "label must be a string",
    ]);
});
