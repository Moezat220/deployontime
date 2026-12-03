// Tests of the MCP server's protocol: the handshake, stateless requests, the tool list, malformed input and the
// line reader. Most tests start the real mcp/server.mjs; the tools, tasks and job files have server-*.test.mjs files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { until } from "../queue/testkit.mjs";
import { MODERN_META, sandbox, startServer } from "./server.testkit.mjs";

const { lineReader } = await import("./server.mjs");

// ---- the protocol ----

test("handshake: initialize answers with the client's version or the newest it serves, and notifications get no reply", async () => {
    const box = sandbox();
    const server = startServer(box);
    const init = await server.request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    assert.equal(init.result.protocolVersion, "2025-11-25");
    assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
    assert.equal(init.result.serverInfo.name, "dotime-mcp");
    assert.match(init.result.instructions, /queue_review runs the project's own review command/);
    assert.equal(init.result.resultType, undefined);
    server.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    const ping = await server.request("ping");
    assert.deepEqual(ping.result, {});
    assert.deepEqual(server.replies.map((r) => r.id), [1, 2], "the notification was not answered");
    assert.equal((await server.request("initialize", { protocolVersion: "2025-06-18" })).result.protocolVersion, "2025-06-18");
    assert.equal((await server.request("initialize", { protocolVersion: "2099-01-01" })).result.protocolVersion, "2025-11-25");
    assert.equal((await server.request("initialize", {})).error.code, -32602);
    const list = await server.request("tools/list");
    assert.equal(list.result.tools.length, 9);
    assert.equal((await server.close()).code, 0);
});

test("no handshake: a request that names its version in _meta is served statelessly, and one without a version too", async () => {
    const box = sandbox();
    const server = startServer(box);
    const plain = await server.request("tools/list");
    assert.equal(plain.result.tools.length, 9);
    assert.equal(plain.result.resultType, undefined);
    const discover = await server.request("server/discover", { _meta: MODERN_META });
    assert.deepEqual(discover.result.supportedVersions, ["2026-07-28", "2025-11-25"]);
    assert.equal(discover.result.resultType, "complete");
    assert.deepEqual(discover.result.capabilities, { tools: {}, extensions: { "io.modelcontextprotocol/tasks": {} } });
    assert.equal(discover.result["_meta"]["io.modelcontextprotocol/serverInfo"].name, "dotime-mcp");
    assert.equal(typeof discover.result.ttlMs, "number");
    const modern = await server.request("tools/list", { _meta: MODERN_META });
    assert.equal(modern.result.resultType, "complete");
    assert.equal(modern.result.cacheScope, "public");
    assert.equal(modern.result.tools.length, 9);
    const status = await server.call("queue_status", {}, MODERN_META);
    assert.equal(status.resultType, "complete");
    assert.equal(status.isError, false);
    const older = await server.request("tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": "2025-11-25" } });
    assert.equal(older.result.resultType, undefined);
    const wrong = await server.request("tools/list", { _meta: { ...MODERN_META, "io.modelcontextprotocol/protocolVersion": "1900-01-01" } });
    assert.deepEqual(wrong.error, {
        code: -32022, message: "Unsupported protocol version", data: { supported: ["2026-07-28", "2025-11-25"], requested: "1900-01-01" },
    });
    assert.equal((await server.request("tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": 7 } })).error.code, -32022);
    const noCapabilities = await server.request("tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } });
    assert.equal(noCapabilities.error.code, -32602);
    assert.match(noCapabilities.error.message, /clientCapabilities/);
    await server.close();
});

