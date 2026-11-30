// Tests of step-relay.mjs: a deploy whose output nobody reads any more keeps running to its end, and the relay ends
// the way the deploy did. Nothing real is deployed: the "deploy" is a shell loop that writes lines and then a file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { constants as osConstants } from "node:os";
import { isolateProcess, tempDir, track, until } from "./testkit.mjs";

isolateProcess("step-relay-home");
const { freeDescriptor, holderGone, relayExit, relayWords } = await import("./step-relay.mjs");
const { zombie } = await import("./proctree.mjs");
const { releaseSecurityWords, runDirect } = await import("./release-job.mjs");
const { parseSecurityArgs } = await import("./security.mjs");
const { DEFAULTS } = await import("./settings.mjs");

// Writes a line every 20 ms for about a second, then the file done.
const loop = (dir) => ["/bin/sh", "-c", `i=0; while [ $i -lt 50 ]; do echo line $i; i=$((i+1)); sleep 0.02; done; echo ok > "${join(dir, "done")}"`];

// Starts words with a pipe for stdout that is closed after the first line, as when the reader of a job's output dies.
function closeReaderEarly(words) {
    const child = spawn(words[0], words.slice(1), { stdio: ["ignore", "pipe", "ignore", "pipe"] });
    track(child);
    child.stdout.once("data", () => child.stdout.destroy());
    return new Promise((done) => child.on("exit", (code, signal) => done({ code, signal })));
}

test("step relay: without it a deploy dies of SIGPIPE once its reader is gone; through it the deploy runs to its end", async () => {
    const bare = tempDir("relay-bare");
    const died = await closeReaderEarly(loop(bare));
    assert.equal(died.signal, "SIGPIPE", "the shell loop alone is killed by the broken pipe");
    assert.equal(existsSync(join(bare, "done")), false);

    const dir = tempDir("relay-kept");
    const ran = await closeReaderEarly(relayWords(loop(dir), { holder: null, checkMs: 50 }));
    assert.deepEqual(ran, { code: 0, signal: null }, "the relay ends as the deploy did");
    assert.equal(existsSync(join(dir, "done")), true, "the deploy ran to its end");
});

test("step relay: once the release process is gone, the output goes away from the job's pipe; before that it flows", async () => {
    const gone = spawn(process.execPath, ["-e", ""]);
    await new Promise((done) => gone.on("exit", done));
    const words = ["/bin/sh", "-c", "echo before; sleep 0.6; echo after"];
    for (const [holder, wantAfter] of [[null, true], [{ pid: gone.pid }, false]]) {
        const relayed = relayWords(words, { holder, checkMs: 50 });
        const child = spawn(relayed[0], relayed.slice(1), { stdio: ["ignore", "pipe", "ignore", "pipe"] });
        track(child);
        let out = "";
        child.stdout.on("data", (chunk) => { out += chunk; });
        const code = await new Promise((done) => child.on("close", done));
        assert.equal(code, 0);
        assert.equal(out.includes("after"), wantAfter, `holder ${JSON.stringify(holder)}: ${JSON.stringify(out)}`);
    }
});

// Runs words through the relay with pipes for its stdout and stderr: { code, signal, ms, out, err, closedMs }, closedMs
// the time both pipes were closed, measured from the start.
function relayed(words, { holder = null, checkMs = 50 } = {}) {
    const all = relayWords(words, { holder, checkMs });
    const started = Date.now();
    const child = track(spawn(all[0], all.slice(1), { stdio: ["ignore", "pipe", "pipe", "pipe"] }));
    let out = "", err = "", open = 2, closedMs = null;
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    for (const pipe of [child.stdout, child.stderr]) pipe.on("close", () => { if (--open === 0) closedMs = Date.now() - started; });
    return new Promise((done) => child.on("exit", (code, signal) => {
        const ms = Date.now() - started;
        until(() => closedMs !== null, 5000).then(() => done({ code, signal, ms, out, err, closedMs }));
    }));
}

test("step relay: a step ended by SIGPIPE exits 141 and one ended by SIGUSR1 128 plus its number, at once and with no debugger", async () => {
    for (const signal of ["SIGPIPE", "SIGUSR1"]) {
        const ran = await relayed(["/bin/sh", "-c", `kill -${signal.slice(3)} $$`]);
        assert.deepEqual([ran.code, ran.signal], [128 + osConstants.signals[signal], null], signal);
        assert.ok(ran.ms < 900, `${signal}: ended after ${ran.ms} ms, not after a wait`);
        assert.doesNotMatch(ran.err, /Debugger/, signal);
    }
    assert.equal(relayExit({ code: null, signal: "SIGTERM" }).reraise, "SIGTERM", "a signal Node dies by is raised again");
});

