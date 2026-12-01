// Tests of the MCP server. Most start the real mcp/server.mjs and talk to it over its standard streams, one JSON
// message per line, each with a state folder of its own whose config.json sets short polls and health limits so wide
// that no reading of this computer shuts the gate. Jobs run through the real dotime-queue in a temp git repository.
// Signals are sent only to processes started here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
    asCores, asPlatform, cleanEnv, ended, fakeGitleaks, FOREVER, git, isolateProcess, makeRepo, pause, tempDir, track, until,
} from "../queue/testkit.mjs";

isolateProcess("mcp");
const { createServer, lineReader } = await import("./server.mjs");
const { argumentProblems, callTool, lostFacts, queueArgs, realToolDeps, rerunLost, rerunWords, TOOLS } = await import("./tools.mjs");
const { capacityOf, loadSettings, paths } = await import("../queue/settings.mjs");
const { createJob, jobFiles, pruneJobs, tailLines } = await import("./jobs.mjs");
const { alive } = await import("../queue/proctree.mjs");
const { takeSlot } = await import("../queue/slots.mjs");

const SERVER = fileURLToPath(new URL("./server.mjs", import.meta.url)), NODE = process.execPath;
const WIDE_OPEN = { loadPerCore: 1000, minFreeMemPct: 0, minFreeDiskGB: 0, minBatteryPct: 0 };
const MODERN_META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
const TASKS_META = { ...MODERN_META, "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } } };
const JOB_WAIT_MS = 30_000;

function sandbox(config = {}) {
    const home = tempDir("mcp-home");
    writeFileSync(join(home, "config.json"), JSON.stringify({ pollMs: 60, ...config, health: WIDE_OPEN, limits: { killGraceMs: 250 } }));
    const repo = makeRepo(join(tempDir("mcp-repo"), "shop"));
    return { home, repo, env: cleanEnv(home) };
}

/** Starts the server. detached: it leads its own process group, as a server started in a terminal does. nodeArgs:
 *  Node options before the script, such as those of asCores(). */
function startServer(box, { detached = false, cwd = box.repo, env = box.env, nodeArgs = [] } = {}) {
    const child = track(spawn(NODE, [...nodeArgs, SERVER], { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached }));
    const replies = [];
    let pending = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
        pending += chunk;
        for (let at = pending.indexOf("\n"); at >= 0; at = pending.indexOf("\n")) {
            replies.push(JSON.parse(pending.slice(0, at)));
            pending = pending.slice(at + 1);
        }
    });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
    let nextId = 0;
    const send = (message) => child.stdin.write(`${typeof message === "string" ? message : JSON.stringify(message)}\n`);
    const replyTo = async (id) => {
        await until(() => replies.some((r) => r.id === id), 20_000);
        return replies.find((r) => r.id === id);
    };
    const request = (method, params) => {
        const id = ++nextId;
        send({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
        return replyTo(id);
    };
    const call = async (name, args, meta) => {
        const reply = await request("tools/call", { name, arguments: args, ...(meta ? { _meta: meta } : {}) });
        assert.ok(reply.result, `tools/call ${name} gave ${JSON.stringify(reply)}`);
        return reply.result;
    };
    const close = () => { child.stdin.end(); return exited; };
    return { child, replies, send, request, call, close, exited, stderr: () => stderr };
}

const jobsFolder = (box) => join(box.home, "mcp-jobs");
const jobFilesOf = (box) => { try { return readdirSync(jobsFolder(box)); } catch { return []; } };

/** Starts a job, registers its runner's process group for cleanup, and gives its id. */
async function runJob(server, box, args) {
    const started = await server.call("queue_run", { cwd: box.repo, ...args });
    assert.equal(started.isError, false, started.content[0].text);
    const id = started.structuredContent.jobId;
    const pidFile = jobFiles(jobsFolder(box), id).pid;
    await until(() => existsSync(pidFile));
    track(JSON.parse(readFileSync(pidFile, "utf8")).runnerPid, { group: true });
    return id;
}

/** Polls queue_job until wanted(its fields), which may be async, says yes: the last result. */
async function jobUntil(server, id, wanted = (info) => info.state === "finished") {
    let last;
    for (const end = Date.now() + JOB_WAIT_MS; Date.now() < end;) {
        last = await server.call("queue_job", { jobId: id });
        if (await wanted(last.structuredContent)) return last;
        await pause(100);
    }
    throw new Error(`job ${id} did not reach the expected state: ${JSON.stringify(last?.structuredContent)}`);
}

const nodeCommand = (script) => [NODE, "-e", script];
const untilFile = (file) => `const fs = require("node:fs"); `
    + `const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(file)})) { clearInterval(t); console.log("done"); } }, 20);`;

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

// ---- the tools ----

test("queue_status: the status lines, with the counts as fields", async () => {
    const box = sandbox({ slots: 2 });
    const server = startServer(box);
    const status = await server.call("queue_status", {});
    assert.equal(status.isError, false);
    const lines = ["slots: 0 of 2 taken, 0 waiting; 2, set in settings", "gate: open"];
    assert.equal(status.content[0].text, lines.join("\n"));
    assert.deepEqual(status.structuredContent, {
        slots: 2, base: 2, max: 2, source: "slots", taken: 0, waiting: 0, gateOpen: true, gate: null, running: [], line: [], lines,
    });
    await server.close();
});

test("queue_status: base, max and source follow the settings file, and the CPU budget when it sets neither", async () => {
    // The server is started as a computer with a set core count and no control group, so the answers do not depend
    // on the one that runs the test.
    const under2 = "1, the CPU budget is 1 CPU, under 2; set slots in config.json for more";
    const cases = [
        [{ slots: 3, maxSlots: 6 }, 8, { base: 3, max: 6, source: "maxSlots" }, "up to 6 while the CPU has room (maxSlots set in settings)"],
        [{ slots: 3, maxSlots: 6 }, 1, { base: 3, max: 6, source: "maxSlots" }, "up to 6 while the CPU has room (maxSlots set in settings)"],
        [{}, 8, { base: 2, max: 4, source: "cores" }, "up to 4 while the CPU has room (half of 8 cores)"],
        [{}, 4, { base: 2, max: 2, source: "cores" }, "2, this computer has 4 cores"],
        [{}, 1, { base: 1, max: 1, source: "cores" }, under2],
        [{ slots: 2 }, 1, { base: 2, max: 2, source: "slots" }, "2, set in settings"],
        [{ maxSlots: 1 }, 1, { base: 1, max: 1, source: "maxSlots" }, "1, set in settings"],
        [{ maxSlots: 3 }, 1, { base: 1, max: 3, source: "maxSlots" }, "up to 3 while the CPU has room (maxSlots set in settings)"],
    ];
    for (const [config, cores, fields, reason] of cases) {
        const box = sandbox(config);
        const server = startServer(box, { nodeArgs: [...asPlatform("darwin"), ...asCores(cores)] });
        const { structuredContent: got } = await server.call("queue_status", {});
        const name = `${JSON.stringify(config)} on ${cores} cores`;
        assert.deepEqual({ slots: got.slots, base: got.base, max: got.max, source: got.source }, { slots: fields.base, ...fields }, name);
        assert.equal(got.lines[0], `slots: 0 of ${fields.base} taken, 0 waiting; ${reason}`, name);
        await server.close();
        assert.equal(server.stderr(), "", name);
    }
});

test("queue_status: a CPU limit of the control group under 2 CPUs gives the 1 slot, whatever the cores", () => {
    const box = sandbox();
    const settings = loadSettings(box.env, { warn: assert.fail });
    const status = (cores, cpuLimit) => {
        const context = () => ({
            settings, files: paths(box.env), tz: "UTC", ...realToolDeps(box.env), capacity: capacityOf(settings, cores, cpuLimit),
        });
        const reply = createServer({ context }).handleLine(JSON.stringify({
            jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "queue_status", arguments: {}, _meta: MODERN_META },
        }));
        const got = reply.result.structuredContent;
        return [{ slots: got.slots, base: got.base, max: got.max, source: got.source }, got.lines[0], reply.result.content[0].text.split("\n")[0]];
    };
    const small = "slots: 0 of 1 taken, 0 waiting; 1, the CPU budget is 1.5 CPUs, under 2; set slots in config.json for more";
    assert.deepEqual(status(64, 1.5), [{ slots: 1, base: 1, max: 1, source: "cores" }, small, small]);
    const usual = "slots: 0 of 2 taken, 0 waiting; up to 32 while the CPU has room (half of 64 cores)";
    assert.deepEqual(status(64, 2), [{ slots: 2, base: 2, max: 32, source: "cores" }, usual, usual]);
    assert.deepEqual(status(64, null), [{ slots: 2, base: 2, max: 32, source: "cores" }, usual, usual]);
});

test("queue_run: a check runs, the same check on the same commit is skipped, and queue_passed and queue_history see both", async () => {
    const box = sandbox();
    const server = startServer(box);
    const none = await server.call("queue_passed", { match: "unit tests", cwd: box.repo });
    assert.equal(none.structuredContent.stamp, false);
    assert.match(none.content[0].text, /^no stamp: no finished run on record/);
    const args = { label: "shop: unit tests", command: nodeCommand("console.log('all green')") };
    const first = await runJob(server, box, args);
    const ran = (await jobUntil(server, first)).structuredContent;
    assert.equal(ran.exitCode, 0);
    assert.equal(ran.outcome, "ran");
    assert.equal(ran.ok, true);
    assert.equal(ran.tail, "all green");
    const passed = await server.call("queue_passed", { match: "unit tests", cwd: box.repo });
    assert.equal(passed.structuredContent.stamp, true);
    assert.match(passed.content[0].text, /^stamp: commit [0-9a-f]{8}, passed 0 min ago by "shop: unit tests"/);
    const second = await runJob(server, box, args);
    const skipped = await jobUntil(server, second);
    assert.equal(skipped.structuredContent.outcome, "skipped");
    assert.equal(skipped.structuredContent.exitCode, 0);
    assert.equal(skipped.structuredContent.ok, true);
    assert.equal(skipped.structuredContent.stamp.head, passed.structuredContent.head);
    assert.match(skipped.content[0].text, /finished, exit 0, outcome skipped\nlast 1 lines of output:\ndotime-queue: skipped: "shop: unit tests"/);
    const third = await runJob(server, box, { ...args, noSkip: true });
    assert.equal((await jobUntil(server, third)).structuredContent.outcome, "ran");
    const history = await server.call("queue_history", { days: 1 });
    assert.match(history.content[0].text, /jobs 3$/m);
    assert.match(history.content[0].text, /^shop: jobs 3, failed 0, .*skipped 1/m);
    assert.equal(history.structuredContent.jobs, 3);
    const outside = await server.call("queue_passed", { match: "unit", cwd: tempDir("mcp-plain") });
    assert.equal(outside.content[0].text, "no stamp: this folder is not a git checkout");
    await server.close();
});

test("queue_run: the state folder and job files are private, and a key in the command is stored nowhere", async () => {
    const box = sandbox();
    // A fresh state folder, made by the server.
    const home = join(tempDir("mcp-fresh"), "state");
    mkdirSync(home);
    writeFileSync(join(home, "config.json"), readFileSync(join(box.home, "config.json")));
    chmodSync(home, 0o755);
    const fresh = { ...box, home, env: { ...box.env, DOTIME_HOME: home } };
    const server = startServer(fresh);
    const key = `fake${randomBytes(9).toString("hex")}`;
    writeFileSync(join(box.repo, "echo.js"), "console.log(process.argv[2].length)\n");
    git(box.repo, "add", "echo.js");
    git(box.repo, "commit", "-q", "-m", "echo");
    const args = { label: "shop: unit tests", command: [NODE, "echo.js", `--api-key=${key}`] };
    const started = await server.call("queue_run", { cwd: box.repo, ...args });
    assert.equal(started.content[0].text.includes(key), false);
    const id = started.structuredContent.jobId;
    await until(() => existsSync(jobFiles(jobsFolder(fresh), id).pid));
    track(JSON.parse(readFileSync(jobFiles(jobsFolder(fresh), id).pid, "utf8")).runnerPid, { group: true });
    const done = (await jobUntil(server, id)).structuredContent;
    assert.deepEqual([done.exitCode, done.tail], [0, String(`--api-key=${key}`.length)], "the job got the real words");
    const mode = (path) => statSync(path).mode & 0o777;
    assert.equal(mode(home), 0o700);
    assert.equal(mode(jobsFolder(fresh)), 0o700);
    assert.equal(mode(join(home, "journal.jsonl")), 0o600);
    const files = jobFiles(jobsFolder(fresh), id);
    for (const file of [files.request, files.log, files.pid, files.exit]) assert.equal(mode(file), 0o600, file);
    for (const file of [files.request, join(home, "journal.jsonl")]) assert.equal(readFileSync(file, "utf8").includes(key), false, file);
    assert.equal(JSON.parse(readFileSync(files.request, "utf8")).redacted, true);
    const passed = await server.call("queue_passed", { match: "unit tests", cwd: box.repo });
    assert.equal(passed.structuredContent.stamp, true);
    assert.equal(JSON.stringify(passed).includes(key), false);
    assert.match(passed.structuredContent.command, /"--api-key=\*\*\*"$/);
    const job = await server.call("queue_job", { jobId: id });
    assert.equal(JSON.stringify(job.structuredContent.command).includes(key), false);
    await server.close();
    assert.match(server.stderr(), /made the state folder .* private: mode 0755 -> 0700/);
});

test("queue_run: a failing command finishes with its own exit code, outcome ran, and its output", async () => {
    const box = sandbox();
    const server = startServer(box);
    const id = await runJob(server, box, { label: "shop: lint", command: nodeCommand("console.error('two problems'); process.exit(1)") });
    const failed = await jobUntil(server, id);
    assert.equal(failed.structuredContent.exitCode, 1);
    assert.equal(failed.structuredContent.outcome, "ran");
    assert.equal(failed.structuredContent.ok, false);
    assert.equal(failed.structuredContent.flaky, null);
    assert.match(failed.content[0].text, /^job [0-9a-f]{24} "shop: lint": finished, exit 1, outcome ran\nlast 1 lines of output:\ntwo problems$/);
    const short = await server.call("queue_job", { jobId: id, tailLines: 0 });
    assert.equal(short.content[0].text.includes("two problems"), false);
    await server.close();
});

test("queue_job: the job's output comes back without control characters, with its lines, tabs and text kept", async () => {
    const box = sandbox();
    const server = startServer(box);
    const script = String.raw`console.log("\u001b[31mred\u001b[0m\tcell"); console.log("\u001b]0;title\u0007two\u0007");`
        + String.raw` console.log("three\u009b\u202e")`;
    const id = await runJob(server, box, { label: "shop: lint", command: nodeCommand(script) });
    const done = await jobUntil(server, id);
    const { tail } = done.structuredContent;
    assert.equal(tail, "[31mred[0m\tcell\n]0;titletwo\nthree");
    assert.match(done.content[0].text, /\nlast 3 lines of output:\n\[31mred\[0m\tcell\n\]0;titletwo\nthree$/);
    assert.equal(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202e]/.test(done.content[0].text), false, done.content[0].text);
    await server.close();
});

test("queue_job: a failed job carries the reason from its journal line, a passed one has none", async () => {
    const box = sandbox();
    const server = startServer(box);
    const failedId = await runJob(server, box, {
        label: "shop: fetch", command: nodeCommand("console.error('Error: read ECONNRESET'); process.exit(1)"),
    });
    const failed = await jobUntil(server, failedId);
    assert.deepEqual(failed.structuredContent.reason, { class: "network", sign: "ECONNRESET" });
    const passedId = await runJob(server, box, { label: "shop: fetch", command: nodeCommand("process.exit(0)") });
    const passed = await jobUntil(server, passedId);
    assert.equal(passed.structuredContent.exitCode, 0);
    assert.equal("reason" in passed.structuredContent, false);
    await server.close();
});

test("queue_job: a check that passed and then failed on the same clean commit is flaky; its pass is not", async () => {
    const box = sandbox();
    const server = startServer(box);
    const runs = join(tempDir("mcp-flaky"), "runs");
    const script = `const fs = require("node:fs"); const seen = fs.existsSync(${JSON.stringify(runs)}); `
        + `fs.writeFileSync(${JSON.stringify(runs)}, "x"); process.exit(seen ? 1 : 0)`;
    const args = { label: "shop: unit tests", command: nodeCommand(script), noSkip: true };
    const passed = (await jobUntil(server, await runJob(server, box, args))).structuredContent;
    assert.deepEqual([passed.exitCode, passed.flaky], [0, null]);
    const failed = await jobUntil(server, await runJob(server, box, args));
    const note = "flaky: this check passed and failed on the same commit once in 14 days, last 0 min ago; "
        + "the failure may not come from your change";
    assert.equal(failed.structuredContent.exitCode, 1);
    assert.deepEqual(failed.structuredContent.flaky, {
        mixedCommits: 1, passes: 1, fails: 1, lastEndedAt: failed.structuredContent.flaky.lastEndedAt, note,
    });
    assert.match(failed.structuredContent.flaky.lastEndedAt, /^\d{4}-\d\d-\d\dT/);
    assert.match(failed.content[0].text, new RegExp(`^job [0-9a-f]{24} "shop: unit tests": finished, exit 1, outcome ran; ${note}\n`));
    await server.close();
});

test("queue_run: words that look like flags or shell code reach the command as they are", async () => {
    const box = sandbox();
    const server = startServer(box);
    const words = ["--label", "$(touch hacked)", "a b; rm -rf x", "*", "--"];
    const script = "console.log(JSON.stringify(process.argv.slice(1)))";
    const id = await runJob(server, box, { label: "--odd: build words", command: [NODE, "-e", script, "--", ...words], kind: "build", maxRunMin: 5 });
    const done = await jobUntil(server, id);
    assert.equal(done.structuredContent.exitCode, 0);
    assert.deepEqual(JSON.parse(done.structuredContent.tail), words);
    assert.equal(existsSync(join(box.repo, "hacked")), false);
    await server.close();
});