test("tools/list: the nine tools in a fixed order, each with a strict object schema", async () => {
    const box = sandbox();
    const server = startServer(box);
    const { tools } = (await server.request("tools/list")).result;
    assert.deepEqual(tools.map((t) => t.name), [
        "queue_status", "queue_passed", "queue_history", "queue_run", "queue_security", "queue_review", "queue_release", "queue_job",
        "queue_cancel",
    ]);
    for (const tool of tools) {
        assert.equal(tool.inputSchema.type, "object", tool.name);
        assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
        assert.equal(typeof tool.description, "string", tool.name);
        assert.equal(typeof tool.annotations.readOnlyHint, "boolean", tool.name);
    }
    const byName = Object.fromEntries(tools.map((t) => [t.name, t.inputSchema]));
    assert.deepEqual(byName.queue_run.required, ["label", "command"]);
    assert.deepEqual(byName.queue_run.properties.command.items, { type: "string", maxLength: 32768 });
    assert.deepEqual(byName.queue_run.properties.kind.enum, ["test", "lint", "build", "deploy", "security", "debug", "other"]);
    const runArgs = ["label", "command", "cwd", "kind", "maxRunMin", "noSkip", "afterFix", "isolate", "rerunIfLost"];
    assert.deepEqual(Object.keys(byName.queue_run.properties), runArgs);
    assert.equal(byName.queue_run.properties.isolate.type, "boolean");
    assert.equal(byName.queue_run.properties.rerunIfLost.type, "boolean");
    assert.deepEqual(byName.queue_passed.required, ["match"]);
    assert.deepEqual(byName.queue_job.required, ["jobId"]);
    const { description, ...days } = byName.queue_history.properties.days;
    assert.deepEqual(days, { type: "integer", minimum: 1, maximum: 365 });
    assert.equal(typeof description, "string");
    assert.equal(tools.find((t) => t.name === "queue_run").annotations.readOnlyHint, false);
    // pid or jobId, exactly one: the tool checks that, as the schema subset cannot say it.
    assert.deepEqual(Object.keys(byName.queue_cancel.properties), ["pid", "jobId"]);
    assert.equal(byName.queue_cancel.required, undefined);
    assert.deepEqual([byName.queue_cancel.properties.pid.type, byName.queue_cancel.properties.pid.minimum], ["integer", 2]);
    const cancel = tools.find((t) => t.name === "queue_cancel");
    assert.deepEqual([cancel.annotations.readOnlyHint, cancel.annotations.destructiveHint], [false, true]);
    assert.match(cancel.description, /only this user's queue jobs/);
    // How a cancelled release ends, as the manual says: 5 until the deploy begins, then 6 or 7, or 0 on a passing verify.
    assert.match(cancel.description, /one still waiting, or still in its checks, security check, review or build, ends 5, refused, with nothing deployed/);
    assert.match(cancel.description, /6, rolled-back, only when the rollback and verify after it end within the kill grace/);
    assert.match(cancel.description, /7 otherwise \(outcome not-restored\)/);
    assert.match(cancel.description, /a verify try that passes before the KILL ends it 0, released/);
    // No way to pass a command: a release runs only what the committed dotime.release.json holds.
    assert.deepEqual(Object.keys(byName.queue_release.properties), ["cwd", "label", "maxWait", "dryRun"]);
    assert.deepEqual(byName.queue_release.required, ["cwd"]);
    assert.deepEqual([byName.queue_release.properties.maxWait.type, byName.queue_release.properties.maxWait.minimum], ["integer", 0]);
    assert.equal(byName.queue_release.properties.dryRun.type, "boolean");
    const release = tools.find((t) => t.name === "queue_release");
    assert.deepEqual([release.annotations.readOnlyHint, release.annotations.destructiveHint], [false, true]);
    assert.match(release.description, /one commit of the folder after its checks/);
    assert.match(release.description, /deploy, verify and rollback commands from dotime\.release\.json/);
    assert.match(release.description, /exit 7 means a person must look at the live state/i);
    // No way to pass a command here either: a review runs only the review.command the commit holds.
    assert.deepEqual(Object.keys(byName.queue_review.properties), ["cwd", "base", "failOn", "label", "maxWait", "noSkip", "afterFix"]);
    assert.deepEqual(byName.queue_review.required, ["cwd"]);
    assert.deepEqual(byName.queue_review.properties.failOn.enum, ["low", "medium", "high", "critical"]);
    const reviewWait = byName.queue_review.properties.maxWait;
    assert.deepEqual([reviewWait.type, reviewWait.minimum, reviewWait.maximum], ["integer", 0, 10080]);
    assert.deepEqual([byName.queue_review.properties.noSkip.type, byName.queue_review.properties.afterFix.type], ["boolean", "string"]);
    const review = tools.find((t) => t.name === "queue_review");
    assert.deepEqual([review.annotations.readOnlyHint, review.annotations.destructiveHint], [false, true]);
    assert.match(review.description, /the project's own review command/);
    assert.match(review.description, /the queue brings no reviewer/);
    assert.match(review.description, /that command's word and not a boundary/);
    assert.match(review.description, /4: not checked, which is never a pass/);
    assert.match(review.description, /untrusted text written by the review command/);
    assert.match(review.description, /queue_passed with match "review"/);
    assert.match(review.description, /only a stamp whose kind is review is one of a review/);
    assert.match(review.description, /A failOn weaker than the committed review\.failOn is refused/);
    assert.match(review.description, /timed-out \(124\) and could-not-start \(127\)/);
    // The kind of a stamp can be asked for, so a plain run whose words say review is never taken for one.
    assert.deepEqual(Object.keys(byName.queue_passed.properties), ["match", "cwd", "kind"]);
    assert.deepEqual(byName.queue_passed.properties.kind.enum, ["test", "lint", "build", "deploy", "debug", "other", "review"]);
    const passedTool = tools.find((t) => t.name === "queue_passed");
    assert.match(passedTool.description, /only a stamp whose kind is review is one of a review/);
    assert.match(passedTool.description, /a review passed with these settings/);
    assert.match(passedTool.description, /compare base with what you need reviewed/);
    assert.match(passedTool.description, /dotime-queue review on the command line/);
    for (const tool of [passedTool, review]) assert.doesNotMatch(tool.description, /which no other job has|that queue_review started/, tool.name);
    const jobTool = tools.find((t) => t.name === "queue_job");
    assert.match(jobTool.description, /A job of queue_review has the outcome of the review/);
    assert.match(jobTool.description, /timed-out \(124\), could-not-start \(127\)/);
    assert.match(jobTool.description, /stopped for one a signal ended, whatever its exit code/);
    assert.match(jobTool.description, /HEAD moved in between, carries headMoved \(from, to\), says so in its text, and is never ok/);
    // What a move of HEAD does is said for each moment as the tests of queue_review show it, and never for all in one.
    assert.match(review.description, /If HEAD moves before the review job starts, so that the job runs on, or its review names, another commit, /);
    assert.match(review.description, /another commit, queue_job gives headMoved \(from, to\) and ok false, and a job that finds HEAD moved when it starts/);
    assert.match(review.description, /If HEAD is on another commit when the review command ends, the review is not checked \(4\), never a pass, with /);
    assert.doesNotMatch(review.description, /HEAD moves while the review command runs/);
    assert.match(review.description, /with the reason in review and no headMoved\. If HEAD moves after the job has ended, the result of queue_job stays/);
    assert.doesNotMatch(review.description, /before the job has ended/);
    assert.match(jobTool.description, /the verdict, which is pass only for exit 0 of a job that ran \(a pass on any other line says fail for exit 1 /);
    assert.match(jobTool.description, /a fail or not-checked is given as the line has it\)/);
    assert.match(jobTool.description, /a review skipped on its pass stamp has skipped: true and stamp, and no review/);
    assert.match(jobTool.description, /commandVerdict: the review command's own word where it differs/);
    await server.close();
});

test("malformed input: every bad line gets a JSON-RPC error or nothing, and the server keeps serving", async () => {
    const box = sandbox();
    const server = startServer(box);
    const lines = [
        "not json",
        "[]",
        '[{"jsonrpc":"2.0","id":90,"method":"ping"}]',
        '"just text"',
        '{"jsonrpc":"1.0","id":1,"method":"ping"}',
        '{"jsonrpc":"2.0","id":{},"method":"ping"}',
        '{"jsonrpc":"2.0","id":null,"method":"ping"}',
        '{"jsonrpc":"2.0","id":2}',
        '{"jsonrpc":"2.0","id":3,"method":"no/such/method"}',
        '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"no_such_tool"}}',
        '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":[1]}',
        '{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"queue_status","arguments":[]}}',
        '{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":42}}',
        "",
        "   ",
        '{"jsonrpc":"2.0","id":8,"result":{}}',
        '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":3}}',
        '{"jsonrpc":"2.0","method":"no/such/notification"}',
        `{"jsonrpc":"2.0","id":9,"method":"ping","params":{"pad":"${"x".repeat(1100 * 1024)}"}}`,
        "ÿþ{",
        '{"jsonrpc":"2.0","id":10,"method":"constructor"}',
        '{"jsonrpc":"2.0","id":11,"method":"ping"}',
    ];
    for (const line of lines) server.send(line);
    await until(() => server.replies.some((r) => r.id === 11), 20_000);
    assert.deepEqual(server.replies.map((r) => [r.id, r.error?.code ?? "ok"]), [
        [null, -32700], [null, -32600], [null, -32600], [null, -32600], [1, -32600], [null, -32600], [null, -32600],
        [2, -32600], [3, -32601], [4, -32602], [5, -32602], [6, -32602], [7, -32602], [null, -32700], [null, -32700],
        [10, -32601], [11, "ok"],
    ]);
    assert.match(server.replies[9].error.message, /^Unknown tool: no_such_tool$/);
    assert.match(server.replies[13].error.message, /longer than/);
    assert.equal(server.child.exitCode, null, "the server is still running");
    assert.equal((await server.close()).code, 0);
});

test("lineReader: lines split across chunks are joined, and a line over the limit is dropped once", () => {
    const seen = [];
    let tooLong = 0;
    const reader = lineReader((line) => seen.push(line), () => { tooLong++; }, 10);
    reader.push(Buffer.from("ab"));
    reader.push(Buffer.from("c\nde"));
    reader.push(Buffer.from("f\n0123456789"));
    reader.push(Buffer.from("abcdef"));
    reader.push(Buffer.from("more\nok\nlast"));
    reader.end();
    assert.deepEqual(seen, ["abc", "def", "ok", "last"]);
    assert.equal(tooLong, 1);
    const exact = [];
    let over = 0;
    const bounded = lineReader((line) => exact.push(line), () => { over++; }, 10);
    bounded.push(Buffer.from("0123456789\n01234567890\n01234"));
    bounded.push(Buffer.from("567890\nfits\n"));
    assert.deepEqual(exact, ["0123456789", "fits"]);
    assert.equal(over, 2);
});