test("step relay: once the release process is gone it lets go of the pipes, so their reader is not kept waiting for the step", async () => {
    const gone = spawn(process.execPath, ["-e", ""]);
    await new Promise((done) => gone.on("exit", done));
    const words = ["/bin/sh", "-c", "echo before; echo also >&2; sleep 2; echo after"];
    const left = await relayed(words, { holder: { pid: gone.pid } });
    assert.equal(left.code, 0);
    assert.match(left.out, /before/);
    assert.match(left.err, /also/);
    assert.ok(left.closedMs < 1500 && left.ms >= 2000, `pipes closed after ${left.closedMs} ms, the relay ended after ${left.ms} ms`);
    // While the release process lives, the pipes stay until the step ends.
    const kept = await relayed(words, { holder: null });
    assert.match(kept.out, /after/);
    assert.ok(kept.closedMs >= 2000, `pipes closed after ${kept.closedMs} ms`);
});

test("holderGone: the release process counts as gone when processGone() finds it gone or it is a zombie", () => {
    const holder = { pid: 4100 };
    const asked = [];
    const deps = (gone, dead) => ({
        processGone: (entry) => { asked.push(["gone", entry]); return gone; },
        zombie: (pid) => { asked.push(["zombie", pid]); return dead; },
    });
    assert.equal(holderGone(holder, deps(true, false)), true, "gone");
    assert.equal(holderGone(holder, deps(false, true)), true, "a zombie");
    assert.equal(holderGone(holder, deps(false, false)), false, "neither");
    assert.deepEqual(asked.filter(([what]) => what === "zombie").map(([, pid]) => pid), [4100, 4100]);
    assert.ok(asked.filter(([what]) => what === "gone").every(([, entry]) => entry === holder));
});

test("step relay: a release process that is a zombie counts as gone: the output goes away and the pipes are let go of", async () => {
    // The parent shell starts a long child, then becomes sleep, which never reaps it, as in the zombie test of
    // proctree.test.mjs: once killed, the child stays a zombie until the parent ends.
    const parent = track(spawn("/bin/sh", ["-c", "sleep 600 & echo $!; exec sleep 600"], { stdio: ["ignore", "pipe", "ignore"] }));
    const pid = track(await new Promise((done) => parent.stdout.once("data", (d) => done(Number(String(d).trim())))));
    const command = () => spawnSync("ps", ["-o", "comm=", "-p", String(parent.pid)], { encoding: "utf8" }).stdout.trim();
    try {
        await until(() => command().endsWith("sleep"), 30_000);
        process.kill(pid, "SIGKILL");
        await until(() => zombie(pid), 30_000);
        const left = await relayed(["/bin/sh", "-c", "echo before; echo also >&2; sleep 2; echo after"], { holder: { pid } });
        assert.equal(left.code, 0);
        assert.match(left.out, /before/);
        assert.match(left.err, /also/);
        assert.doesNotMatch(left.out, /after/, "the later output went away from the job's pipe");
        assert.ok(left.closedMs < 1500 && left.ms >= 2000, `pipes closed after ${left.closedMs} ms, the relay ended after ${left.ms} ms`);
    } finally {
        try { process.kill(pid, "SIGKILL"); } catch { /* a zombie already, or gone */ }
        parent.kill("SIGKILL");
    }
});

test("freeDescriptor: puts /dev/null where the descriptor was, and never throws", () => {
    const calls = [];
    freeDescriptor(7, { close: (fd) => calls.push(["close", fd]), open: (path) => { calls.push(["open", path]); return 7; } });
    assert.deepEqual(calls, [["close", 7], ["open", "/dev/null"]]);
    calls.length = 0;
    freeDescriptor(7, { close: (fd) => calls.push(["close", fd]), open: () => 9 });
    assert.deepEqual(calls, [["close", 7], ["close", 9]], "a /dev/null that got another number is closed again");
    assert.doesNotThrow(() => freeDescriptor(7, { close: () => { throw new Error("EBADF"); }, open: () => assert.fail("not opened") }));
});

test("runDirect with relay: exit code, a stop signal and a step that cannot start read as without it", async () => {
    const relay = { holder: null, checkMs: 50 };
    const base = { cwd: "/", env: process.env, limitMs: 30_000, graceMs: 200, relay };
    assert.equal((await runDirect(["/bin/sh", "-c", "exit 3"], base)).code, 3);

    const subs = new Set();
    let first = null;
    const watch = { stopped: () => first, onStop: (fn) => { subs.add(fn); return () => subs.delete(fn); } };
    let spawned = null;
    const going = runDirect(["/bin/sh", "-c", "sleep 20"], { ...base, watch, onSpawn: (c) => { spawned = c; } });
    await until(() => spawned?.pid > 0, 5000);
    await new Promise((done) => setTimeout(done, 300));
    first = "SIGTERM";
    for (const fn of [...subs]) fn("SIGTERM");
    const stopped = await going;
    assert.equal(stopped.stopped, "SIGTERM");
    assert.equal(stopped.signal, "SIGTERM");

    const missing = await runDirect([join(tempDir("relay-missing"), "no-such-deploy")], base);
    assert.match(missing.startFailed ?? "", /ENOENT/);
});

test("release security step: always the full check, never --base", () => {
    const words = releaseSecurityWords({ failOn: "high", label: "shop: release security", maxWait: 30 });
    const parsed = parseSecurityArgs(words.slice(1), DEFAULTS);
    assert.equal(parsed.base, null);
    assert.equal(parsed.failOn, "high");
    assert.ok(!words.some((w) => w.startsWith("--base")));
});