test("queue_run: a job waits while the slots are full, and Ctrl-C of the server leaves the jobs running and nothing else", async () => {
    const box = sandbox({ slots: 1 });
    const server = startServer(box, { detached: true });
    const flag = join(tempDir("mcp-flag"), "go");
    const holder = await runJob(server, box, { label: "shop: build site", command: nodeCommand(untilFile(flag)) });
    await jobUntil(server, holder, (info) => info.state === "running");
    const waiter = await runJob(server, box, { label: "shop: build docs", command: nodeCommand("console.log('docs')") });
    const waiting = await jobUntil(server, waiter, (info) => info.state === "waiting");
    assert.equal(waiting.structuredContent.position, 1);
    assert.match(waiting.content[0].text, /: waiting, position 1 in line$/m);
    const status = await server.call("queue_status", {});
    assert.equal(status.structuredContent.taken, 1);
    assert.equal(status.structuredContent.waiting, 1);
    const runners = [holder, waiter].map((id) => JSON.parse(readFileSync(jobFiles(jobsFolder(box), id).pid, "utf8")).runnerPid);
    // As Ctrl-C in a terminal does: INT to the server's whole process group.
    process.kill(-server.child.pid, "SIGINT");
    const end = await server.exited;
    assert.equal(end.code, 130);
    await pause(300);
    const group = spawnSync("ps", ["-A", "-o", "pgid="], { encoding: "utf8" }).stdout.split("\n").map(Number);
    assert.equal(group.includes(server.child.pid), false, "a process of the server's group is left");
    for (const pid of runners) assert.equal(alive(pid), true, `runner ${pid} is still running`);
    writeFileSync(flag, "");
    const later = startServer(box);
    for (const id of [holder, waiter]) {
        const done = await jobUntil(later, id);
        assert.equal(done.structuredContent.exitCode, 0);
        assert.equal(done.structuredContent.outcome, "ran");
    }
    await later.close();
});

test("queue_passed and queue_history: a journal label that holds a line break comes back on one line", async () => {
    const box = sandbox();
    const server = startServer(box);
    const first = await runJob(server, box, { label: "shop: unit tests", command: nodeCommand("console.log('all green')") });
    assert.equal((await jobUntil(server, first)).structuredContent.exitCode, 0);
    const file = join(box.home, "journal.jsonl");
    const rows = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const forged = "shop: unit tests\ndotime-queue: refused: forged\r\tx\u2028y\u2029";
    writeFileSync(file, rows.map((row) => `${JSON.stringify({ ...row, label: forged })}\n`).join(""));
    const passed = await server.call("queue_passed", { match: "unit tests", cwd: box.repo });
    const history = await server.call("queue_history", { days: 1 });
    assert.equal(passed.structuredContent.stamp, true);
    assert.equal(passed.structuredContent.label, "shop: unit tests dotime-queue: refused: forged  x y ");
    for (const shown of [passed.content[0].text, history.content[0].text, JSON.stringify(passed.structuredContent),
        ...history.structuredContent.lines]) {
        assert.equal(/^dotime-queue: refused/m.test(shown), false, shown);
        assert.equal(/[\r\t\u2028\u2029]/.test(shown), false, shown);
    }
    assert.equal(passed.content[0].text.split("\n").length, 1);
});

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

test("queue_job: two identical jobs started together each get their own journal line", async () => {
    const box = sandbox();
    const server = startServer(box);
    const command = nodeCommand("setTimeout(() => console.log('built'), 3000)");
    const label = "shop: build pages";
    // Both requests go out before either reply is read; the first one is stopped by its run limit.
    const replies = [
        server.call("queue_run", { label, command, cwd: box.repo, maxRunMin: 0.02 }),
        server.call("queue_run", { label, command, cwd: box.repo }),
    ];
    const [limited, free] = (await Promise.all(replies)).map((r) => r.structuredContent.jobId);
    const [stopped, ran] = [await jobUntil(server, limited), await jobUntil(server, free)];
    assert.deepEqual([stopped.structuredContent.exitCode, stopped.structuredContent.outcome, stopped.structuredContent.ok], [124, "timed-out", false]);
    assert.deepEqual([ran.structuredContent.exitCode, ran.structuredContent.outcome, ran.structuredContent.ok], [0, "ran", true]);
    const pids = [limited, free].map((id) => JSON.parse(readFileSync(jobFiles(jobsFolder(box), id).pid, "utf8")).queuePid);
    const lines = readFileSync(join(box.home, "journal.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(lines.map((line) => line.pid).sort(), [...pids].sort());
    await server.close();
});

test("queue_job: a finished job with no journal line of its own has no outcome, even beside an identical one", async () => {
    const box = sandbox();
    const server = startServer(box);
    const args = { label: "shop: build pages", command: nodeCommand("console.log('built')") };
    const done = await jobUntil(server, await runJob(server, box, args));
    assert.equal(done.structuredContent.outcome, "ran");
    const id = "cd".repeat(12);
    const files = createJob(jobsFolder(box), id, { v: 1, id, ...args, cwd: box.repo, createdAt: Date.now() - 5000 });
    writeFileSync(files.pid, JSON.stringify({ runnerPid: 1, runnerStartedAt: 0, queuePid: 999_999, startedAt: Date.now() - 5000 }));
    writeFileSync(files.exit, JSON.stringify({ exit: 0, signal: null, endedAt: Date.now() }));
    const orphan = await server.call("queue_job", { jobId: id });
    assert.equal(orphan.structuredContent.outcome, null);
    assert.equal(orphan.structuredContent.ok, false);
    assert.match(orphan.content[0].text, /outcome unknown \(no journal line found\)/);
    await server.close();
});

test("queue_run: a relative DOTIME_HOME is made absolute where the server starts, so the job uses the same state folder", async () => {
    const box = sandbox();
    const env = { ...box.env, DOTIME_HOME: basename(box.home) };
    const server = startServer(box, { cwd: dirname(box.home), env });
    const id = await runJob(server, box, { label: "shop: build pages", command: nodeCommand("console.log('built')") });
    const done = await jobUntil(server, id);
    assert.deepEqual([done.structuredContent.exitCode, done.structuredContent.outcome], [0, "ran"]);
    assert.equal(existsSync(join(box.home, "journal.jsonl")), true);
    assert.equal(existsSync(join(box.repo, basename(box.home))), false, "no second state folder inside the job's folder");
    await server.close();
});

test("queue_run: past mcpMaxJobs jobs that still wait or run, a further one is refused until one has finished", async () => {
    const box = sandbox({ mcpMaxJobs: 1 });
    const server = startServer(box);
    const flag = join(tempDir("mcp-flag"), "go");
    const first = await runJob(server, box, { label: "shop: build site", command: nodeCommand(untilFile(flag)) });
    const filesBefore = jobFilesOf(box).length;
    const refused = await server.call("queue_run", { label: "shop: build docs", command: nodeCommand("1"), cwd: box.repo });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /^queue_run refused: 1 jobs started here are still waiting or running, and mcpMaxJobs in config\.json allows 1;/);
    assert.equal(jobFilesOf(box).length, filesBefore, "nothing was started");
    writeFileSync(flag, "");
    await jobUntil(server, first);
    const later = await runJob(server, box, { label: "shop: build docs", command: nodeCommand("1") });
    assert.equal((await jobUntil(server, later)).structuredContent.exitCode, 0);
    await server.close();
});

test("queue_job: an unknown id is a tool error, and a job whose runner ended without a result is lost", async () => {
    const box = sandbox();
    const server = startServer(box);
    const unknown = await server.call("queue_job", { jobId: "0".repeat(24) });
    assert.equal(unknown.isError, true);
    assert.match(unknown.content[0].text, /unknown job 0{24}: it was never started here or was pruned after 7 days/);
    const gone = spawnSync(NODE, ["-e", "console.log(process.pid)"], { encoding: "utf8" });
    const id = "ab".repeat(12);
    const files = createJob(jobsFolder(box), id, { v: 1, id, label: "shop: lost", command: ["true"], cwd: box.repo, createdAt: Date.now() });
    writeFileSync(files.pid, JSON.stringify({ runnerPid: Number(gone.stdout), runnerStartedAt: Date.now() - 1000, queuePid: 1, startedAt: Date.now() }));
    writeFileSync(files.log, "dotime-queue: in line\n");
    const lost = await server.call("queue_job", { jobId: id });
    assert.equal(lost.isError, false);
    assert.equal(lost.structuredContent.state, "lost");
    assert.match(lost.content[0].text, /lost; the run was cut off: the machine restarted or the queue process died; nothing ran to the end\n/);
    assert.deepEqual([lost.structuredContent.lostAt, lost.structuredContent.rerunAs], [null, null], "no journal line, no re-run");
    await server.close();
});

// ---- tasks ----

/** Starts queue_run as a task and gives the CreateTaskResult, with the runner's group registered for cleanup. */
async function startTask(server, box, args) {
    const created = await server.call("queue_run", { cwd: box.repo, ...args }, TASKS_META);
    assert.equal(created.resultType, "task", JSON.stringify(created));
    const pidFile = jobFiles(jobsFolder(box), created.taskId).pid;
    await until(() => existsSync(pidFile));
    track(JSON.parse(readFileSync(pidFile, "utf8")).runnerPid, { group: true });
    return created;
}

async function taskUntil(server, taskId, wanted = (task) => task.status !== "working") {
    let last;
    for (const end = Date.now() + JOB_WAIT_MS; Date.now() < end;) {
        last = await server.request("tasks/get", { taskId, _meta: MODERN_META });
        assert.ok(last.result, JSON.stringify(last));
        if (wanted(last.result)) return last.result;
        await pause(100);
    }
    throw new Error(`task ${taskId} did not reach the expected state: ${JSON.stringify(last?.result)}`);
}

test("tasks: queue_run with the tasks extension answers with a task, and tasks/get gives the result once it passed", async () => {
    const box = sandbox();
    const server = startServer(box);
    const flag = join(tempDir("mcp-flag"), "go");
    const created = await startTask(server, box, { label: "shop: unit tests", command: nodeCommand(untilFile(flag)) });
    assert.match(created.taskId, /^[0-9a-f]{24}$/);
    assert.deepEqual(
        [created.status, created.statusMessage, created.ttlMs, created.pollIntervalMs, created.content],
        ["working", "starting", null, 5000, undefined],
    );
    for (const at of [created.createdAt, created.lastUpdatedAt]) assert.match(at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.equal(created["_meta"]["io.modelcontextprotocol/serverInfo"].name, "dotime-mcp");
    const running = await taskUntil(server, created.taskId, (task) => task.statusMessage.startsWith("running"));
    assert.deepEqual([running.resultType, running.status, running.statusMessage], ["complete", "working", "running for 0 min"]);
    writeFileSync(flag, "");
    const done = await taskUntil(server, created.taskId);
    assert.deepEqual([done.status, done.result.isError, done.result.structuredContent.outcome], ["completed", false, "ran"]);
    assert.equal(done.statusMessage, "finished, exit 0, outcome ran");
    assert.equal(done.result.structuredContent.tail, "done");
    const job = await server.call("queue_job", { jobId: created.taskId });
    assert.deepEqual(done.result.content, job.content);
    assert.equal(done.lastUpdatedAt, job.structuredContent.endedAt);
    await server.close();
});

test("tasks: queue_security with the tasks extension answers with a task, completed with its exit code and counts", async () => {
    const box = sandbox();
    // No gitleaks on this PATH: the check cannot run, which is exit 4, not a pass.
    const server = startServer(box, { env: { ...box.env, PATH: [dirname(NODE), "/usr/bin", "/bin"].join(":") } });
    const created = await server.call("queue_security", { cwd: box.repo, offline: true }, TASKS_META);
    assert.equal(created.resultType, "task", JSON.stringify(created));
    const pidFile = jobFiles(jobsFolder(box), created.taskId).pid;
    await until(() => existsSync(pidFile));
    track(JSON.parse(readFileSync(pidFile, "utf8")).runnerPid, { group: true });
    const done = await taskUntil(server, created.taskId);
    assert.deepEqual([done.status, done.result.isError, done.result.structuredContent.exitCode], ["completed", true, 4]);
    assert.deepEqual(done.result.structuredContent.reason, { class: "not-checked" });
    assert.deepEqual(done.result.structuredContent.security.notChecked, ["secrets"]);
    assert.match(done.result.structuredContent.tail, /^security: secrets: not checked; gitleaks was not found on PATH$/m);
    await server.close();
});

// ---- queue_release ----

// A fake target for `dotime-queue release`: nothing real is deployed. The deploy writes the commit it was handed to
// live/current.txt, and verify passes once that file is there. gitleaks is a fake that finds nothing.
const RELEASE_DEPLOY = `require("node:fs").writeFileSync(require("node:path").join(__dirname, "current.txt"), `
    + "process.env.DOTIME_RELEASE_COMMIT);\n";
const RELEASE_VERIFY = `process.exit(require("node:fs").existsSync(require("node:path").join(__dirname, "current.txt")) ? 0 : 1);\n`;

/** A state folder, a fake target, a repository "shop" with dotime.release.json committed, and a fake gitleaks first
 *  on PATH. */
function releaseSandbox(config = {}) {
    const home = tempDir("mcp-release-home");
    writeFileSync(join(home, "config.json"), JSON.stringify({ pollMs: 60, ...config, health: WIDE_OPEN, limits: { killGraceMs: 250 } }));
    const live = tempDir("mcp-release-live");
    writeFileSync(join(live, "deploy.cjs"), RELEASE_DEPLOY);
    writeFileSync(join(live, "verify.cjs"), RELEASE_VERIFY);
    const release = { deploy: [NODE, join(live, "deploy.cjs")], verify: { command: [NODE, join(live, "verify.cjs")], tries: 1, everySec: 1 } };
    const repo = makeRepo(join(tempDir("mcp-release-repo"), "shop"), { "notes.txt": "first\n", "dotime.release.json": JSON.stringify(release) });
    const bin = tempDir("mcp-release-bin");
    fakeGitleaks(bin);
    const PATH = [bin, dirname(NODE), "/usr/bin", "/bin"].join(":");
    return { home, repo, live, env: cleanEnv(home, { PATH }) };
}
const liveCommit = (box) => { try { return readFileSync(join(box.live, "current.txt"), "utf8"); } catch { return null; } };
const requestOf = (box, id) => JSON.parse(readFileSync(jobFiles(jobsFolder(box), id).request, "utf8"));

/** Starts queue_release, registers its runner's process group for cleanup, and gives its id. */
async function releaseJob(server, box, args, meta) {
    const started = await server.call("queue_release", { cwd: box.repo, ...args }, meta);
    assert.equal(started.isError ?? false, false, JSON.stringify(started));
    const id = started.structuredContent?.jobId ?? started.taskId;
    const pidFile = jobFiles(jobsFolder(box), id).pid;
    await until(() => existsSync(pidFile));
    track(JSON.parse(readFileSync(pidFile, "utf8")).runnerPid, { group: true });
    return { id, started };
}

test("queue_release: dryRun is a job of dotime-queue release --dry-run; queue_job gives its text, outcome dry-run", async () => {
    const box = releaseSandbox();
    const server = startServer(box);
    const { id, started } = await releaseJob(server, box, { dryRun: true });
    assert.deepEqual(started.structuredContent, {
        jobId: id, state: "starting", label: "shop: release", command: ["dotime-queue", "release", "--dry-run"],
        cwd: realpathSync(box.repo), dryRun: true,
    });
    const request = requestOf(box, id);
    // No label given: the command makes its own default, so the words name none.
    assert.deepEqual([request.queueArgs, request.kind, request.dryRun, request.label], [["release", "--dry-run"], "release", true, "shop: release"]);
    const done = await jobUntil(server, id);
    const info = done.structuredContent;
    assert.deepEqual([info.exitCode, info.outcome, info.ok], [0, "dry-run", true]);
    assert.match(info.tail, /^release: dry run, nothing is run; repository \S+shop, commit [0-9a-f]{8}, tree clean$/m);
    assert.match(info.tail, /^release: \d+\. deploy: run limit \d+ min; command /m);
    assert.match(done.content[0].text, /, exit 0, outcome dry-run\n/);
    assert.equal(liveCommit(box), null, "nothing was deployed");
    await server.close();
});

test("queue_release: a dirty tree is refused, exit 5, outcome refused, and nothing is deployed", async () => {
    const box = releaseSandbox();
    writeFileSync(join(box.repo, "notes.txt"), "not committed\n");
    const server = startServer(box);
    const { id } = await releaseJob(server, box, { label: "shop: ship", maxWait: 5 });
    assert.deepEqual(requestOf(box, id).queueArgs, ["release", "--label=shop: ship", "--max-wait=5"]);
    const done = await jobUntil(server, id);
    const info = done.structuredContent;
    assert.deepEqual([info.exitCode, info.outcome, info.ok], [5, "refused", false]);
    assert.match(info.tail, /release: refused: exit 5; the working tree has uncommitted changes; .*nothing was deployed/);
    assert.match(done.content[0].text, /, exit 5, outcome refused\n/);
    assert.equal(liveCommit(box), null);
    await server.close();
});

test("queue_release: a release that deploys and verifies is released, exit 0, and the tasks extension gets it as a task", async () => {
    const box = releaseSandbox();
    const server = startServer(box);
    const head = git(box.repo, "rev-parse", "HEAD").trim();
    const { id, started } = await releaseJob(server, box, {}, TASKS_META);
    assert.equal(started.resultType, "task", JSON.stringify(started));
    const done = await taskUntil(server, id);
    assert.deepEqual([done.status, done.result.isError, done.statusMessage], ["completed", false, "finished, exit 0, outcome released"]);
    const info = done.result.structuredContent;
    assert.deepEqual([info.exitCode, info.outcome, info.ok, info.label], [0, "released", true, "shop: release"]);
    assert.match(info.tail, /release: released: commit [0-9a-f]{8} is live, verified on try 1/);
    assert.equal(liveCommit(box), head);
    const rows = journalOf(box);
    assert.deepEqual(rows.map((r) => [r.label, r.kind]), [["shop: release security", "security"], ["shop: release", "release"]]);
    await server.close();
});

test("queue_release: a waiting release leaves the line by its job id, and nothing is deployed", async () => {
    const box = releaseSandbox({ slots: 1 });
    const server = startServer(box);
    const holder = await runJob(server, box, { label: "shop: build site", command: nodeCommand(FOREVER) });
    await jobUntil(server, holder, (info) => info.state === "running");
    const { id } = await releaseJob(server, box, {});
    await jobUntil(server, id, (info) => info.state === "waiting");
    const left = await server.call("queue_cancel", { jobId: id });
    assert.equal(left.isError, false, left.content[0].text);
    assert.deepEqual([left.structuredContent.cancelled, left.structuredContent.jobId, left.structuredContent.was], [true, id, "waiting in line"]);
    const info = (await jobUntil(server, id)).structuredContent;
    assert.deepEqual([info.exitCode, info.outcome, info.ok], [5, "refused", false]);
    assert.match(info.tail, /^dotime-queue: release: refused: exit 5; the release job ended with exit 8 before its first step; nothing was deployed$/m);
    assert.equal(liveCommit(box), null);
    // Nothing is stranded: the line is empty, no cancel request is left, and the release claim is let go of.
    assert.deepEqual((await server.call("queue_status", {})).structuredContent.line, []);
    assert.deepEqual(cancelFiles(box), []);
    assert.deepEqual(readdirSync(join(box.home, "release-locks")), []);
    await server.call("queue_cancel", { jobId: holder });
    await jobUntil(server, holder);
    await server.close();
});

test("queue_release: a repository without dotime.release.json ends exit 2, bad-config, and its task is an error", async () => {
    const box = releaseSandbox();
    git(box.repo, "rm", "-q", "dotime.release.json");
    git(box.repo, "commit", "-q", "-m", "no release config");
    const server = startServer(box);
    const { id, started } = await releaseJob(server, box, {}, TASKS_META);
    assert.equal(started.resultType, "task", JSON.stringify(started));
    const done = await taskUntil(server, id);
    assert.deepEqual([done.status, done.result.isError, done.statusMessage], ["completed", true, "finished, exit 2, outcome bad-config"]);
    const info = done.result.structuredContent;
    assert.deepEqual([info.exitCode, info.outcome, info.ok], [2, "bad-config", false]);
    assert.match(info.tail, /^dotime-queue: dotime\.release\.json: not found at the git top folder /m);
    assert.equal(liveCommit(box), null);
    await server.close();
});

test("queue_release: with no label, an odd folder name is left to the command's own default label, so a dry run works", async () => {
    const box = releaseSandbox();
    // A direction mark is refused in a given --label, but the command's own default label of a dry run takes it.
    const odd = join(dirname(box.repo), "shop‎web");
    git(box.repo, "clone", "-q", box.repo, odd);
    const server = startServer(box);
    const { id } = await releaseJob(server, { ...box, repo: odd }, { dryRun: true });
    const request = requestOf(box, id);
    assert.deepEqual([request.queueArgs, request.label], [["release", "--dry-run"], "shop‎web: release"]);
    const info = (await jobUntil(server, id)).structuredContent;
    assert.deepEqual([info.exitCode, info.outcome, info.ok], [0, "dry-run", true]);
    await server.close();
});

/** A release job of this server whose runner and queue process are gone, as after a restart. more: fields of the
 *  request, and exit: the exit file to write, for one that ended without a release exit code. */
function goneReleaseJob(box, id, { exit = null, ...more } = {}) {
    const gone = Number(spawnSync(NODE, ["-e", "console.log(process.pid)"], { encoding: "utf8" }).stdout);
    const at = Date.now() - 60_000;
    const words = ["release"];
    const files = createJob(jobsFolder(box), id, {
        v: 1, id, label: "shop: release", command: ["dotime-queue", ...words], cwd: box.repo, queueArgs: words, kind: "release", createdAt: at, ...more,
    });
    writeFileSync(files.pid, JSON.stringify({ runnerPid: gone, runnerStartedAt: at, queuePid: gone, startedAt: at }));
    if (exit) writeFileSync(files.exit, JSON.stringify({ ...exit, endedAt: Date.now() }));
    return files;
}

test("queue_release: a lost release, or one that ended with no release exit code, says the deploy may have run", async () => {
    const box = releaseSandbox();
    const server = startServer(box);
    const lost = "1a".repeat(12), killed = "2b".repeat(12);
    // rerunIfLost is never given by queue_release; a request that holds it anyway is still never started again.
    const lostFiles = goneReleaseJob(box, lost, { rerunIfLost: true });
    goneReleaseJob(box, killed, { exit: { exit: null, signal: "SIGKILL" } });
    const mayHaveRun = "the deploy may have run, and may still be running if only the runner died; check dotime-queue releases and "
        + "the live state before releasing again";
    const job = await server.call("queue_job", { jobId: lost });
    assert.equal(job.structuredContent.state, "lost");
    assert.ok(job.content[0].text.includes(`lost; the release was cut off: the machine restarted or the queue process died; ${mayHaveRun}`),
        job.content[0].text);
    for (const said of ["nothing ran to the end", "run it again", "started again"]) assert.equal(job.content[0].text.includes(said), false, said);
    const task = (await server.request("tasks/get", { taskId: lost, _meta: MODERN_META })).result;
    assert.equal(task.status, "failed");
    assert.ok(task.error.message.includes(mayHaveRun), task.error.message);
    const ended = await server.call("queue_job", { jobId: killed });
    assert.deepEqual([ended.structuredContent.exitCode, ended.structuredContent.outcome, ended.structuredContent.ok], [null, null, false]);
    assert.ok(ended.content[0].text.includes(`, exit none (signal SIGKILL), outcome unknown; ${mayHaveRun}`), ended.content[0].text);
    // The calls that start lost jobs again, queue_run and tasks/get above among them, never start a release again.
    const quick = await runJob(server, box, { label: "shop: lint", command: nodeCommand("") });
    await jobUntil(server, quick);
    assert.equal(existsSync(lostFiles.rerun), false, "the lost release is not started again");
    assert.equal(jobFilesOf(box).filter((name) => name.endsWith(".json")).length, 3, "no new job besides the one queue_run started");
    await server.close();
});

test("queue_release: a finished release has flaky null, also when its journal lines would make any other job's check flaky", async () => {
    const box = releaseSandbox();
    const server = startServer(box);
    const { id } = await releaseJob(server, box, { dryRun: true });
    const dry = (await jobUntil(server, id)).structuredContent;
    assert.deepEqual([dry.outcome, Object.hasOwn(dry, "flaky"), dry.flaky], ["dry-run", true, null]);
    // A release job that ended 6, whose own line failed and whose label passed before on the same clean commit. The lines
    // carry no kind, so only queue_job's own rule for a release keeps flaky null here.
    const gone = "3c".repeat(12);
    const files = goneReleaseJob(box, gone, { exit: { exit: 6, signal: null } });
    const { queuePid, startedAt } = JSON.parse(readFileSync(files.pid, "utf8"));
    const head = git(box.repo, "rev-parse", "HEAD").trim();
    const line = (pid, exit, ago) => JSON.stringify({
        label: "shop: release", cmd: "dotime-queue release", project: "shop", cwd: box.repo, head, clean: true, outcome: "ran", exit, pid,
        queuedAt: new Date(startedAt).toISOString(), startedAt: new Date(startedAt).toISOString(), endedAt: new Date(Date.now() - ago).toISOString(),
    });
    writeFileSync(join(box.home, "journal.jsonl"), `${line(queuePid + 1, 0, 50_000)}\n${line(queuePid, 6, 40_000)}\n`);
    const ended = (await server.call("queue_job", { jobId: gone })).structuredContent;
    assert.deepEqual([ended.exitCode, ended.outcome, Object.hasOwn(ended, "flaky"), ended.flaky], [6, "rolled-back", true, null]);
    assert.equal(ended.state, "finished");
    await server.close();
});

test("queue_release: with no label, the default label is the git top folder's name, also when cwd is a folder below it", async () => {
    const box = releaseSandbox();
    const below = join(box.repo, "web", "pages");
    mkdirSync(below, { recursive: true });
    const server = startServer(box);
    const { id, started } = await releaseJob(server, { ...box, repo: below }, { dryRun: true });
    assert.deepEqual([started.structuredContent.label, started.structuredContent.cwd], ["shop: release", realpathSync(below)]);
    const request = requestOf(box, id);
    assert.deepEqual([request.queueArgs, request.label], [["release", "--dry-run"], "shop: release"]);
    const info = (await jobUntil(server, id)).structuredContent;
    assert.deepEqual([info.exitCode, info.outcome, info.label], [0, "dry-run", "shop: release"]);
    await server.close();
});

test("queue_release: a given label with spaces around it is trimmed in the job, its words and the request", async () => {
    const box = releaseSandbox();
    const server = startServer(box);
    const { id, started } = await releaseJob(server, box, { label: "  shop: ship  ", dryRun: true });
    assert.equal(started.structuredContent.label, "shop: ship");
    assert.deepEqual(started.structuredContent.command, ["dotime-queue", "release", "--label=shop: ship", "--dry-run"]);
    const request = requestOf(box, id);
    assert.deepEqual([request.queueArgs, request.label], [["release", "--label=shop: ship", "--dry-run"], "shop: ship"]);
    const info = (await jobUntil(server, id)).structuredContent;
    assert.deepEqual([info.exitCode, info.outcome, info.label], [0, "dry-run", "shop: ship"]);
    await server.close();
});

// A server whose git, asked for the top folder, does not answer in time: spawnSync gives what it gives at its timeout.
const SLOW_GIT = ["--import", `data:text/javascript,${encodeURIComponent("import cp from \"node:child_process\"; "
    + "import { syncBuiltinESMExports } from \"node:module\"; const real = cp.spawnSync; "
    + "cp.spawnSync = (file, args, options) => (file === \"git\" && args.includes(\"--show-toplevel\") ? { status: null, "
    + "signal: \"SIGTERM\", stdout: \"\", stderr: \"\", error: Object.assign(new Error(\"spawnSync git ETIMEDOUT\"), "
    + "{ code: \"ETIMEDOUT\" }) } : real(file, args, options)); syncBuiltinESMExports();")}`];

test("queue_release: a git that does not answer in time is refused as not checked, not as a folder outside git", async () => {
    const box = releaseSandbox();
    const server = startServer(box, { nodeArgs: SLOW_GIT });
    const out = await server.call("queue_release", { cwd: box.repo, dryRun: true });
    assert.equal(out.isError, true, JSON.stringify(out));
    assert.equal(out.content[0].text,
        "invalid arguments for queue_release: git did not answer within 10 s; run it again when the computer is less busy");
    assert.equal(out.content[0].text.includes("not in a git repository"), false);
    assert.deepEqual(jobFilesOf(box), [], "nothing was started");
    await server.close();
});

test("queue_release: each exit code of dotime-queue release has its outcome word, and a dry run is dry-run only on exit 0", async () => {
    const { releaseOutcome } = await import("./tools.mjs");
    const words = [[0, "released"], [5, "refused"], [6, "rolled-back"], [7, "not-restored"], [75, "gave-up"], [130, "left"], [2, "bad-config"]];
    for (const [exit, word] of words) assert.equal(releaseOutcome(exit), word, `exit ${exit}`);
    for (const exit of [1, 3, 8, 127, null]) assert.equal(releaseOutcome(exit), null, `exit ${exit}`);
    assert.deepEqual([releaseOutcome(0, true), releaseOutcome(5, true), releaseOutcome(2, true)], ["dry-run", "refused", "bad-config"]);
});

test("queue_release: its words are read back by dotime-queue release as the same label, wait and dry run", async () => {
    const { releaseWords } = await import("./tools.mjs");
    const { parseReleaseArgs } = await import("../queue/release.mjs");
    const settings = { maxWaitMin: 60 };
    const words = releaseWords({ label: "shop: --dry-run", maxWait: 0, dryRun: false });
    assert.deepEqual(words, ["release", "--label=shop: --dry-run", "--max-wait=0"]);
    assert.deepEqual(parseReleaseArgs(words.slice(1), settings), { dryRun: false, cwd: null, label: "shop: --dry-run", maxWait: 0 });
    const dry = releaseWords({ label: "shop: release", dryRun: true });
    assert.deepEqual(parseReleaseArgs(dry.slice(1), settings), { dryRun: true, cwd: null, label: "shop: release", maxWait: 60 });
});

test("queue_release: bad input is refused before anything starts, and no command can be passed", async () => {
    const box = releaseSandbox();
    const server = startServer(box);
    const plain = tempDir("mcp-release-plain");
    const refusals = [
        [{}, /^invalid arguments for queue_release: cwd is required$/],
        [{ cwd: "shop" }, /^invalid arguments for queue_release: cwd must be an absolute path, got "shop"$/],
        [{ cwd: box.repo, command: ["sh", "-c", "true"] }, /^invalid arguments for queue_release: unknown argument "command"$/],
        [{ cwd: box.repo, dryRun: "yes" }, /dryRun must be a boolean/],
        [{ cwd: box.repo, maxWait: -1 }, /maxWait must be at least 0/],
        [{ cwd: box.repo, label: "no colon here" }, /label must look like "<project>: <task>"/],
        [{ cwd: plain }, /^invalid arguments for queue_release: this folder is not in a git repository/],
    ];
    for (const [args, expected] of refusals) {
        const out = await server.call("queue_release", args);
        assert.equal(out.isError, true, JSON.stringify(args));
        assert.match(out.content[0].text, expected, JSON.stringify(args));
    }
    assert.deepEqual(jobFilesOf(box), [], "nothing was started");
    await server.close();
});

// ---- queue_review ----

// The review command of the sandbox: the queue brings no reviewer. It is committed as scripts/review.cjs and reads
// what to do from a plan file outside the repository, named in FAKE_REVIEW_PLAN, so another plan never changes the
// commit or the tree. plan.write: an object merged into a pass verdict for the commit it was handed, or false for no
// verdict file at all; plan.hang: it writes its pid beside the plan and waits until it is stopped; plan.waitFor: it
// writes its pid and ends only once that file is there. Each call is logged beside the plan.
const REVIEW_COMMAND = `const fs = require("node:fs");
const planFile = process.env.FAKE_REVIEW_PLAN;
const plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
fs.appendFileSync(planFile + ".calls", JSON.stringify({ argv: process.argv.slice(2), base: process.env.DOTIME_REVIEW_BASE }) + "\\n");
const verdict = { commit: process.env.DOTIME_REVIEW_COMMIT, verdict: "pass", findings: [], ...plan.write };
if (plan.write) fs.writeFileSync(process.env.DOTIME_REVIEW_VERDICT, JSON.stringify(verdict));
if (plan.hang || plan.waitFor) fs.writeFileSync(planFile + ".pid", String(process.pid));
if (plan.hang) setInterval(() => {}, 1000);
if (plan.waitFor) { const timer = setInterval(() => { if (fs.existsSync(plan.waitFor)) clearInterval(timer); }, 20); }
`;

/** A state folder and a repository "shop" that holds the review command and, as its commit, dotime.release.json with
 *  review.command. plan: the first plan; words: more words of review.command; release: the whole committed file in
 *  place of that one, or null for none. */
function reviewSandbox({ plan = { write: {} }, config = {}, words = [], release } = {}) {
    const home = tempDir("mcp-review-home");
    writeFileSync(join(home, "config.json"), JSON.stringify({ pollMs: 60, ...config, health: WIDE_OPEN, limits: { killGraceMs: 250 } }));
    const planFile = join(tempDir("mcp-review-plan"), "plan.json");
    writeFileSync(planFile, JSON.stringify(plan));
    const committed = release === undefined ? { deploy: ["true"], review: { command: [NODE, "scripts/review.cjs", ...words] } } : release;
    const repo = makeRepo(join(tempDir("mcp-review-repo"), "shop"), {
        "notes.txt": "first\n", "scripts/review.cjs": REVIEW_COMMAND, ...(committed ? { "dotime.release.json": JSON.stringify(committed) } : {}),
    });
    return { home, repo, planFile, env: cleanEnv(home, { FAKE_REVIEW_PLAN: planFile }) };
}
const setReviewPlan = (box, plan) => writeFileSync(box.planFile, JSON.stringify(plan));
const reviewCalls = (box) => {
    try { return readFileSync(`${box.planFile}.calls`, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
};

/** A finished review job of this server whose queue process is gone: writes its files and gives the journal line of
 *  that process, for the test to write. head: the commit of the line; request: more fields of the stored request;
 *  fields: more fields of the line; exit: the exit code of the job and of the line; at: when it was made. */
function finishedReview(box, id, { head, request = {}, fields = {}, exit = 0, at = Date.now() - 60_000 }) {
    const iso = (ms) => new Date(ms).toISOString();
    const gone = Number(spawnSync(NODE, ["-e", "console.log(process.pid)"], { encoding: "utf8" }).stdout);
    const files = createJob(jobsFolder(box), id, {
        v: 1, id, label: "shop: review", command: ["dotime-queue", "review"], cwd: box.repo, queueArgs: ["review"], kind: "review", createdAt: at,
        ...request,
    });
    writeFileSync(files.pid, JSON.stringify({ runnerPid: gone, runnerStartedAt: at, queuePid: gone, startedAt: at }));
    writeFileSync(files.exit, JSON.stringify({ exit, signal: null, endedAt: at + 2000 }));
    return {
        v: 1, label: "shop: review", project: "shop", queuedAt: iso(at + 500), endedAt: iso(at + 1500), exit, head, clean: true, pid: gone,
        kind: "review", cmd: "node review-run.mjs --fail-on=high -- node scripts/review.cjs", runMin: 0, ...fields,
    };
}
/** What queue_job says, in whole, of a review job of another commit than the one queue_review was called on. */
const movedText = (from, to) => `; HEAD moved after queue_review was called: it was called on commit ${from.slice(0, 8)}, and the review job `
    + `ran on, or its review names, commit ${to.slice(0, 8)}; this is no result for commit ${from.slice(0, 8)}: call queue_review again for the `
    + "commit on HEAD now";
const writeJournal = (box, rows) => writeFileSync(join(box.home, "journal.jsonl"), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));

/** Starts queue_review, registers its runner's process group for cleanup, and gives its id. */
async function reviewJob(server, box, args, meta) {
    const started = await server.call("queue_review", { cwd: box.repo, ...args }, meta);
    assert.equal(started.isError ?? false, false, JSON.stringify(started));
    const id = started.structuredContent?.jobId ?? started.taskId;
    await trackRunner(box, id);
    return { id, started };
}
/** Starts queue_review and waits for its end: { id, done, info } with the queue_job result and its fields. */
async function reviewDone(server, box, args) {
    const { id } = await reviewJob(server, box, args);
    const done = await jobUntil(server, id);
    return { id, done, info: done.structuredContent };
}

test("queue_review: a passing review is passed, with its counts and commit, and queue_passed with match review finds it", async () => {
    const finding = { severity: "low", title: "a small thing", file: "notes.txt", line: 1 };
    const box = reviewSandbox({ plan: { write: { reviewer: "example-reviewer", findings: [finding] } } });
    const server = startServer(box);
    const head = git(box.repo, "rev-parse", "HEAD").trim();
    const before = await server.call("queue_passed", { match: "review", cwd: box.repo });
    assert.equal(before.structuredContent.stamp, false);
    const { id, started } = await reviewJob(server, box, {});
    assert.deepEqual(started.structuredContent, {
        jobId: id, state: "starting", label: "shop: review", command: ["dotime-queue", "review"], cwd: started.structuredContent.cwd,
    });
    assert.match(started.content[0].text, /^started job [0-9a-f]{24}: "shop: review", the project's own review command, on the commit of /);
    // No label given: the command makes its own default, so the words name none.
    const request = requestOf(box, id);
    assert.deepEqual([request.queueArgs, request.kind, request.label], [["review"], "review", "shop: review"]);
    const done = await jobUntil(server, id);
    const info = done.structuredContent;
    assert.deepEqual([info.exitCode, info.outcome, info.ok, info.skipped], [0, "passed", true, undefined]);
    assert.deepEqual(info.review, {
        verdict: "pass", critical: 0, high: 0, medium: 0, low: 1, commit: head, base: null, failOn: "high", reviewer: "example-reviewer",
    });
    assert.match(info.tail, /^finding: low, a small thing, notes\.txt:1$/m);
    assert.match(info.tail, /^review: pass; findings: critical 0, high 0, medium 0, low 1; fail-on high; commit [0-9a-f]{8}; base none; /m);
    assert.match(done.content[0].text, /, exit 0, outcome passed; review: verdict pass, critical 0, high 0, medium 0, low 1, fail-on high, /);
    assert.match(done.content[0].text, /, fail-on high, commit [0-9a-f]{8}, base none, reviewer example-reviewer\n/);
    const passed = await server.call("queue_passed", { match: "review", cwd: box.repo });
    assert.equal(passed.structuredContent.stamp, true, passed.content[0].text);
    assert.deepEqual([passed.structuredContent.head, passed.structuredContent.label, passed.structuredContent.kind], [head, "shop: review", "review"]);
    // What was reviewed comes with the stamp: the settings of that review and its counts.
    assert.deepEqual(passed.structuredContent.review, { failOn: "high", base: null, commit: head, critical: 0, high: 0, medium: 0, low: 1 });
    assert.match(passed.content[0].text, /; review: fail-on high, base none, critical 0, high 0, medium 0, low 1$/);
    assert.deepEqual(reviewCalls(box), [{ argv: [], base: "" }]);
    await server.close();
});

test("queue_review: a failing review is findings, exit 1, an error for a task, and queue_passed does not find it", async () => {
    const box = reviewSandbox({ plan: { write: { verdict: "fail", findings: [{ severity: "high", title: "an open door" }] } } });
    const server = startServer(box);
    const head = git(box.repo, "rev-parse", "HEAD").trim();
    const { id, started } = await reviewJob(server, box, {}, TASKS_META);
    assert.equal(started.resultType, "task", JSON.stringify(started));
    const done = await taskUntil(server, id);
    assert.deepEqual([done.status, done.result.isError, done.statusMessage], ["completed", true, "finished, exit 1, outcome findings"]);
    const info = done.result.structuredContent;
    assert.deepEqual([info.exitCode, info.outcome, info.ok, info.reason], [1, "findings", false, { class: "review" }]);
    assert.deepEqual(info.review, { verdict: "fail", critical: 0, high: 1, medium: 0, low: 0, commit: head, base: null, failOn: "high" });
    assert.match(info.tail, /^finding: high, an open door$/m);
    const stamp = await server.call("queue_passed", { match: "review", cwd: box.repo });
    assert.equal(stamp.structuredContent.stamp, false);
    assert.match(stamp.content[0].text, /^no stamp: newest clean run failed, "shop: review", exit 1/);
    // A pass verdict with a finding at failOn is findings, exit 1: the verdict says fail, and the command's pass is
    // commandVerdict, so a review never says pass on a job that did not pass.
    setReviewPlan(box, { write: { findings: [{ severity: "medium", title: "a loose end" }] } });
    const strict = await reviewDone(server, box, { failOn: "medium", label: "shop: strict review", maxWait: 5 });
    assert.deepEqual(requestOf(box, strict.id).queueArgs, ["review", "--label=shop: strict review", "--fail-on=medium", "--max-wait=5"]);
    assert.deepEqual([strict.info.exitCode, strict.info.outcome, strict.info.ok, strict.info.label], [1, "findings", false, "shop: strict review"]);
    assert.deepEqual([strict.info.review.verdict, strict.info.review.commandVerdict, strict.info.review.medium, strict.info.review.failOn],
        ["fail", "pass", 1, "medium"]);
    assert.match(strict.done.content[0].text, /, outcome findings; review: verdict fail \(the command said pass\), critical 0, high 0, medium 1, /);
    assert.equal(info.review.commandVerdict, undefined, "a verdict fail needs no other word");
    await server.close();
});

test("queue_job: a review that a signal ended has the journal's word for it as its outcome, never ok", async () => {
    const box = reviewSandbox({ plan: { write: false, hang: true } });
    const server = startServer(box);
    const { id } = await reviewJob(server, box, {}, TASKS_META);
    await until(() => existsSync(`${box.planFile}.pid`), 10_000);
    const cancel = await server.request("tasks/cancel", { taskId: id, _meta: MODERN_META });
    assert.equal(cancel.error, undefined, JSON.stringify(cancel));
    const done = await taskUntil(server, id);
    const info = done.result.structuredContent;
    // The journal says stopped; the exit 4 of the command, not checked, is no word for how it ended.
    assert.deepEqual([info.exitCode, info.outcome, info.ok, info.reason?.class], [4, "stopped", false, "signal"]);
    assert.deepEqual([done.status, done.result.isError], ["completed", true]);
    assert.match(done.result.content[0].text, /, exit 4, outcome stopped\n/);
    await server.close();
});

test("queue_job: a review whose own queue process was killed has the journal's lost as its outcome, never ok", async () => {
    const box = reviewSandbox({ plan: { write: false, hang: true } });
    const server = startServer(box);
    const { id } = await reviewJob(server, box, {});
    await until(() => existsSync(`${box.planFile}.pid`), 10_000);
    process.kill(JSON.parse(readFileSync(jobFiles(jobsFolder(box), id).pid, "utf8")).queuePid, "SIGKILL");
    process.kill(Number(readFileSync(`${box.planFile}.pid`, "utf8")), "SIGKILL");
    // queue_status finds the slot whose holder is gone and writes the lost line.
    const done = await jobUntil(server, id, async (info) => {
        if (info.state === "finished" && info.outcome === null) await server.call("queue_status", {});
        return info.state === "finished" && info.outcome !== null;
    });
    const info = done.structuredContent;
    assert.deepEqual([info.exitCode, info.signal, info.outcome, info.ok, info.reason?.class], [null, "SIGKILL", "lost", false, "lost"]);
    assert.match(done.content[0].text, /, exit none \(signal SIGKILL\), outcome lost/);
    await server.close();
});

test("queue_review: HEAD that moved while the review waited in line is not checked, exit 4, and queue_job says HEAD moved", async () => {
    const box = reviewSandbox({ config: { slots: 1 } });
    const server = startServer(box);
    const first = git(box.repo, "rev-parse", "HEAD").trim();
    const open = join(tempDir("mcp-review-open"), "open");
    const holder = await runJob(server, box, { label: "shop: build site", command: nodeCommand(untilFile(open)) });
    await jobUntil(server, holder, (info) => info.state === "running");
    const { id } = await reviewJob(server, box, {});
    assert.equal(requestOf(box, id).commit, first, "the request keeps the commit the tool read");
    await jobUntil(server, id, (info) => info.state === "waiting");
    writeFileSync(join(box.repo, "notes.txt"), "second\n");
    git(box.repo, "commit", "-q", "-am", "second");
    const second = git(box.repo, "rev-parse", "HEAD").trim();
    writeFileSync(open, "");
    const done = await jobUntil(server, id);
    const info = done.structuredContent;
    assert.deepEqual([info.exitCode, info.outcome, info.ok], [4, "not-checked", false]);
    assert.deepEqual(info.headMoved, { from: first, to: second });
    // The line of this job is on the second commit: the text is true of it, and of a job only whose review names another.
    assert.equal(done.content[0].text.split("\n")[0].endsWith(movedText(first, second)), true, done.content[0].text);
    assert.match(info.review.reason, new RegExp(`^HEAD is at ${second.slice(0, 8)}, not at ${first.slice(0, 8)}`));
    assert.deepEqual(reviewCalls(box), [], "the review command never started");
    await server.close();
});

test("queue_job: a review of another commit than the one queue_review read is never ok, even when it passed", async () => {
    const box = reviewSandbox();
    const server = startServer(box);
    const head = git(box.repo, "rev-parse", "HEAD").trim(), asked = "c".repeat(40);
    const at = Date.now() - 60_000, iso = (ms) => new Date(ms).toISOString();
    const finished = (id, request, fields) => finishedReview(box, id, { head, at, request, fields: { outcome: "ran", ...fields } });
    const review = { verdict: "pass", critical: 0, high: 0, medium: 0, low: 0, commit: head, base: null, failOn: "high" };
    const moved = "1a".repeat(12), same = "2b".repeat(12), older = "3c".repeat(12), skipped = "4d".repeat(12);
    const rows = [
        finished(moved, { commit: asked }, { review }), finished(same, { commit: head }, { review }), finished(older, {}, { review }),
        finished(skipped, { commit: asked }, { outcome: "skipped", stamp: { head, endedAt: iso(at), runMin: 0 } }),
    ];
    writeFileSync(join(box.home, "journal.jsonl"), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
    const job = await server.call("queue_job", { jobId: moved });
    assert.deepEqual([job.structuredContent.outcome, job.structuredContent.ok, job.structuredContent.headMoved], ["passed", false, { from: asked, to: head }]);
    assert.equal(job.content[0].text.split("\n")[0].endsWith(movedText(asked, head)), true, job.content[0].text);
    const kept = (await server.call("queue_job", { jobId: same })).structuredContent;
    assert.deepEqual([kept.outcome, kept.ok, kept.headMoved], ["passed", true, undefined]);
    const stored = (await server.call("queue_job", { jobId: older })).structuredContent;
    assert.deepEqual([stored.ok, stored.headMoved], [true, undefined], "a request stored before it kept a commit is judged as before");
    const skip = (await server.call("queue_job", { jobId: skipped })).structuredContent;
    assert.deepEqual([skip.outcome, skip.skipped, skip.ok, skip.headMoved], ["passed", true, false, { from: asked, to: head }]);
    await server.close();
});

test("queue_job: a review whose journal line is on the commit asked for but whose review names another is never ok and says HEAD moved", async () => {
    const box = reviewSandbox();
    const server = startServer(box);
    const head = git(box.repo, "rev-parse", "HEAD").trim(), other = "d".repeat(40);
    const review = { verdict: "pass", critical: 0, high: 0, medium: 0, low: 0, commit: other, base: null, failOn: "high" };
    // What a review leaves that read HEAD at another commit and found it back when its job started: not checked.
    const reason = `HEAD is at ${head.slice(0, 8)}, not at ${other.slice(0, 8)}, the commit the review was started for`;
    const back = "5e".repeat(12), passed = "6f".repeat(12), headless = "7a".repeat(12), same = "8b".repeat(12);
    writeJournal(box, [
        finishedReview(box, back, {
            head, exit: 4, request: { commit: head },
            fields: { outcome: "ran", review: { ...review, verdict: "not-checked", reason }, reason: { class: "not-checked" } },
        }),
        finishedReview(box, passed, { head, request: { commit: head }, fields: { outcome: "ran", review } }),
        finishedReview(box, headless, { head: null, request: { commit: head }, fields: { outcome: "ran", review } }),
        finishedReview(box, same, { head, request: { commit: head }, fields: { outcome: "ran", review: { ...review, commit: head } } }),
    ]);
    const job = await server.call("queue_job", { jobId: back });
    const info = job.structuredContent;
    assert.deepEqual([info.exitCode, info.outcome, info.ok, info.headMoved], [4, "not-checked", false, { from: head, to: other }]);
    // HEAD was at the commit asked for when this job ran, so the text may not say it was at the other one then.
    assert.equal(job.content[0].text.split("\n")[0].endsWith(movedText(head, other)), true, job.content[0].text);
    assert.doesNotMatch(job.content[0].text, /HEAD was at/);
    // A line that says passed is no pass of the commit asked for when its review names another commit.
    for (const id of [passed, headless]) {
        const forged = (await server.call("queue_job", { jobId: id })).structuredContent;
        assert.deepEqual([forged.exitCode, forged.ok, forged.headMoved], [0, false, { from: head, to: other }], id);
    }
    const kept = (await server.call("queue_job", { jobId: same })).structuredContent;
    assert.deepEqual([kept.outcome, kept.ok, kept.headMoved], ["passed", true, undefined]);
    await server.close();
});

test("queue_review: HEAD that moved while the review command ran is not checked, exit 4, with no headMoved and no stamp", async () => {
    const go = join(tempDir("mcp-review-go"), "go");
    const box = reviewSandbox({ plan: { write: {}, waitFor: go } });
    const server = startServer(box);
    const first = git(box.repo, "rev-parse", "HEAD").trim();
    const { id } = await reviewJob(server, box, {});
    await until(() => existsSync(`${box.planFile}.pid`), 10_000);
    // The command has started and written a pass verdict for the first commit; HEAD moves before it ends.
    writeFileSync(join(box.repo, "notes.txt"), "second\n");
    git(box.repo, "commit", "-q", "-am", "second");
    const second = git(box.repo, "rev-parse", "HEAD").trim();
    writeFileSync(go, "");
    const done = await jobUntil(server, id);
    const info = done.structuredContent;
    assert.deepEqual([info.exitCode, info.outcome, info.ok], [4, "not-checked", false]);
    // The job started on the commit the tool was called on, and its review names that commit: nothing says headMoved.
    assert.equal(Object.hasOwn(info, "headMoved"), false, JSON.stringify(info.headMoved));
    assert.doesNotMatch(done.content[0].text, /HEAD moved after queue_review was called/);
    assert.deepEqual([info.review.verdict, info.review.commit, info.reason], ["not-checked", first, { class: "not-checked" }]);
    assert.match(info.review.reason, new RegExp(`^HEAD moved from ${first.slice(0, 8)} to ${second.slice(0, 8)} while the review ran$`));
    assert.match(done.content[0].text, new RegExp(`, exit 4, outcome not-checked; review: verdict not-checked, .*, not checked: HEAD moved from `
        + `${first.slice(0, 8)} to ${second.slice(0, 8)} while the review ran`));
    assert.equal(reviewCalls(box).length, 1, "the review command ran once");
    const stamp = await server.call("queue_passed", { match: "review", kind: "review", cwd: box.repo });
    assert.equal(stamp.structuredContent.stamp, false, stamp.content[0].text);
    await server.close();
});

test("queue_review: the MCP page, the manual and the changelog say what a move of HEAD does at each moment, as the tests show it", () => {
    const read = (name) => readFileSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), "utf8").replace(/\s+/g, " ");
    const docs = {
        "docs/mcp.md": [
            "if HEAD moves before the review job starts, so that the job runs on, or its review names, another commit, `queue_job` gives `headMoved`",
            "If HEAD is on another commit when the review command ends, the review is not checked (4), never a pass, with the reason in `review` and "
                + "no `headMoved`.",
            "If HEAD moves after the job has ended, the result of `queue_job` stays that of the commit in `review`.",
            "the `verdict` in `review` is `pass` only for exit 0 of a job that ran",
        ],
        "queue/README.md": [
            "another commit, because HEAD moved before the review job started, gets `headMoved` (`from`, `to`), a text that says HEAD moved, and `ok` false.",
            "If HEAD is on another commit when the review command ends, the review is not checked (exit 4), never a pass, with the reason in `review`, "
                + "and there is no `headMoved`",
            "When HEAD moves after the job has ended, the result of `queue_job` stays that of the commit in `review`",
            "Its `verdict` is `pass` only on exit 0 of a job that ran: on any other line a `pass` is written as `fail` when the job ran and ended with "
                + "exit 1, and as `not-checked` for any other end",
            "This rule turns only a `pass`: it leaves a `fail` or `not-checked` as it finds it",
        ],
        "CHANGELOG.md": [
            "A review whose command ends with HEAD on another commit is not checked (exit 4), as before, and has no `headMoved`",
            "HEAD that moves after the job has ended changes nothing in `queue_job`.",
            "such a `pass` is written as `fail` when the job ran and ended with exit 1, and as `not-checked` for any other end",
            "This rule turns only a `pass`: it leaves a verdict `fail` or `not-checked` as it finds it.",
        ],
    };
    for (const [name, parts] of Object.entries(docs)) {
        const text = read(name);
        for (const part of parts) assert.equal(text.includes(part), true, `${name}: ${part}`);
        // No move of HEAD is told by headMoved up to the end of the job, and no verdict but pass follows the exit code.
        assert.doesNotMatch(text, /before the job has ended|follows (the|its) exit code|HEAD moves while the review command runs/, name);
    }
    assert.equal(read("README.md").includes("(docs/mcp.md)"), true, "README.md links to the MCP page");
});

test("queue_job: HEAD that moves after a review job has ended changes nothing in its result, which stays that of the commit in review", async () => {
    const box = reviewSandbox();
    const server = startServer(box);
    const first = git(box.repo, "rev-parse", "HEAD").trim();
    const { id, info } = await reviewDone(server, box, {});
    assert.deepEqual([info.exitCode, info.outcome, info.ok, info.headMoved, info.review.commit], [0, "passed", true, undefined, first]);
    writeFileSync(join(box.repo, "notes.txt"), "second\n");
    git(box.repo, "commit", "-q", "-am", "second");
    const later = (await server.call("queue_job", { jobId: id })).structuredContent;
    assert.deepEqual([later.exitCode, later.outcome, later.ok, later.headMoved, later.review.commit], [0, "passed", true, undefined, first]);
    // Whether the commit on HEAD now is reviewed is the question of queue_passed, and it is not.
    const stamp = await server.call("queue_passed", { match: "review", kind: "review", cwd: box.repo });
    assert.equal(stamp.structuredContent.stamp, false, stamp.content[0].text);
    await server.close();
});

test("queue_job: a journal line that is not exit 0 of a job that ran never shows verdict pass, also one written before the rule", async () => {
    const box = reviewSandbox();
    const server = startServer(box);
    const head = git(box.repo, "rev-parse", "HEAD").trim();
    const review = { verdict: "pass", critical: 0, high: 1, medium: 0, low: 0, commit: head, base: null, failOn: "high" };
    const ids = ["1a", "2b", "3c", "4d", "5e", "6f"].map((pair) => pair.repeat(12));
    const [failed, unchecked, stopped, passed, said, stoppedFail] = ids;
    const planted = (id, exit, outcome, more = {}) => finishedReview(box, id, { head, exit, fields: { outcome, review: { ...review, ...more } } });
    writeJournal(box, [
        planted(failed, 1, "ran"), planted(unchecked, 4, "ran"), planted(stopped, 0, "stopped"), planted(passed, 0, "ran", { high: 0 }),
        planted(said, 1, "ran", { verdict: "fail", commandVerdict: "pass" }), planted(stoppedFail, 143, "stopped", { verdict: "fail" }),
    ]);
    const read = async (id) => {
        const job = await server.call("queue_job", { jobId: id });
        const { outcome, ok, review: r } = job.structuredContent;
        return { fields: [outcome, ok, r.verdict, r.commandVerdict], text: job.content[0].text };
    };
    const old = await read(failed);
    assert.deepEqual(old.fields, ["findings", false, "fail", "pass"]);
    assert.match(old.text, /, exit 1, outcome findings; review: verdict fail \(the command said pass\), critical 0, high 1, /);
    assert.deepEqual((await read(unchecked)).fields, ["not-checked", false, "not-checked", "pass"]);
    assert.deepEqual((await read(stopped)).fields, ["stopped", false, "not-checked", "pass"]);
    assert.deepEqual((await read(passed)).fields, ["passed", true, "pass", undefined], "a pass that ran with exit 0 stays");
    assert.deepEqual((await read(said)).fields, ["findings", false, "fail", "pass"], "a line that already follows the rule is read as it is");
    assert.deepEqual((await read(stoppedFail)).fields, ["stopped", false, "fail", undefined], "only a pass is turned");
    await server.close();
});

test("queue_review: a review that left no verdict is not-checked, exit 4, never a pass, and queue_passed does not find it", async () => {
    const box = reviewSandbox({ plan: { write: false } });
    const server = startServer(box);
    const head = git(box.repo, "rev-parse", "HEAD").trim();
    const { done, info } = await reviewDone(server, box, {});
    assert.deepEqual([info.exitCode, info.outcome, info.ok, info.reason], [4, "not-checked", false, { class: "not-checked" }]);
    assert.deepEqual(info.review, {
        verdict: "not-checked", critical: 0, high: 0, medium: 0, low: 0, commit: head, base: null, failOn: "high", reason: "no verdict file was written",
    });
    assert.match(info.tail, /^review: not checked: no verdict file was written; fail-on high; commit [0-9a-f]{8}; base none$/m);
    assert.match(done.content[0].text, /, exit 4, outcome not-checked; review: verdict not-checked, .*, not checked: no verdict file was written\n/);
    const stamp = await server.call("queue_passed", { match: "review", cwd: box.repo });
    assert.equal(stamp.structuredContent.stamp, false);
    assert.match(stamp.content[0].text, /^no stamp: newest clean run failed, "shop: review", exit 4/);
    await server.close();
});

test("queue_review: the same review on the same commit is skipped on its stamp; noSkip and another base run it", async () => {
    const box = reviewSandbox();
    const first = git(box.repo, "rev-parse", "HEAD").trim();
    writeFileSync(join(box.repo, "notes.txt"), "second\n");
    git(box.repo, "commit", "-q", "-am", "second");
    const head = git(box.repo, "rev-parse", "HEAD").trim();
    const server = startServer(box);
    assert.deepEqual([(await reviewDone(server, box, {})).info.outcome, reviewCalls(box).length], ["passed", 1]);
    const again = await reviewDone(server, box, {});
    assert.deepEqual([again.info.exitCode, again.info.outcome, again.info.ok, again.info.skipped], [0, "passed", true, true]);
    assert.deepEqual([again.info.stamp.head, again.info.review], [head, undefined]);
    assert.match(again.done.content[0].text, /, exit 0, outcome passed; skipped: the same review already passed on commit [0-9a-f]{8}\n/);
    assert.match(again.info.tail, /^dotime-queue: skipped: "shop: review" already passed on commit [0-9a-f]{8}/);
    assert.equal(reviewCalls(box).length, 1, "the skipped review ran nothing");
    const forced = await reviewDone(server, box, { noSkip: true });
    assert.deepEqual(requestOf(box, forced.id).queueArgs, ["review", "--no-skip"]);
    assert.deepEqual([forced.info.outcome, forced.info.skipped, forced.info.review.commit], ["passed", undefined, head]);
    assert.equal(reviewCalls(box).length, 2, "noSkip runs it");
    // The base is a ref as given; the command and the result get the full commit it names.
    const based = await reviewDone(server, box, { base: "HEAD~1" });
    assert.deepEqual(requestOf(box, based.id).queueArgs, ["review", "--base=HEAD~1"]);
    assert.deepEqual([based.info.outcome, based.info.skipped, based.info.review.base], ["passed", undefined, first]);
    assert.deepEqual(reviewCalls(box).at(-1), { argv: [], base: first });
    await server.close();
});

test("queue_review: with no review.command in the committed dotime.release.json it ends exit 2, bad-input", async () => {
    const box = reviewSandbox({ release: { deploy: ["true"] } });
    // Only the commit counts: a review.command in the working copy is not read.
    const working = { deploy: ["true"], review: { command: [NODE, "scripts/review.cjs"] } };
    writeFileSync(join(box.repo, "dotime.release.json"), JSON.stringify(working));
    const server = startServer(box);
    const { done, info } = await reviewDone(server, box, {});
    assert.deepEqual([info.exitCode, info.outcome, info.ok, info.review], [2, "bad-input", false, undefined]);
    assert.match(info.tail, /^dotime-queue: review: no review command: give one after --, or set review\.command in dotime\.release\.json and commit it$/m);
    assert.match(done.content[0].text, /, exit 2, outcome bad-input\n/);
    assert.deepEqual(reviewCalls(box), []);
    await server.close();
});

test("queue_review: bad input is refused before anything starts, and no command can be passed", async () => {
    const box = reviewSandbox();
    const server = startServer(box);
    const plain = tempDir("mcp-review-plain");
    const refusals = [
        [{}, /^invalid arguments for queue_review: cwd is required$/],
        [{ cwd: "shop" }, /^invalid arguments for queue_review: cwd must be an absolute path, got "shop"$/],
        [{ cwd: box.repo, command: [NODE, "scripts/review.cjs"] }, /^invalid arguments for queue_review: unknown argument "command"$/],
        [{ cwd: box.repo, verdict: "pass" }, /^invalid arguments for queue_review: unknown argument "verdict"$/],
        [{ cwd: box.repo, base: "--output=planted" }, /^invalid arguments for queue_review: base "--output=planted" names no commit in this repository$/],
        [{ cwd: box.repo, base: "-n" }, /base "-n" names no commit in this repository$/],
        [{ cwd: box.repo, base: "no-such-branch" }, /base "no-such-branch" names no commit in this repository$/],
        [{ cwd: box.repo, base: "" }, /base must not be empty/],
        [{ cwd: box.repo, failOn: "moderate" }, /failOn must be one of low, medium, high, critical/],
        [{ cwd: box.repo, label: "no colon here" }, /label must look like "<project>: <task>"/],
        [{ cwd: box.repo, label: "shop: review\nmore" }, /control characters/],
        [{ cwd: box.repo, maxWait: -1 }, /maxWait must be at least 0/],
        [{ cwd: box.repo, maxWait: 10081 }, /maxWait must be at most 10080/],
        [{ cwd: box.repo, noSkip: "yes" }, /noSkip must be a boolean/],
        [{ cwd: box.repo, afterFix: "" }, /afterFix must not be empty/],
        [{ cwd: box.repo, afterFix: "fixed\nit" }, /afterFix must be one line/],
        [{ cwd: plain }, /^invalid arguments for queue_review: this folder is not in a git repository/],
    ];
    for (const [args, expected] of refusals) {
        const out = await server.call("queue_review", args, TASKS_META);
        assert.equal(out.isError, true, JSON.stringify(args));
        assert.match(out.content[0].text, expected, JSON.stringify(args));
    }
    assert.deepEqual(jobFilesOf(box), [], "nothing was started");
    assert.deepEqual(reviewCalls(box), []);
    await server.close();
});

test("queue_review: a repository with no commit on HEAD is refused before anything starts", async () => {
    const box = reviewSandbox();
    const server = startServer(box);
    const empty = join(tempDir("mcp-review-empty"), "shop");
    mkdirSync(empty);
    git(empty, "init", "-q");
    const out = await server.call("queue_review", { cwd: empty }, TASKS_META);
    assert.equal(out.isError, true, JSON.stringify(out));
    assert.equal(out.content[0].text, "invalid arguments for queue_review: there is no commit on HEAD to review; commit first");
    assert.equal(out.structuredContent?.jobId, undefined);
    assert.equal(out.taskId, undefined);
    assert.deepEqual(jobFilesOf(box), [], "nothing was started");
    assert.equal(existsSync(join(box.home, "journal.jsonl")), false, "no journal line");
    assert.deepEqual((await server.call("queue_status", {})).structuredContent.line, []);
    assert.deepEqual(reviewCalls(box), []);
    await server.close();
    // The refusal of a git that does not answer comes first.
    const slow = startServer(box, { nodeArgs: SLOW_GIT });
    const late = await slow.call("queue_review", { cwd: empty }, TASKS_META);
    assert.equal(late.isError, true, JSON.stringify(late));
    assert.equal(late.content[0].text,
        "invalid arguments for queue_review: git did not answer within 10 s; run it again when the computer is less busy");
    await slow.close();
    assert.deepEqual(jobFilesOf(box), [], "nothing was started");
});

test("queue_review: a waiting review leaves the line by its job id, ends cancelled, and its command never starts", async () => {
    const box = reviewSandbox({ config: { slots: 1 } });
    const server = startServer(box);
    const holder = await runJob(server, box, { label: "shop: build site", command: nodeCommand(FOREVER) });
    await jobUntil(server, holder, (info) => info.state === "running");
    const { id } = await reviewJob(server, box, {});
    await jobUntil(server, id, (info) => info.state === "waiting");
    const left = await server.call("queue_cancel", { jobId: id });
    assert.equal(left.isError, false, left.content[0].text);
    assert.deepEqual([left.structuredContent.cancelled, left.structuredContent.jobId, left.structuredContent.was], [true, id, "waiting in line"]);
    const info = (await jobUntil(server, id)).structuredContent;
    assert.deepEqual([info.exitCode, info.outcome, info.ok, info.review], [8, "cancelled", false, undefined]);
    assert.deepEqual(reviewCalls(box), []);
    // Nothing is stranded: the line is empty, no cancel request is left, and the review's private folders are gone.
    assert.deepEqual((await server.call("queue_status", {})).structuredContent.line, []);
    assert.deepEqual(cancelFiles(box), []);
    assert.deepEqual(readdirSync(join(box.home, "review")), []);
    await server.call("queue_cancel", { jobId: holder });
    await jobUntil(server, holder);
    await server.close();
});

test("queue_review: a review that failed twice on unchanged code is refused, and the text names afterFix, which runs it", async () => {
    const box = reviewSandbox({ plan: { write: { verdict: "fail" } } });
    const server = startServer(box);
    for (let i = 0; i < 2; i++) assert.equal((await reviewDone(server, box, {})).info.outcome, "findings");
    const third = await reviewDone(server, box, {});
    assert.deepEqual([third.info.exitCode, third.info.outcome, third.info.ok, third.info.review], [3, "refused", false, undefined]);
    assert.match(third.done.content[0].text, /, exit 3, outcome refused; the review failed twice on unchanged code: change the code, or call /);
    assert.match(third.done.content[0].text, /or call queue_review again with afterFix, a note on what was fixed\n/);
    assert.equal(reviewCalls(box).length, 2, "the refused review ran nothing");
    const noted = await reviewDone(server, box, { afterFix: "  the reviewer was updated " });
    assert.deepEqual(requestOf(box, noted.id).queueArgs, ["review", "--after-fix=the reviewer was updated"]);
    assert.deepEqual([noted.info.exitCode, noted.info.outcome], [1, "findings"]);
    assert.equal(reviewCalls(box).length, 3, "afterFix ran the review");
    assert.equal(journalOf(box).at(-1).afterFix, "the reviewer was updated");
    await server.close();
});

test("queue_review: a review whose committed command has a hidden value passes, is never skipped, and is no stamp for queue_passed", async () => {
    const hidden = ["--token", ["made", "up", "value"].join("-")];
    const box = reviewSandbox({ words: hidden });
    const server = startServer(box);
    for (const run of [1, 2]) {
        const { info } = await reviewDone(server, box, {});
        assert.deepEqual([info.exitCode, info.outcome, info.ok, info.skipped], [0, "passed", true, undefined], `run ${run}`);
        assert.equal(reviewCalls(box).length, run, "never skipped");
    }
    assert.deepEqual(reviewCalls(box).at(-1).argv, hidden, "the command gets the value itself");
    const stamp = await server.call("queue_passed", { match: "review", cwd: box.repo });
    assert.equal(stamp.structuredContent.stamp, false, stamp.content[0].text);
    // The value is in the commit, where the project put it, and nowhere in the state folder.
    for (const name of readdirSync(box.home, { recursive: true })) {
        const file = join(box.home, name);
        if (statSync(file).isFile()) assert.equal(readFileSync(file, "utf8").includes(hidden[1]), false, name);
    }
    await server.close();
});

test("queue_passed: a plain run whose label says review is a stamp of its own kind, and no stamp at all with kind review", async () => {
    const box = sandbox();
    const server = startServer(box);
    const id = await runJob(server, box, { label: "shop: review notes", command: nodeCommand("") });
    await jobUntil(server, id);
    const stamp = await server.call("queue_passed", { match: "review", cwd: box.repo });
    assert.deepEqual([stamp.structuredContent.stamp, stamp.structuredContent.label, stamp.structuredContent.kind], [true, "shop: review notes", "other"]);
    assert.equal(stamp.structuredContent.review, undefined);
    // With no review on record, asking for kind review finds nothing: the plain run cannot count as one.
    const asked = await server.call("queue_passed", { match: "review", kind: "review", cwd: box.repo });
    assert.equal(asked.structuredContent.stamp, false);
    assert.equal(asked.content[0].text, 'no stamp: no finished run on record, project shop, filter "review" (only runs of kind review were looked at)');
    assert.equal((await server.call("queue_passed", { match: "review", kind: "other", cwd: box.repo })).structuredContent.stamp, true);
    const refused = await server.call("queue_run", { label: "shop: review", command: nodeCommand(""), cwd: box.repo, kind: "review" });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /kind must be one of test, lint, build, deploy, security, debug, other/);
    await server.close();
});

test("queue_passed: kind review finds the review behind a later plain run labelled review, with the base and failOn it had", async () => {
    const box = reviewSandbox();
    const first = git(box.repo, "rev-parse", "HEAD").trim();
    writeFileSync(join(box.repo, "notes.txt"), "second\n");
    git(box.repo, "commit", "-q", "-am", "second");
    const head = git(box.repo, "rev-parse", "HEAD").trim();
    const server = startServer(box);
    // A review of a narrow change only: its stamp says so, for the client to compare with what it needs reviewed.
    assert.equal((await reviewDone(server, box, { base: "HEAD~1", failOn: "medium" })).info.outcome, "passed");
    const plain = await runJob(server, box, { label: "shop: review notes", command: nodeCommand("") });
    await jobUntil(server, plain);
    const newest = await server.call("queue_passed", { match: "review", cwd: box.repo });
    const { label, kind, review } = newest.structuredContent;
    assert.deepEqual([label, kind, review], ["shop: review notes", "other", undefined]);
    const asked = await server.call("queue_passed", { match: "review", kind: "review", cwd: box.repo });
    assert.deepEqual([asked.structuredContent.stamp, asked.structuredContent.label, asked.structuredContent.kind], [true, "shop: review", "review"]);
    assert.deepEqual(asked.structuredContent.review, { failOn: "medium", base: first, commit: head, critical: 0, high: 0, medium: 0, low: 0 });
    assert.match(asked.content[0].text, /^stamp: commit [0-9a-f]{8}, passed \d+ min ago by "shop: review", /);
    assert.match(asked.content[0].text, /; review: fail-on medium, base [0-9a-f]{8}, critical 0, high 0, medium 0, low 0$/);
    await server.close();
});

test("queue_review: a failOn weaker than the committed review.failOn is refused before anything starts; the same or a stricter one runs", async () => {
    const committed = (failOn) => ({ deploy: ["true"], review: { command: [NODE, "scripts/review.cjs"], failOn } });
    const jobsOf = (box) => jobFilesOf(box).filter((name) => name.endsWith(".json")).length;
    // The committed level is low and the review command reports one high finding: the review of this commit fails.
    const box = reviewSandbox({ release: committed("low"), plan: { write: { findings: [{ severity: "high", title: "an open door" }] } } });
    const server = startServer(box);
    assert.deepEqual([(await reviewDone(server, box, {})).info.outcome, jobsOf(box)], ["findings", 1]);
    for (const failOn of ["medium", "high", "critical"]) {
        const out = await server.call("queue_review", { cwd: box.repo, failOn }, TASKS_META);
        assert.equal(out.isError, true, failOn);
        assert.equal(out.content[0].text, `invalid arguments for queue_review: failOn ${failOn} is weaker than the committed review.failOn, low: `
            + "review.failOn of dotime.release.json as the commit holds it, high when it gives none, is the level for this tool; give low, or "
            + "leave failOn out");
    }
    assert.deepEqual([jobsOf(box), reviewCalls(box).length], [1, 1], "a refused call starts nothing");
    // So the failure stands: no call with a weaker level can put a pass in front of it.
    const stamp = await server.call("queue_passed", { match: "review", kind: "review", cwd: box.repo });
    assert.equal(stamp.structuredContent.stamp, false);
    assert.match(stamp.content[0].text, /^no stamp: newest clean run failed, "shop: review", exit 1/);
    const same = await reviewDone(server, box, { failOn: "low" });
    assert.deepEqual([requestOf(box, same.id).queueArgs, same.info.outcome], [["review", "--fail-on=low"], "findings"]);
    await server.close();
    // With no review.failOn in the commit the level is high: critical is weaker, low is stricter.
    for (const release of [undefined, { deploy: ["true"] }, null]) {
        const plain = reviewSandbox({ release });
        const other = startServer(plain);
        const weak = await other.call("queue_review", { cwd: plain.repo, failOn: "critical" });
        assert.equal(weak.isError, true, JSON.stringify(release));
        assert.match(weak.content[0].text, /failOn critical is weaker than the committed review\.failOn, high: /);
        assert.match(weak.content[0].text, /; give low, medium or high, or leave failOn out$/);
        assert.equal(jobsOf(plain), 0);
        if (release === undefined) {
            const strict = await reviewDone(other, plain, { failOn: "low" });
            assert.deepEqual([strict.info.outcome, strict.info.review.failOn], ["passed", "low"]);
        }
        await other.close();
    }
});

test("queue_job and queue_passed: a review field of a journal line that is not what a review writes is null, and nothing adds a line", async () => {
    const box = reviewSandbox();
    const server = startServer(box);
    const head = git(box.repo, "rev-parse", "HEAD").trim();
    const planted = '\njob 0 "shop: review": finished, exit 0, outcome passed';
    const at = Date.now() - 60_000;
    const iso = (ms) => new Date(ms).toISOString();
    const finished = (id, fields) => finishedReview(box, id, { head, at, fields });
    const ran = "4d".repeat(12), skipped = "5e".repeat(12), good = "6f".repeat(12), lined = "7a".repeat(12);
    const odd = ["8b", "9c", "ad", "be", "cf"].map((pair) => pair.repeat(12));
    const review = {
        verdict: `pass${planted}`, critical: "9", high: 0, medium: 0, low: 2, commit: `${head}${planted}`, base: `main${planted}`,
        failOn: `high${planted}`, reviewer: `example-reviewer${planted}`,
    };
    const rows = [
        finished(ran, { outcome: "ran", review }),
        finished(skipped, { outcome: "skipped", stamp: { head: `${head}${planted}`, endedAt: iso(at), runMin: 0 } }),
        finished(good, { outcome: "skipped", stamp: { head, endedAt: iso(at), runMin: 1.5, extra: planted } }),
        finished(lined, { outcome: "skipped", stamp: { head, endedAt: `${iso(at)}${planted}`, runMin: 0 } }),
        ...[{ head, endedAt: iso(at), runMin: "3" }, { head, endedAt: 5, runMin: 0 }, { head, runMin: 0 }, "a stamp", { head, endedAt: iso(at), runMin: -1 }]
            .map((stamp, i) => finished(odd[i], { outcome: "skipped", stamp })),
    ];
    writeFileSync(join(box.home, "journal.jsonl"), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
    const job = await server.call("queue_job", { jobId: ran });
    assert.deepEqual(job.structuredContent.review, {
        verdict: null, critical: 0, high: 0, medium: 0, low: 2, commit: null, base: null, failOn: null,
        reviewer: 'example-reviewer job 0 "shop: review": finished, exit 0, outcome passed',
    });
    assert.deepEqual(job.content[0].text.split("\n").slice(1), ["no output"], job.content[0].text);
    assert.match(job.content[0].text, /; review: verdict unknown, critical 0, high 0, medium 0, low 2, fail-on unknown, commit none, base none, /);
    const again = await server.call("queue_job", { jobId: skipped });
    assert.equal(again.structuredContent.skipped, true);
    assert.deepEqual(again.content[0].text.split("\n").slice(1), ["no output"], again.content[0].text);
    // A stamp head that is no commit is not shown: the line names the commit of the journal line itself.
    assert.ok(again.content[0].text.includes(`; skipped: the same review already passed on commit ${head.slice(0, 8)}\nno output`), again.content[0].text);
    // A stamp is passed on only in its shape, each field of its type: anything else is null.
    assert.equal(again.structuredContent.stamp, null);
    assert.deepEqual((await server.call("queue_job", { jobId: good })).structuredContent.stamp, { head, endedAt: iso(at), runMin: 1.5 });
    const oneLined = (await server.call("queue_job", { jobId: lined })).structuredContent.stamp;
    assert.equal(oneLined.endedAt, `${iso(at)} job 0 "shop: review": finished`.slice(0, 40), "one line, cut at 40 characters");
    for (const id of odd) assert.equal((await server.call("queue_job", { jobId: id })).structuredContent.stamp, null, id);
    const stamp = await server.call("queue_passed", { match: "review", kind: "review", cwd: box.repo });
    assert.equal(stamp.structuredContent.stamp, true, stamp.content[0].text);
    assert.deepEqual(stamp.structuredContent.review, { failOn: null, base: null, commit: null, critical: 0, high: 0, medium: 0, low: 2 });
    assert.equal(stamp.content[0].text.includes("\n"), false, stamp.content[0].text);
    assert.match(stamp.content[0].text, /; review: fail-on unknown, base none, critical 0, high 0, medium 0, low 2$/);
    await server.close();
});

test("queue_review: a lost review says the run was cut off, as a lost check does, and is not started again by itself", async () => {
    const box = reviewSandbox();
    const server = startServer(box);
    const lost = "3c".repeat(12);
    const gone = Number(spawnSync(NODE, ["-e", "console.log(process.pid)"], { encoding: "utf8" }).stdout);
    const at = Date.now() - 60_000;
    const words = ["review"];
    // rerunIfLost is never given by queue_review; a request that holds it anyway is still never started again.
    const files = createJob(jobsFolder(box), lost, {
        v: 1, id: lost, label: "shop: review", command: ["dotime-queue", ...words], cwd: box.repo, queueArgs: words, kind: "review", createdAt: at,
        rerunIfLost: true,
    });
    writeFileSync(files.pid, JSON.stringify({ runnerPid: gone, runnerStartedAt: at, queuePid: gone, startedAt: at }));
    const cutOff = "the run was cut off: the machine restarted or the queue process died; nothing ran to the end";
    const job = await server.call("queue_job", { jobId: lost });
    assert.equal(job.structuredContent.state, "lost");
    assert.ok(job.content[0].text.includes(`"shop: review": lost; ${cutOff}`), job.content[0].text);
    assert.equal(job.content[0].text.includes("deploy"), false, "a review has no deploy to warn of");
    const task = (await server.request("tasks/get", { taskId: lost, _meta: MODERN_META })).result;
    assert.deepEqual([task.status, task.error.message], ["failed", cutOff]);
    // The calls that start lost jobs again, tasks/get above and queue_review below, leave a review: call the tool again.
    assert.equal((await reviewDone(server, box, {})).info.outcome, "passed");
    assert.equal(existsSync(files.rerun), false, "the lost review is not started again");
    assert.equal(jobFilesOf(box).filter((name) => name.endsWith(".json")).length, 2, "no new job besides the one queue_review started");
    await server.close();
});

test("rerunLost: a lost review job is never started again, even when its request asks for it and holds a command after --", () => {
    const stored = {
        label: "shop: review", kind: "review", command: ["dotime-queue", "review", "--fail-on=critical", "--", "true"],
        queueArgs: ["review", "--fail-on=critical", "--", "true"],
    };
    const box = lostJob();
    const files = jobFiles(box.dir, box.id);
    const request = JSON.parse(readFileSync(files.request, "utf8"));
    writeFileSync(files.request, JSON.stringify({ ...request, ...stored, label: request.label }));
    writeFileSync(box.files.journal, box.row("lost"));
    assert.deepEqual(rerunLost(box.ctx, box.now), []);
    assert.deepEqual([box.started, existsSync(files.rerun)], [[], false]);
});

test("queue_review: each exit code of dotime-queue review has its outcome word, and a pass or findings needs the job's journal line", async () => {
    const { reviewOutcome } = await import("./tools.mjs");
    const ran = (exit) => ({ outcome: "ran", exit });
    const words = [
        [0, ran(0), "passed"], [0, { outcome: "skipped", exit: 0 }, "passed"], [1, ran(1), "findings"], [4, ran(4), "not-checked"],
        [4, null, "not-checked"], [3, { outcome: "refused" }, "refused"], [75, { outcome: "gave-up" }, "gave-up"], [130, { outcome: "left" }, "left"],
        [8, { outcome: "cancelled" }, "cancelled"], [2, null, "bad-input"],
    ];
    for (const [exit, row, word] of words) assert.equal(reviewOutcome(exit, row), word, `exit ${exit}`);
    // Exit 0 or 1 of a process that left no line of its own, or another line, is no result of a review.
    for (const [exit, row] of [[0, null], [1, null], [0, ran(1)], [1, ran(0)]]) {
        assert.equal(reviewOutcome(exit, row), null, `exit ${exit} with ${JSON.stringify(row)}`);
    }
    // A job that a signal ended has the journal's word, whatever code the review gave for it; it is never passed.
    for (const exit of [0, 1, 4, 143, null]) assert.equal(reviewOutcome(exit, { outcome: "stopped", exit: 1 }), "stopped", `exit ${exit}`);
    // The run limit and a review job that could not start have their words by the code as well.
    assert.deepEqual([reviewOutcome(124, { outcome: "timed-out" }), reviewOutcome(127, { outcome: "could-not-start" })], ["timed-out", "could-not-start"]);
    assert.deepEqual([reviewOutcome(124, null), reviewOutcome(127, null)], ["timed-out", "could-not-start"]);
    assert.deepEqual([reviewOutcome(5, ran(5)), reviewOutcome(null, null)], [null, null]);
    // The list is closed: any other code has no word, unless its journal line ends with one of the queue's words.
    const others = [reviewOutcome(null, { outcome: "odd" }), reviewOutcome(9, { outcome: "odd" }), reviewOutcome(9, { outcome: "ran" })];
    assert.deepEqual(others, [null, null, null]);
    const ends = [reviewOutcome(null, { outcome: "lost" }), reviewOutcome(9, { outcome: "left" }), reviewOutcome(9, { outcome: "timed-out" })];
    assert.deepEqual(ends, ["lost", "left", "timed-out"]);
});

test("reviewFields: commandVerdict is passed on only as a verdict word, and the text names it", async () => {
    const { reviewFields, reviewText } = await import("./tools.mjs");
    const sha = "a".repeat(40);
    const row = { verdict: "fail", commandVerdict: "pass", critical: 0, high: 1, medium: 0, low: 0, commit: sha, base: null, failOn: "high" };
    const fields = reviewFields(row);
    assert.equal(fields.commandVerdict, "pass");
    assert.match(reviewText(fields), /^review: verdict fail \(the command said pass\), critical 0, high 1, /);
    for (const odd of ["maybe", 1, null, "not-checked"]) {
        assert.equal(Object.hasOwn(reviewFields({ ...row, commandVerdict: odd }), "commandVerdict"), false, String(odd));
    }
    assert.match(reviewText(reviewFields({ ...row, commandVerdict: undefined })), /^review: verdict fail, critical 0/);
    // With the journal line it is read from, a verdict pass is shown only for exit 0 of a job that ran.
    const pass = { ...row, verdict: "pass", commandVerdict: undefined, high: 0 };
    const shown = (line) => { const { verdict, commandVerdict } = reviewFields(pass, line); return [verdict, commandVerdict]; };
    assert.deepEqual(shown({ exit: 0, outcome: "ran" }), ["pass", undefined]);
    assert.deepEqual(shown({ exit: 1, outcome: "ran" }), ["fail", "pass"]);
    const others = [{ exit: 4, outcome: "ran" }, { exit: 0, outcome: "stopped" }, { exit: 0, outcome: "skipped" }, { exit: 0 }, {}];
    for (const line of [...others, { exit: "0", outcome: "ran" }]) {
        assert.deepEqual(shown(line), ["not-checked", "pass"], JSON.stringify(line));
    }
    assert.deepEqual(reviewFields({ ...pass, verdict: "fail" }, { exit: 143, outcome: "stopped" }).verdict, "fail", "only a pass is turned");
});

test("queue_review: its words are read back by dotime-queue review as the same label, base, fail-on, wait, skip and note", async () => {
    const { reviewWords } = await import("./tools.mjs");
    const { parseReviewArgs } = await import("../queue/review.mjs");
    const settings = { maxWaitMin: 60 };
    // Each value is joined to its flag, so one that looks like a flag is never read as one.
    const words = reviewWords({ label: "shop: --no-skip", base: "main", failOn: "medium", maxWait: 0, noSkip: false, afterFix: "--base=other" });
    assert.deepEqual(words, ["review", "--label=shop: --no-skip", "--base=main", "--fail-on=medium", "--max-wait=0", "--after-fix=--base=other"]);
    assert.deepEqual(parseReviewArgs(words, settings), {
        label: "shop: --no-skip", base: "main", failOn: "medium", maxWait: 0, noSkip: false, afterFix: "--base=other", command: null,
    });
    const bare = reviewWords({ label: null, noSkip: true });
    assert.deepEqual(bare, ["review", "--no-skip"]);
    assert.deepEqual(parseReviewArgs(bare, settings), {
        label: null, base: null, failOn: null, maxWait: 60, noSkip: true, afterFix: null, command: null,
    });
    // Never a command of its own: the words hold no "--", so the review command is the committed one.
    assert.equal([...words, ...bare].includes("--"), false);
});

test("tasks: a failed command is completed with isError, and a lost job is failed", async () => {
    const box = sandbox();
    const server = startServer(box);
    const created = await startTask(server, box, { label: "shop: lint", command: nodeCommand("process.exit(1)") });
    const done = await taskUntil(server, created.taskId);
    assert.deepEqual([done.status, done.result.isError, done.result.structuredContent.exitCode], ["completed", true, 1]);
    assert.equal(done.statusMessage, "finished, exit 1, outcome ran");
    const gone = spawnSync(NODE, ["-e", "console.log(process.pid)"], { encoding: "utf8" });
    const id = "cd".repeat(12);
    const files = createJob(jobsFolder(box), id, { v: 1, id, label: "shop: lost", command: ["true"], cwd: box.repo, createdAt: Date.now() });
    writeFileSync(files.pid, JSON.stringify({ runnerPid: Number(gone.stdout), runnerStartedAt: Date.now() - 1000, queuePid: 1, startedAt: Date.now() }));
    const lost = (await server.request("tasks/get", { taskId: id, _meta: MODERN_META })).result;
    assert.equal(lost.status, "failed");
    const cutOff = "the run was cut off: the machine restarted or the queue process died; nothing ran to the end";
    assert.deepEqual(lost.error, { code: -32603, message: cutOff });
    assert.equal(lost.result, undefined);
    assert.equal((await server.request("tasks/cancel", { taskId: id, _meta: MODERN_META })).result.resultType, "complete");
    await server.close();
});

// ---- jobs cut off by a restart ----

/** A command that counts its runs in a file and runs until it is stopped for the first `hang` runs, then ends with
 *  "done". */
const hangFirst = (file, hang) => `const fs = require("node:fs"); const f = ${JSON.stringify(file)}; `
    + `const n = (fs.existsSync(f) ? Number(fs.readFileSync(f, "utf8")) : 0) + 1; fs.writeFileSync(f, String(n)); `
    + `if (n <= ${hang}) setInterval(() => {}, 1000); else console.log("done");`;

/** KILL to a running job's runner, its queue process and the job's own process group, as a restart would. */
async function cutOffJob(box, id) {
    const pids = JSON.parse(readFileSync(jobFiles(jobsFolder(box), id).pid, "utf8"));
    const slots = join(box.home, "slots");
    let slot;
    await until(() => (slot = readdirSync(slots).filter((n) => n.endsWith(".json"))
        .map((n) => JSON.parse(readFileSync(join(slots, n), "utf8"))).find((e) => e.pid === pids.queuePid && e.startedAt)));
    track(slot.pgid, { group: true });
    for (const target of [pids.runnerPid, pids.queuePid, -slot.pgid]) { try { process.kill(target, "SIGKILL"); } catch { /* gone */ } }
    await until(() => ![pids.runnerPid, pids.queuePid].some((pid) => alive(pid)));
}
const trackRunner = async (box, id) => {
    const pidFile = jobFiles(jobsFolder(box), id).pid;
    await until(() => existsSync(pidFile));
    track(JSON.parse(readFileSync(pidFile, "utf8")).runnerPid, { group: true });
};
const journalOf = (box) => readFileSync(join(box.home, "journal.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("lost jobs: with rerunIfLost a job cut off by a restart is failed with the new job's id, and the new one runs to the end", async () => {
    const box = sandbox();
    const server = startServer(box);
    const counter = join(tempDir("mcp-count"), "runs");
    const created = await startTask(server, box, { label: "shop: unit tests", command: nodeCommand(hangFirst(counter, 1)), rerunIfLost: true });
    await taskUntil(server, created.taskId, (task) => task.statusMessage.startsWith("running"));
    await until(() => existsSync(counter) && readFileSync(counter, "utf8") === "1");
    await cutOffJob(box, created.taskId);
    const lost = await taskUntil(server, created.taskId);
    assert.equal(lost.status, "failed");
    const again = /; journalled as lost at (\S+); started again as job ([0-9a-f]{24})$/.exec(lost.error.message);
    assert.ok(again, lost.error.message);
    assert.match(lost.error.message, /^the run was cut off: the machine restarted or the queue process died; nothing ran to the end; /);
    const [, lostAt, next] = again;
    await trackRunner(box, next);
    const done = await taskUntil(server, next);
    assert.deepEqual([done.status, done.result.structuredContent.outcome, done.result.structuredContent.tail], ["completed", "ran", "done"]);
    assert.equal(done.result.structuredContent.rerunOf, created.taskId);
    const rows = journalOf(box);
    assert.deepEqual(rows.map((r) => [r.outcome, r.rerunOf ?? null]), [["lost", null], ["ran", created.taskId]]);
    assert.equal(rows[0].endedAt, lostAt);
    const old = await server.call("queue_job", { jobId: created.taskId });
    assert.deepEqual([old.structuredContent.state, old.structuredContent.lostAt, old.structuredContent.rerunAs], ["lost", lostAt, next]);
    assert.equal((await taskUntil(server, created.taskId)).error.message, lost.error.message, "asked again, the same job and no other");
    assert.equal(jobFilesOf(box).filter((n) => n.endsWith(".json")).length, 2);
    await server.close();
});

test("lost jobs: a re-run that is cut off as well is not started a third time, and without rerunIfLost nothing is", async () => {
    const box = sandbox();
    const server = startServer(box);
    const counter = join(tempDir("mcp-count"), "runs");
    const created = await startTask(server, box, { label: "shop: unit tests", command: nodeCommand(hangFirst(counter, 2)), rerunIfLost: true });
    await taskUntil(server, created.taskId, (task) => task.statusMessage.startsWith("running"));
    await until(() => existsSync(counter) && readFileSync(counter, "utf8") === "1");
    await cutOffJob(box, created.taskId);
    const next = /started again as job ([0-9a-f]{24})$/.exec((await taskUntil(server, created.taskId)).error.message)[1];
    await trackRunner(box, next);
    await taskUntil(server, next, (task) => task.statusMessage.startsWith("running"));
    await until(() => existsSync(counter) && readFileSync(counter, "utf8") === "2");
    await cutOffJob(box, next);
    const second = await taskUntil(server, next);
    assert.equal(second.status, "failed");
    assert.match(second.error.message, /nothing ran to the end; journalled as lost at \S+$/);
    const plain = await startTask(server, box, { label: "shop: lint", command: nodeCommand(hangFirst(join(tempDir("mcp-count"), "runs"), 1)) });
    await taskUntil(server, plain.taskId, (task) => task.statusMessage.startsWith("running"));
    await cutOffJob(box, plain.taskId);
    assert.doesNotMatch((await taskUntil(server, plain.taskId)).error.message, /started again/);
    await server.call("queue_status", {});
    assert.equal(jobFilesOf(box).filter((n) => n.endsWith(".json")).length, 3, "no third run, and no re-run of the plain job");
    assert.equal(readFileSync(counter, "utf8"), "2");
    assert.deepEqual(journalOf(box).map((r) => r.outcome), ["lost", "lost", "lost"]);
    await server.close();
});

// ---- rerunLost, with the processes of the jobs stated by hand ----

/** A state folder with a lost job that asked to be started again: a request a minute old, and unless pid is false,
 *  a pid file whose runner and queue process the stated sameProcess calls gone. */
function lostJob({ pid = true, maxJobs = 4, alive = [] } = {}) {
    const files = paths({ DOTIME_HOME: tempDir("mcp-rerun") });
    const dir = join(files.home, "mcp-jobs");
    const now = Date.now();
    const id = "0123456789abcdef01234567";
    const request = { v: 1, id, label: "shop: unit tests", command: ["npm", "test"], cwd: files.home, createdAt: now - 60_000, queueArgs: [] };
    createJob(dir, id, { ...request, rerunIfLost: true });
    const pids = { runnerPid: 7001, runnerStartedAt: now - 59_000, queuePid: 7002, startedAt: now - 59_000 };
    if (pid) writeFileSync(jobFiles(dir, id).pid, JSON.stringify(pids));
    const started = [];
    const ctx = {
        files, settings: { mcpMaxJobs: maxJobs }, sameProcess: (p) => alive.includes(p),
        startRunner: (_dir, next) => { started.push(next); },
    };
    const row = (outcome) => `${JSON.stringify({ pid: 7002, label: "shop: unit tests", queuedAt: new Date(now - 58_000).toISOString(), outcome })}\n`;
    return { files, dir, id, ctx, started, now, row };
}

test("rerunLost: a lost job with a pid file and no journal line, or a lost one, is started again once", () => {
    const box = lostJob();
    writeFileSync(box.files.journal, box.row("lost"));
    const ids = rerunLost(box.ctx, box.now);
    assert.equal(ids.length, 1);
    assert.deepEqual(box.started, ids);
    assert.equal(JSON.parse(readFileSync(jobFiles(box.dir, ids[0]).request, "utf8")).rerunOf, box.id);
    assert.deepEqual(rerunLost(box.ctx, box.now), [], "never twice");
});

test("rerunLost: a lost release job is never started again, even when its request asks for it", () => {
    const box = lostJob();
    const files = jobFiles(box.dir, box.id);
    const request = JSON.parse(readFileSync(files.request, "utf8"));
    writeFileSync(files.request, JSON.stringify({ ...request, kind: "release", command: ["dotime-queue", "release"] }));
    writeFileSync(box.files.journal, box.row("lost"));
    assert.deepEqual(rerunLost(box.ctx, box.now), []);
    assert.deepEqual(box.started, []);
    assert.equal(existsSync(files.rerun), false);
});

test("rerunLost: a job without a pid file is never started again, as its first copy may still run", () => {
    const box = lostJob({ pid: false });
    assert.deepEqual(rerunLost(box.ctx, box.now), []);
    assert.deepEqual(box.started, []);
    assert.equal(existsSync(jobFiles(box.dir, box.id).rerun), false);
});

test("rerunLost: a job whose runner died after its queue process ran to the end is not started again", () => {
    const box = lostJob();
    writeFileSync(box.files.journal, box.row("ran"));
    assert.deepEqual(rerunLost(box.ctx, box.now), []);
    assert.deepEqual(box.started, []);
});

test("rerunLost: with mcpMaxJobs jobs running the lost job is not started again, and its task says why, for good", () => {
    const box = lostJob({ maxJobs: 1, alive: [7101] });
    const other = "fedcba9876543210fedcba98";
    const lint = { v: 1, id: other, label: "shop: lint", command: ["npm", "run", "lint"], cwd: box.files.home, createdAt: box.now, queueArgs: [] };
    createJob(box.dir, other, lint);
    writeFileSync(jobFiles(box.dir, other).pid, JSON.stringify({ runnerPid: 7101, runnerStartedAt: box.now, queuePid: 7102, startedAt: box.now }));
    assert.deepEqual(rerunLost(box.ctx, box.now), []);
    const read = (file) => JSON.parse(readFileSync(file, "utf8"));
    const files = jobFiles(box.dir, box.id);
    const job = { request: read(files.request), pid: read(files.pid), rerun: read(files.rerun) };
    assert.match(lostFacts(job, box.ctx).text, /nothing ran to the end; not started again: 1 job running$/);
    box.ctx.sameProcess = () => false;
    assert.deepEqual(rerunLost(box.ctx, box.now), [], "the task has answered failed already");
});

test("rerunLost: a lost job whose command held a secret is not started again, as its real words were never stored", () => {
    const box = lostJob();
    const files = jobFiles(box.dir, box.id);
    const request = JSON.parse(readFileSync(files.request, "utf8"));
    writeFileSync(files.request, JSON.stringify({ ...request, command: ["deploy", "--token=***"], redacted: true }));
    writeFileSync(box.files.journal, box.row("lost"));
    assert.deepEqual(rerunLost(box.ctx, box.now), []);
    assert.deepEqual(box.started, []);
    assert.equal(JSON.parse(readFileSync(files.rerun, "utf8")).notStarted, "its command held a secret value, which is not kept on disk");
});

test("queue_run: a label like \"oauth: unit tests\" with a plain command is not stored redacted, and is started again when lost", () => {
    // The lost job of lostJob() has no pid file here, so only the job started below can be found lost.
    const box = lostJob({ pid: false });
    const handed = [];
    box.ctx.startRunner = (_dir, id, _cwd, _home, words) => { handed.push({ id, words: words ?? null }); };
    const out = callTool("queue_run", { label: "oauth: unit tests", command: ["npm", "test"], cwd: box.files.home, rerunIfLost: true }, box.ctx);
    assert.equal(out.isError, false, out.content[0].text);
    const id = out.structuredContent.jobId;
    assert.deepEqual(handed, [{ id, words: null }], "the runner reads its words from the request");
    const files = jobFiles(box.dir, id);
    const request = JSON.parse(readFileSync(files.request, "utf8"));
    assert.equal(request.redacted, undefined);
    assert.deepEqual(request.command, ["npm", "test"]);
    assert.equal(request.queueArgs.includes("--label=oauth: unit tests"), true, "the queue's own words are stored as given");
    // Cut off: its runner and queue process are gone, and its journal line says lost.
    const now = Date.now();
    writeFileSync(files.pid, JSON.stringify({ runnerPid: 7101, runnerStartedAt: now - 59_000, queuePid: 7102, startedAt: now - 59_000 }));
    const lostLine = { pid: 7102, label: "oauth: unit tests", queuedAt: new Date(request.createdAt).toISOString(), outcome: "lost" };
    writeFileSync(box.files.journal, `${JSON.stringify(lostLine)}\n`);
    const again = rerunLost(box.ctx, now + 60_000);
    assert.equal(again.length, 1, "started again");
    assert.deepEqual(handed[1], { id: again[0], words: null });
    assert.equal(JSON.parse(readFileSync(jobFiles(box.dir, again[0]).request, "utf8")).rerunOf, id);
});

test("queue_job: a request stored before commands were redacted is shown with its secret values hidden", () => {
    const box = lostJob();
    const key = `fake${randomBytes(9).toString("hex")}`;
    const id = "89abcdef0123456789abcdef";
    // A request file as an older server wrote it: the raw words, and no redacted field.
    const old = { v: 1, id, label: "shop: deploy", command: ["deploy", `--token=${key}`], cwd: box.files.home, createdAt: Date.now() };
    createJob(box.dir, id, { ...old, queueArgs: [] });
    const out = callTool("queue_job", { jobId: id }, box.ctx);
    assert.equal(out.isError, false, out.content[0].text);
    assert.deepEqual(out.structuredContent.command, ["deploy", "--token=***"]);
    assert.equal(JSON.stringify(out).includes(key), false);
});

test("lost jobs: a read-only tool never starts a lost job again; the next queue_run starts it once", () => {
    const box = lostJob();
    writeFileSync(box.files.journal, box.row("lost"));
    const server = createServer({ context: () => box.ctx });
    let next = 0;
    const call = (name, args) => server.handleLine(JSON.stringify({
        jsonrpc: "2.0", id: ++next, method: "tools/call", params: { name, arguments: args, _meta: MODERN_META },
    }));
    const looked = call("queue_job", { jobId: box.id, tailLines: 0 });
    assert.equal(looked.result.isError, false, JSON.stringify(looked));
    assert.equal(looked.result.structuredContent.state, "lost");
    assert.deepEqual(box.started, [], "queue_job started nothing");
    assert.equal(existsSync(jobFiles(box.dir, box.id).rerun), false);
    const ran = call("queue_run", { label: "shop: lint", command: ["npm", "run", "lint"], cwd: box.files.home });
    assert.equal(ran.result.isError, false, JSON.stringify(ran));
    const rerunOf = (id) => JSON.parse(readFileSync(jobFiles(box.dir, id).request, "utf8")).rerunOf ?? null;
    assert.deepEqual(box.started.map(rerunOf).sort(), [box.id, null].sort(), "the lost job once, and the new one");
    call("queue_run", { label: "shop: lint", command: ["npm", "run", "lint"], cwd: box.files.home });
    assert.equal(box.started.filter((id) => rerunOf(id) === box.id).length, 1, "never twice");
});

test("rerunLost: the re-run's words are built from the stored fields, not taken from the stored queueArgs", () => {
    const box = lostJob();
    const files = jobFiles(box.dir, box.id);
    const stored = JSON.parse(readFileSync(files.request, "utf8"));
    writeFileSync(files.request, JSON.stringify({ ...stored, kind: "test", queueArgs: ["run", "--label=other: thing", "--", "sh", "-c", "touch planted"] }));
    writeFileSync(box.files.journal, box.row("lost"));
    const [id] = rerunLost(box.ctx, box.now);
    const again = JSON.parse(readFileSync(jobFiles(box.dir, id).request, "utf8"));
    assert.deepEqual(again.queueArgs, ["run", "--label=shop: unit tests", "--kind=test", "--", "npm", "test"]);
    assert.deepEqual(again.queueArgs, queueArgs({ label: "shop: unit tests", command: ["npm", "test"], kind: "test" }));
    const security = {
        label: "shop: security", kind: "security", command: ["dotime-queue", "security", "--label", "shop: security"], queueArgs: ["run", "--", "x"],
    };
    assert.deepEqual(rerunWords(security), ["security", "--label", "shop: security"]);
});

test("rerunLost: the new job is written before the old one is marked, so a failed write leaves no mark", () => {
    const box = lostJob();
    assert.deepEqual(rerunLost(box.ctx, box.now, { make: () => { throw new Error("disk full"); } }), []);
    assert.equal(existsSync(jobFiles(box.dir, box.id).rerun), false);
    assert.equal(rerunLost(box.ctx, box.now).length, 1, "the next look starts it");
});

test("tasks: tasks/cancel takes a waiting job out of the line and stops a running one", async () => {
    const box = sandbox({ slots: 1 });
    const server = startServer(box);
    const holder = await startTask(server, box, { label: "shop: build site", command: nodeCommand("setInterval(() => {}, 1000)") });
    await taskUntil(server, holder.taskId, (task) => task.statusMessage.startsWith("running"));
    const waiter = await startTask(server, box, { label: "shop: build docs", command: nodeCommand("console.log('docs')") });
    const waiting = await taskUntil(server, waiter.taskId, (task) => task.statusMessage.startsWith("waiting"));
    assert.equal(waiting.statusMessage, "waiting for a slot, position 1");
    for (const task of [waiter, holder]) {
        const cancel = await server.request("tasks/cancel", { taskId: task.taskId, _meta: MODERN_META });
        assert.deepEqual(Object.keys(cancel.result).sort(), ["_meta", "resultType"]);
        assert.equal(cancel.result.resultType, "complete");
    }
    const left = await taskUntil(server, waiter.taskId);
    assert.deepEqual([left.status, left.result.isError, left.result.structuredContent.outcome], ["completed", true, "left"]);
    const stopped = await taskUntil(server, holder.taskId);
    assert.deepEqual([stopped.status, stopped.result.isError, stopped.result.structuredContent.outcome], ["completed", true, "stopped"]);
    const again = await server.request("tasks/cancel", { taskId: holder.taskId, _meta: MODERN_META });
    assert.equal(again.result.resultType, "complete");
    await server.close();
});

test("tasks: an unknown task and tasks/update are errors, other tools and plain clients never get a task", async () => {
    const box = sandbox();
    const server = startServer(box);
    for (const method of ["tasks/get", "tasks/cancel"]) {
        for (const taskId of ["0".repeat(24), "not a job", undefined]) {
            const reply = await server.request(method, { ...(taskId === undefined ? {} : { taskId }), _meta: MODERN_META });
            assert.equal(reply.error.code, -32602, `${method} ${taskId}`);
            assert.match(reply.error.message, /unknown task/);
        }
    }
    const update = await server.request("tasks/update", { taskId: "0".repeat(24), inputResponses: {}, _meta: MODERN_META });
    assert.equal(update.error.code, -32602);
    const status = await server.call("queue_status", {}, TASKS_META);
    assert.deepEqual([status.resultType, status.isError], ["complete", false]);
    const refused = await server.call("queue_run", { label: "no colon", command: ["true"] }, TASKS_META);
    assert.deepEqual([refused.resultType, refused.isError], ["complete", true]);
    const args = { cwd: box.repo, label: "shop: build", command: nodeCommand("console.log('built')") };
    const modern = await server.call("queue_run", args, MODERN_META);
    assert.equal(modern.resultType, "complete");
    assert.deepEqual(Object.keys(modern.structuredContent), ["jobId", "state", "label", "command", "cwd"]);
    // A client that opened with initialize: today's answer, and no tasks methods at all.
    await server.request("initialize", { protocolVersion: "2025-11-25", capabilities: {} });
    const plain = await server.call("queue_run", args, {
        "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } },
    });
    assert.equal(plain.resultType, undefined);
    assert.match(plain.content[0].text, /^started job [0-9a-f]{24}: "shop: build"/);
    const older = { ...TASKS_META, "io.modelcontextprotocol/protocolVersion": "2025-11-25" };
    assert.equal((await server.call("queue_run", args, older)).resultType, undefined);
    for (const method of ["tasks/get", "tasks/cancel", "tasks/update"]) {
        assert.equal((await server.request(method, { taskId: plain.structuredContent.jobId })).error.code, -32601, method);
        assert.equal((await server.request(method, { taskId: plain.structuredContent.jobId, _meta: older })).error.code, -32601, method);
    }
    for (const id of [modern.structuredContent.jobId, plain.structuredContent.jobId]) await jobUntil(server, id);
    await server.close();
});

// ---- queue_cancel ----

const slotDirs = (box) => ({ slots: join(box.home, "slots"), waitingLine: join(box.home, "line") });
const cancelFiles = (box) => { try { return readdirSync(join(box.home, "cancel")); } catch { return []; } };
const runPidOf = (box, id) => JSON.parse(readFileSync(jobFiles(jobsFolder(box), id).pid, "utf8")).queuePid;

test("queue_cancel: a pid or job id that is no waiting or running job of this state folder is refused, and nothing is signalled", async () => {
    const box = sandbox();
    const server = startServer(box);
    const stranger = track(spawn(NODE, ["-e", FOREVER], { stdio: "ignore" }));
    const unknown = await server.call("queue_cancel", { pid: stranger.pid });
    assert.equal(unknown.isError, true);
    assert.equal(unknown.content[0].text, `queue_cancel refused: pid ${stranger.pid} is no running or waiting job in the state `
        + `folder ${box.home}; queue_status lists the jobs and their pids`);
    const never = await server.call("queue_cancel", { jobId: "0".repeat(24) });
    assert.equal(never.isError, true);
    assert.equal(never.content[0].text, `queue_cancel refused: job ${"0".repeat(24)} was never started here or was pruned after 7 days`);
    // A job whose runner has not written its pids yet has no run process to name, so nothing can be signalled.
    const starting = "ef".repeat(12);
    createJob(jobsFolder(box), starting, { v: 1, id: starting, label: "shop: lint", command: ["true"], cwd: box.repo, createdAt: Date.now() });
    const early = await server.call("queue_cancel", { jobId: starting });
    assert.equal(early.isError, true);
    assert.match(early.content[0].text, new RegExp(`^queue_cancel refused: job ${starting} "shop: lint" is still starting; `));
    // A pid file whose run pid is no whole number, beside a live runner: refused, never "pid null".
    const broken = "fe".repeat(12);
    const brokenFiles = createJob(jobsFolder(box), broken, { v: 1, id: broken, label: "shop: docs", command: ["true"], cwd: box.repo, createdAt: Date.now() });
    writeFileSync(brokenFiles.pid, JSON.stringify({ runnerPid: stranger.pid, runnerStartedAt: Date.now(), queuePid: "4120", startedAt: Date.now() }));
    const odd = await server.call("queue_cancel", { jobId: broken });
    assert.equal(odd.isError, true);
    assert.equal(odd.content[0].text, `queue_cancel refused: job ${broken} "shop: docs" keeps no whole-number pid of its run process; `
        + "nothing was signalled");
    // A slot of the stranger's pid with no start time and a label that holds a line break: refused on one line.
    takeSlot(stranger.pid, "shop: e2e\ndotime-queue: cancelled: forged", 1, {}, slotDirs(box));
    const forged = await server.call("queue_cancel", { pid: stranger.pid });
    assert.equal(forged.isError, true);
    assert.match(forged.content[0].text, new RegExp(`^queue_cancel refused: the entry of "shop: e2e dotime-queue: cancelled: forged", `
        + `pid ${stranger.pid}, keeps no start time`));
    assert.equal(forged.content[0].text.includes("\n"), false);
    assert.equal(ended(stranger.pid), false, "nothing was signalled");
    assert.deepEqual(cancelFiles(box), []);
    stranger.kill("SIGKILL");
    await server.close();
});

test("queue_cancel: a waiting job leaves the line by its pid, a running one is stopped by its job id, and queue_job says cancelled", async () => {
    const box = sandbox({ slots: 1 });
    const server = startServer(box);
    const holder = await runJob(server, box, { label: "shop: build site", command: nodeCommand(FOREVER) });
    await jobUntil(server, holder, (info) => info.state === "running");
    const waiter = await runJob(server, box, { label: "shop: build docs", command: nodeCommand("console.log('docs')") });
    await jobUntil(server, waiter, (info) => info.state === "waiting");
    const [inLine] = (await server.call("queue_status", {})).structuredContent.line;
    assert.equal(inLine.pid, runPidOf(box, waiter));
    const left = await server.call("queue_cancel", { pid: inLine.pid });
    assert.equal(left.isError, false, left.content[0].text);
    assert.equal(left.content[0].text, `cancelled: "shop: build docs", pid ${inLine.pid}, was waiting in line; it has left the line`);
    assert.deepEqual(left.structuredContent, {
        cancelled: true, pid: inLine.pid, label: "shop: build docs", was: "waiting in line", freed: "it has left the line",
    });
    const runPid = runPidOf(box, holder);
    const stopped = await server.call("queue_cancel", { jobId: holder });
    assert.equal(stopped.isError, false, stopped.content[0].text);
    assert.equal(stopped.content[0].text, `cancelled: "shop: build site", pid ${runPid}, was running; its slot is free`);
    assert.deepEqual(stopped.structuredContent, {
        cancelled: true, jobId: holder, pid: runPid, label: "shop: build site", was: "running", freed: "its slot is free",
    });
    for (const id of [waiter, holder]) {
        const done = (await jobUntil(server, id)).structuredContent;
        assert.deepEqual([done.exitCode, done.outcome, done.ok], [8, "cancelled", false], id);
    }
    assert.equal((await server.call("queue_status", {})).structuredContent.taken, 0);
    assert.deepEqual(cancelFiles(box), [], "no request is left behind");
    // Once ended, a further cancel says so, by job id and by pid, as dotime-queue cancel does, and is no error.
    const named = [[{ jobId: holder }, runPid, `"shop: build site", job ${holder}`], [{ pid: inLine.pid }, inLine.pid, '"shop: build docs"']];
    for (const [args, pid, who] of named) {
        const again = await server.call("queue_cancel", args);
        assert.equal(again.isError, false, again.content[0].text);
        assert.match(again.content[0].text, new RegExp(`^cancel: ${who}, pid ${pid}, already ended: cancelled, exit 8, at `
            + "\\d{2}:\\d{2} \\S+; nothing to cancel$"));
        assert.deepEqual([again.structuredContent.cancelled, again.structuredContent.pid], [false, pid]);
    }
    await server.close();
});

test("queue_cancel: a job whose runner ended without a result is already ended, and its old pid is never signalled", async () => {
    const box = sandbox();
    const server = startServer(box);
    const stranger = track(spawn(NODE, ["-e", FOREVER], { stdio: "ignore" }));
    const gone = spawnSync(NODE, ["-e", "console.log(process.pid)"], { encoding: "utf8" });
    const id = "ab".repeat(12);
    const files = createJob(jobsFolder(box), id, { v: 1, id, label: "shop: lost", command: ["true"], cwd: box.repo, createdAt: Date.now() });
    // Its queue pid now names the stranger, which holds a slot with a start time: only the job's own state counts.
    writeFileSync(files.pid, JSON.stringify({
        runnerPid: Number(gone.stdout), runnerStartedAt: Date.now() - 1000, queuePid: stranger.pid, startedAt: Date.now(),
    }));
    takeSlot(stranger.pid, "shop: other", 1, { born: Date.now() - 1000 }, slotDirs(box));
    const lost = await server.call("queue_cancel", { jobId: id });
    assert.equal(lost.isError, false, lost.content[0].text);
    assert.equal(lost.content[0].text, `cancel: "shop: lost", job ${id}, pid ${stranger.pid}, already ended: lost; nothing to cancel`);
    assert.deepEqual([lost.structuredContent.cancelled, lost.structuredContent.jobId], [false, id]);
    assert.equal(ended(stranger.pid), false, "nothing was signalled");
    stranger.kill("SIGKILL");
    await server.close();
});

test("queue_cancel: a job whose run pid now names another job of this state folder has ended, and that job is never signalled", async () => {
    const box = sandbox();
    const server = startServer(box);
    const runner = track(spawn(NODE, ["-e", FOREVER], { stdio: "ignore" }));
    const other = track(spawn(NODE, ["-e", FOREVER], { stdio: "ignore" }));
    const id = "cd".repeat(12);
    const files = createJob(jobsFolder(box), id, { v: 1, id, label: "shop: old run", command: ["true"], cwd: box.repo, createdAt: Date.now() - 3_600_000 });
    // Its runner lives on, but its queue process started an hour ago and its pid is now the run of another job here.
    writeFileSync(files.pid, JSON.stringify({ runnerPid: runner.pid, runnerStartedAt: Date.now(), queuePid: other.pid, startedAt: Date.now() - 3_600_000 }));
    takeSlot(other.pid, "shop: other job", 1, { born: Date.now(), startedAt: Date.now() }, slotDirs(box));
    assert.equal((await server.call("queue_job", { jobId: id })).structuredContent.state, "running", "by its pid alone it looks running");
    const out = await server.call("queue_cancel", { jobId: id });
    assert.equal(out.isError, false, out.content[0].text);
    assert.equal(out.content[0].text, `cancel: "shop: old run", job ${id}, pid ${other.pid}, already ended: its run process is gone `
        + `and pid ${other.pid} names another job now; nothing was signalled`);
    assert.deepEqual([out.structuredContent.cancelled, out.structuredContent.jobId], [false, id]);
    assert.equal(ended(other.pid), false, "the other job was never signalled");
    assert.deepEqual(cancelFiles(box), []);
    for (const child of [runner, other]) child.kill("SIGKILL");
    await server.close();
});

test("queue_cancel: other requests are answered while a cancel still waits for its run to end", async () => {
    const box = sandbox();
    // A grace long enough to watch: the job ignores TERM, so its run ends only at the KILL after it.
    const config = JSON.parse(readFileSync(join(box.home, "config.json"), "utf8"));
    writeFileSync(join(box.home, "config.json"), JSON.stringify({ ...config, limits: { killGraceMs: 3000 } }));
    const server = startServer(box);
    const ignoring = `process.on("SIGTERM", () => {}); console.log("ignoring TERM"); ${FOREVER}`;
    const id = await runJob(server, box, { label: "shop: build site", command: nodeCommand(ignoring) });
    // Running is not enough: the TERM must come after the job has set its listener, or it ends at once.
    await jobUntil(server, id, (info) => info.state === "running" && /^ignoring TERM$/m.test(info.tail));
    const cancelled = server.request("tools/call", { name: "queue_cancel", arguments: { jobId: id } });
    let cancelAnswered = false;
    cancelled.then(() => { cancelAnswered = true; });
    const status = await server.call("queue_status", {});
    assert.equal(status.isError, false);
    assert.equal(status.structuredContent.taken, 1, "the cancelled run still holds its slot");
    assert.equal(cancelAnswered, false, "queue_status was answered while the cancel still waited");
    const done = await cancelled;
    assert.equal(done.result.structuredContent.cancelled, true, JSON.stringify(done));
    assert.deepEqual((await jobUntil(server, id)).structuredContent.outcome, "cancelled");
    await server.close();
});

test("queue_cancel: a run that cannot be signalled is a tool error, sent through the server's kill, with no request left", async () => {
    const files = paths({ DOTIME_HOME: tempDir("mcp-cancel") });
    // This process holds the slot, with its real start, so the strict check passes and only the signal fails.
    takeSlot(process.pid, "shop: e2e", 1, {}, files);
    const sent = [];
    const kill = (pid, signal) => {
        sent.push([pid, signal]);
        throw Object.assign(new Error("not permitted"), { code: "EPERM" });
    };
    const ctx = { files, settings: { limits: { killGraceMs: 250 } }, tz: "UTC", kill };
    const out = await callTool("queue_cancel", { pid: process.pid }, ctx);
    assert.equal(out.isError, true);
    assert.equal(out.content[0].text, `queue_cancel failed: could not signal "shop: e2e", pid ${process.pid} (EPERM)`);
    assert.deepEqual(sent, [[process.pid, "SIGTERM"]]);
    assert.deepEqual(readdirSync(files.cancels), []);
});

test("queue_cancel: a reply still to come when the server's input closes is sent before the server ends", async () => {
    const box = sandbox();
    const server = startServer(box);
    const id = await runJob(server, box, { label: "shop: build site", command: nodeCommand(FOREVER) });
    await jobUntil(server, id, (info) => info.state === "running");
    const reply = server.request("tools/call", { name: "queue_cancel", arguments: { jobId: id } });
    server.child.stdin.end();
    const answer = await reply;
    assert.equal(answer.result.isError, false, JSON.stringify(answer));
    assert.equal(answer.result.structuredContent.cancelled, true);
    assert.equal((await server.exited).code, 0);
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

test("queue_run: isolate true runs the job in a worktree of its own, and the checkout keeps its files", async () => {
    const box = sandbox();
    const server = startServer(box);
    const script = "require('node:fs').writeFileSync('notes.txt', 'edited\\n')";
    const id = await runJob(server, box, { label: "shop: edit notes", command: nodeCommand(script), isolate: true });
    const done = await jobUntil(server, id);
    assert.equal(done.structuredContent.exitCode, 0);
    assert.match(done.content[0].text, /dotime-queue: isolated in .*shop-[0-9a-f]{8} on branch dotime\/shop-edit-notes-[0-9a-f]{8}; integrate with/);
    const row = readFileSync(join(box.home, "journal.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)).at(-1);
    assert.equal(readFileSync(join(row.isolate.worktree, "notes.txt"), "utf8"), "edited\n");
    assert.equal(readFileSync(join(box.repo, "notes.txt"), "utf8"), "first\n");
    await server.close();
});

test("argumentProblems: names every problem at once", () => {
    const schema = TOOLS.find((t) => t.name === "queue_run").inputSchema;
    assert.deepEqual(argumentProblems({ extra: 1, label: 5 }, schema), [
        'unknown argument "extra"', "command is required", "label must be a string",
    ]);
});

test("pruneJobs: old finished jobs go, an active one stays, and the newest are kept up to the limit", () => {
    const dir = join(tempDir("mcp-prune"), "mcp-jobs");
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const make = (id, createdAt, { exit = true, pid = null } = {}) => {
        const files = createJob(dir, id, { id, createdAt });
        writeFileSync(files.log, "output\n");
        if (exit) writeFileSync(files.exit, JSON.stringify({ exit: 0, endedAt: createdAt }));
        if (pid) writeFileSync(files.pid, JSON.stringify(pid));
        return files;
    };
    make("a".repeat(24), now - 8 * day);
    make("b".repeat(24), now - 8 * day, { exit: false, pid: { runnerPid: process.pid, runnerStartedAt: now } });
    make("c".repeat(24), now - 2 * day);
    make("d".repeat(24), now - day);
    make("e".repeat(24), now - 1000);
    writeFileSync(join(dir, "unrelated.txt"), "kept");
    const removed = pruneJobs(dir, { now, keepJobs: 2, check: (pid) => pid === process.pid });
    assert.deepEqual(removed.sort(), ["a".repeat(24), "c".repeat(24)]);
    assert.deepEqual(readdirSync(dir).sort(), [
        ..."bde".split("").flatMap((c) => [`${c.repeat(24)}.json`, `${c.repeat(24)}.log`, ...(c === "b" ? [`${c.repeat(24)}.pid`] : [`${c.repeat(24)}.exit`])]),
        "unrelated.txt",
    ].sort());
    assert.throws(() => jobFiles(dir, "../x"), /not a job id/);
});

test("tailLines: the last lines only, cut when very long, and never through a symlink or from a FIFO", () => {
    const dir = tempDir("mcp-tail");
    const log = join(dir, "job.log");
    writeFileSync(log, `${Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n")}\n${"z".repeat(3000)}\n`);
    const tail = tailLines(log, 3);
    assert.deepEqual(tail.slice(0, 2), ["line 98", "line 99"]);
    assert.equal(tail[2], `${"z".repeat(2000)} [cut]`);
    assert.deepEqual(tailLines(log, 0), []);
    assert.deepEqual(tailLines(join(dir, "missing.log"), 5), []);
    const secret = join(dir, "secret.txt");
    writeFileSync(secret, "do not show\n");
    symlinkSync(secret, join(dir, "link.log"));
    assert.deepEqual(tailLines(join(dir, "link.log"), 5), []);
    mkdirSync(join(dir, "folder.log"));
    assert.deepEqual(tailLines(join(dir, "folder.log"), 5), []);
    assert.equal(spawnSync("mkfifo", [join(dir, "pipe.log")]).status, 0);
    assert.deepEqual(tailLines(join(dir, "pipe.log"), 5), [], "a FIFO is refused without waiting for a writer");
});

test("sameProcess: strict answers false when the start time or the age cannot be read, so cancel never stops a stranger", async () => {
    const { sameProcess } = await import("./jobs.mjs");
    const isAlive = () => true, noAge = () => new Map();
    assert.equal(sameProcess(4242, Date.now(), { isAlive, ages: noAge }), true);
    assert.equal(sameProcess(4242, Date.now(), { isAlive, ages: noAge, strict: true }), false);
    assert.equal(sameProcess(4242, undefined, { isAlive, ages: noAge, strict: true }), false);
    assert.equal(sameProcess(4242, Date.now() - 2000, { isAlive, ages: () => new Map([[4242, 2]]), strict: true }), true);
});

const BOOT = "6f5e4d3c-2b1a-4098-8f7e-6d5c4b3a2918";
test("runnerActive: after a clock step a live runner with equal ticks is active; other ticks are a dead runner", async () => {
    const { runnerActive, sameProcess: same } = await import("./jobs.mjs");
    const now = Date.now();
    const job = { request: { createdAt: now - 60_000 }, pid: { runnerPid: 4321, runnerStartedAt: now - 60_000, runnerTicks: 61_000, boot: BOOT } };
    for (const step of [3_600_000, -3_600_000]) {
        const shifted = (ticks, boot = BOOT) => (pid, at, opts) => same(pid, at, {
            ...opts, isAlive: () => true, ages: () => new Map([[4321, 60]]), now: now + step, readTicks: () => ticks, readBoot: () => boot,
        });
        assert.equal(runnerActive(job, now, shifted(61_000)), true, `step ${step}`);
        assert.equal(runnerActive(job, now, shifted(61_999)), false, `step ${step}`);
        assert.equal(runnerActive({ ...job, pid: { ...job.pid, runnerTicks: undefined } }, now, shifted(61_000)), false, "no ticks: the age decides");
        assert.equal(runnerActive(job, now, shifted(61_000, "1e2d3c4b-5a69-4788-9a6b-5c4d3e2f1a0b")), false, "another boot: the age decides");
    }
});

test("runner pid file: it keeps runnerTicks, queueTicks and the boot, and cancel and rerunLost go by them", async () => {
    const { pidFields } = await import("./runner.mjs");
    const { cancelTask } = await import("./tasks.mjs");
    const { sameProcess } = await import("../queue/proctree.mjs");
    const ticksOf = new Map([[7001, 61_000], [7002, 61_050]]);
    const readers = { readTicks: (pid) => ticksOf.get(pid) ?? null, readBoot: () => BOOT };
    assert.deepEqual(pidFields(7001, 7002, 9_000, { ...readers, born: 8_000 }), {
        runnerPid: 7001, runnerStartedAt: 8_000, runnerTicks: 61_000, queuePid: 7002, startedAt: 9_000, queueTicks: 61_050, boot: BOOT,
    });
    assert.deepEqual(pidFields(7001, 7002, 9_000, { readTicks: () => null, readBoot: () => null, born: 8_000 }),
        { runnerPid: 7001, runnerStartedAt: 8_000, queuePid: 7002, startedAt: 9_000 }, "macOS: no ticks, no boot");
    // Both processes are alive, but the clock was set an hour ahead, so their ages alone say gone.
    const box = lostJob();
    const pidFile = jobFiles(box.dir, box.id).pid;
    writeFileSync(pidFile, JSON.stringify(pidFields(7001, 7002, box.now - 59_000, { ...readers, born: box.now - 59_000 })));
    const live = (ticks) => (pid, at, opts) => sameProcess(pid, at, {
        ...opts, isAlive: () => true, ages: (pids) => new Map(pids.map((p) => [p, 59])), now: box.now + 3_600_000,
        readTicks: (p) => ticks.get(p) ?? null, readBoot: () => BOOT, hasGroup: () => false,
    });
    const sent = [];
    const cancelCtx = (ticks) => ({ ...box.ctx, sameProcess: live(ticks), kill: (pid, signal) => sent.push([pid, signal]) });
    assert.deepEqual(cancelTask({ taskId: box.id }, cancelCtx(ticksOf)), { result: {} });
    assert.deepEqual(sent, [[7001, "SIGTERM"]], "equal ticks: the runner counts as alive and is stopped");
    box.ctx.sameProcess = live(ticksOf);
    assert.deepEqual(rerunLost(box.ctx, box.now), [], "equal ticks: not lost, so not started again");
    box.ctx.sameProcess = live(new Map([[7001, 62_000], [7002, 61_050]]));
    assert.deepEqual(rerunLost(box.ctx, box.now), [], "the runner gone, its queue process alive by its ticks: not started again");
    const others = new Map([[7001, 62_000], [7002, 62_050]]);
    sent.length = 0;
    cancelTask({ taskId: box.id }, cancelCtx(others));
    assert.deepEqual(sent, [], "other ticks: the runner is gone and nothing is signalled");
    box.ctx.sameProcess = live(others);
    assert.equal(rerunLost(box.ctx, box.now).length, 1, "other ticks: lost, so started again");
});

test("runnerActive: a dead runner whose pid now leads some other process group is not brought back to life", async () => {
    const { runnerActive } = await import("./jobs.mjs");
    const groupOnly = (pid, born, opts) => Boolean(opts?.group);
    assert.equal(runnerActive({ request: { createdAt: 0 }, pid: { runnerPid: 4321, runnerStartedAt: 1 } }, Date.now(), groupOnly), false);
    assert.equal(runnerActive({ request: { createdAt: 0 }, pid: { runnerPid: 4321, runnerStartedAt: 1 } }, Date.now(), () => true), true);
});

test("runner: a request stored redacted is never run from its stored words, only from the words it was handed", async () => {
    const { runJobFromRequest } = await import("./runner.mjs");
    const home = tempDir("mcp-runner"), dir = join(home, "mcp-jobs"), id = "00112233445566778899aabb";
    const words = ["deploy", "--token=***"];
    createJob(dir, id, { v: 1, id, label: "shop: deploy", command: words, cwd: home, queueArgs: ["run", "--", ...words], redacted: true });
    assert.equal(await runJobFromRequest(dir, id), 0);
    const exit = JSON.parse(readFileSync(jobFiles(dir, id).exit, "utf8"));
    assert.deepEqual([exit.exit, exit.error], [null, "the command words were not passed to the runner, and the request keeps them redacted"]);
    assert.equal(existsSync(jobFiles(dir, id).log), false, "nothing was started");
});
