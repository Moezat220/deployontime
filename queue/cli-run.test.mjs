// run end to end through the real cli.mjs: output and exit codes, waiting for the only slot, signals, Ctrl-C, bad
// labels and settings, and commands that cannot start.
import { test } from "node:test";
import assert from "node:assert/strict";
import { REFUSED_EXIT } from "./exit-codes.mjs";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
import { ended, pidIn, savePid, settingEnv, track, until } from "./testkit.mjs";
import { cli, journal, NODE, sandbox, slots, start, untilFile } from "./cli.testkit.mjs";

const { takeSlot } = await import("./slots.mjs");
const { alive } = await import("./proctree.mjs");
const { DEFAULTS } = await import("./settings.mjs");

// ---- end to end ----

test("run: passes the job's output and exit code through and writes one journal line", async () => {
    const box = sandbox();
    const result = await cli(box, [
        "run", "--label", "mobile-app: bundle", "--",
        NODE, "-e", "console.log('bundled'); console.error('1 warning'); process.exit(4)",
    ]);
    assert.deepEqual([result.code, result.stdout, result.stderr], [4, "bundled\n", "1 warning\n"]);
    const lines = journal(box);
    assert.equal(lines.length, 1);
    assert.deepEqual(
        [lines[0].outcome, lines[0].exit, lines[0].projectKey, lines[0].kind, lines[0].limitMin, lines[0].priority],
        ["ran", 4, "mobile-app", "build", DEFAULTS.limits.defaultMin, false],
    );
    assert.deepEqual([slots(box), readdirSync(join(box.home, "line"))], [[], []]);
});

test("run: a job that ends by SIGUSR1 exits 128 plus its number and opens no debugger on the way", async () => {
    const box = sandbox();
    const result = await cli(box, ["run", "--label", "shop-api: suite", "--", "/bin/sh", "-c", "kill -USR1 $$"]);
    // The signal number differs by system (30 on macOS, 10 on Linux), so the exit code does too.
    assert.equal(result.code, 128 + osConstants.signals.SIGUSR1);
    assert.equal(result.stderr.includes("Debugger"), false);
});

test("run: a job that ends by a signal Node does not die by exits with 128 plus its number", async () => {
    const result = await cli(sandbox(), ["run", "--label", "shop-api: suite", "--", "/bin/sh", "-c", "kill -PIPE $$"]);
    assert.equal(result.code, 141);
});

test("run: a run limit longer than one timer can hold does not stop the job early", async () => {
    const box = sandbox();
    const result = await cli(box, ["run", "--max-run", "99999", "--label", "shop-api: suite", "--", NODE, "-e", "setTimeout(() => {}, 300)"]);
    assert.equal(result.code, 0);
    assert.equal(journal(box)[0].outcome, "ran");
});

test("run: a job without a label still runs", async () => {
    const box = sandbox();
    assert.equal((await cli(box, ["run", "--", NODE, "-e", "process.exit(0)"])).code, 0);
    assert.equal(journal(box)[0].label, "unnamed");
});

test("run: with the only slot taken, the next job waits, says why, and starts when the slot is free", async () => {
    const box = sandbox({ config: { slots: 1 } }), release = join(box.work, "release");
    const first = start(box, ["run", "--label", "docs-site: build", "--", NODE, "-e", untilFile(release)]);
    await until(() => slots(box)[0]?.pgid);
    const status = await cli(box, ["status"]);
    assert.equal(status.stdout.startsWith('slots: 1 of 1 taken, 0 waiting; 1, set in settings\nrunning "docs-site: build": pid '), true);
    assert.equal(status.stdout.endsWith('gate: shut; no free slot: 1 of 1 taken, by "docs-site: build"\n'), true);
    const second = start(box, ["run", "--label", "shop-api: lint", "--", NODE, "-e", "process.exit(0)"]);
    await until(() => second.seen.stderr.includes("in line"));
    assert.equal((await cli(box, ["status"])).stdout.includes('waiting 1 "shop-api: lint": pid '), true);
    writeFileSync(release, "");
    assert.deepEqual([(await first.done).code, (await second.done).code], [0, 0]);
    assert.equal(second.seen.stderr.startsWith(
        `dotime-queue: in line: position 1, 0 min waited, wait limit ${DEFAULTS.maxWaitMin} min; `
            + `no free slot: 1 of 1 taken, by "docs-site: build"\n`,
    ), true);
    const [build, lint] = ["docs-site: build", "shop-api: lint"].map((label) => journal(box).find((line) => line.label === label));
    assert.equal(Date.parse(lint.startedAt) >= Date.parse(build.endedAt), true);
    assert.deepEqual(Object.keys(lint.waitBy), ["slots"]);
});

test("run: a waiting job starts as soon as the slot is given back, long before its next poll", async () => {
    // With a poll of a minute, the second job could only start this soon on the wake-up.
    const box = sandbox({ config: { slots: 1, pollMs: 60_000 } }), release = join(box.work, "release");
    const first = start(box, ["run", "--label", "docs-site: build", "--", NODE, "-e", untilFile(release)]);
    await until(() => slots(box)[0]?.pgid);
    const second = start(box, ["run", "--label", "shop-api: lint", "--", NODE, "-e", "process.exit(0)"]);
    let ended = null;
    second.done.then((result) => { ended = result; });
    await until(() => second.seen.stderr.includes("in line: position 1"));
    writeFileSync(release, "");
    assert.equal((await first.done).code, 0);
    // A watcher can begin to report a moment after it was opened (FSEvents on macOS) and miss the slot given back, so
    // every tenth round, well apart from the settle time, puts a new entry in the slots folder until the job ends: any
    // change there wakes it, the queue reads only .json entries as slots, and without the wake-up the poll would still
    // take a minute.
    let round = 0;
    await until(() => ended || void (round++ % 10 === 9 && writeFileSync(join(box.home, "slots", `wake-${round}`), "")), 20_000);
    assert.equal(ended.code, 0, ended.stderr);
    const [build, lint] = ["docs-site: build", "shop-api: lint"].map((label) => journal(box).find((line) => line.label === label));
    assert.deepEqual([build.outcome, lint.outcome], ["ran", "ran"]);
    assert.equal(Date.parse(lint.startedAt) >= Date.parse(build.endedAt), true, "the second job started after the first ended");
});

test("run: a caller's environment cannot raise the slot count", async () => {
    const box = sandbox({ config: { slots: 1 } });
    takeSlot(process.pid, "docs-site: build", 1, {}, { slots: join(box.home, "slots"), waitingLine: join(box.home, "line") });
    // One made-up variable per setting, so the check does not depend on guessing a variable name.
    const pushy = { ...box.env, ...settingEnv(DEFAULTS, 999) };
    const result = await cli(box, ["run", "--label", "shop-api: lint", "--max-wait", "0.01", "--", NODE, "-e", "console.log('started')"], { env: pushy });
    assert.deepEqual([result.code, result.stdout], [75, ""]);
    assert.equal(result.stderr.includes('no free slot: 1 of 1 taken, by "docs-site: build"'), true);
    assert.equal((await cli(box, ["status"], { env: pushy })).stdout.startsWith("slots: 1 of 1 taken"), true);
});

test("run: when the queue process is killed, its job is stopped", async () => {
    const box = sandbox(), pidFile = join(box.work, "job.pid");
    const run = start(box, ["run", "--label", "shop-api: integration suite", "--", NODE, "-e", savePid(pidFile)]);
    await until(() => existsSync(pidFile));
    const job = pidIn(pidFile), wrapper = track(slots(box)[0].pgid, { group: true });
    assert.deepEqual([alive(job), alive(wrapper)], [true, true]);
    run.child.kill("SIGKILL");
    assert.equal((await run.done).signal, "SIGKILL");
    // The queue is gone, so the system reaps the wrapper at its own pace, and the job too when the wrapper's KILL of
    // its own group comes before it has reaped the job: until then each is a zombie.
    await until(() => ended(job) && ended(wrapper), 10_000);
    assert.equal((await cli(box, ["status"])).stdout, `slots: 0 of ${DEFAULTS.slots} taken, 0 waiting; ${DEFAULTS.slots}, set in settings\ngate: open\n`);
});

test("run: Ctrl-C before the start removes the job from the line, exit 130", async () => {
    const box = sandbox({ config: { slots: 1 } });
    takeSlot(process.pid, "docs-site: build", 1, {}, { slots: join(box.home, "slots"), waitingLine: join(box.home, "line") });
    const waiter = start(box, ["run", "--label", "shop-api: lint", "--", NODE, "-e", "console.log('started')"]);
    await until(() => waiter.seen.stderr.includes("in line"));
    waiter.child.kill("SIGINT");
    const result = await waiter.done;
    assert.deepEqual([result.code, result.stdout], [130, ""]);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit, line.signal]), [["left", 130, "SIGINT"]]);
    assert.deepEqual(readdirSync(join(box.home, "line")), []);
});

test("run: a signal while running stops the job and is journalled as stopped", async () => {
    const box = sandbox(), pidFile = join(box.work, "job.pid");
    const run = start(box, ["run", "--label", "docs-site: build", "--", NODE, "-e", savePid(pidFile)]);
    await until(() => existsSync(pidFile));
    const job = pidIn(pidFile);
    run.child.kill("SIGTERM");
    const result = await run.done;
    assert.equal(result.code, 1);
    assert.equal(result.stderr, "dotime-queue: stopped: signal SIGTERM, 0 min run, journalled as stopped and not as failed\n");
    // The wrapper exits only once it has reaped the job, so the job is gone and not merely a zombie.
    await until(() => !alive(job), 10_000);
    const [line] = journal(box);
    assert.deepEqual([line.outcome, line.signal, typeof line.stoppedAt, slots(box)], ["stopped", "SIGTERM", "string", []]);
});

test("run: a setting that does not fit is reported once and replaced by its default", async () => {
    const box = sandbox({ config: { limits: { defaultMin: 0 }, idle: { serverIdleMin: -5 } } });
    const result = await cli(box, ["run", "--label", "docs-site: build", "--", NODE, "-e", "process.exit(0)"]);
    assert.equal(result.code, 0);
    const kept = (name, value, fallback) => `dotime-queue: setting ignored: ${name} is ${value}, needs a number above 0, default ${fallback} kept\n`;
    assert.equal(result.stderr, kept("limits.defaultMin", 0, DEFAULTS.limits.defaultMin) + kept("idle.serverIdleMin", -5, DEFAULTS.idle.serverIdleMin));
    assert.equal(journal(box)[0].limitMin, DEFAULTS.limits.defaultMin);
});

test("run: a --label with a control character or over 200 characters exits 2 and writes no journal line", async () => {
    const box = sandbox();
    for (const label of ["shop: \u001b[2Jtests", `shop: ${"x".repeat(195)}`]) {
        const ran = await cli(box, ["run", "--label", label, "--", NODE, "-e", "process.exit(0)"]);
        assert.equal(ran.code, 2, ran.stderr);
        assert.match(ran.stderr, /^dotime-queue: --label (must not contain|is 201 characters long)/);
        assert.equal(ran.stderr.includes("\u001b"), false);
    }
    assert.deepEqual(journal(box), []);
});

test("run: a command that does not exist ends with exit 127", async () => {
    const box = sandbox();
    const result = await cli(box, ["run", "--label", "docs-site: build", "--", "dotime-command-that-is-not-installed"]);
    assert.equal(result.code, 127);
    assert.equal(result.stderr.startsWith("dotime-queue: start failed: exit 127, "), true);
});

test("run: a command that cannot start is journalled as could-not-start and never counts as a failed check", async () => {
    const box = sandbox(), args = ["run", "--label", "docs-site: unit tests", "--", "dotime-command-that-is-not-installed"];
    for (const attempt of [1, 2, 3]) assert.equal((await cli(box, args)).code, 127, `attempt ${attempt}`);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit]), [["could-not-start", 127], ["could-not-start", 127], ["could-not-start", 127]]);
    assert.equal((await cli(box, ["run", "--label", "docs-site: unit tests", "--", NODE, "-e", "process.exit(0)"])).code, 0);
    assert.equal((await cli(box, ["history", "--days", "1"])).stdout.includes("all projects: jobs 4, failed 0,"), true);
});

test("run: a job that leaves a background process behind ends at once and is journalled as ran", async () => {
    const box = sandbox(), began = Date.now();
    const { child } = start(box, ["run", "--label", "docs-site: build", "--", "sh", "-c", "(sleep 3 &); exit 0"]);
    const code = await new Promise((resolve) => child.on("exit", resolve));
    assert.equal(code, 0);
    assert.equal(Date.now() - began < 2000, true, `${Date.now() - began} ms`);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit]), [["ran", 0]]);
});

test("run: a corrected command is not refused for a failure of the command before it", async () => {
    const box = sandbox(), label = ["--label", "shop-api: unit tests"];
    assert.equal((await cli(box, ["run", ...label, "--", NODE, "-e", "process.exit(4)", "wrong-argument"])).code, 4);
    for (const attempt of [1, 2]) assert.equal((await cli(box, ["run", ...label, "--", NODE, "-e", "process.exit(4)"])).code, 4, `attempt ${attempt}`);
    assert.equal((await cli(box, ["run", ...label, "--", NODE, "-e", "process.exit(4)"])).code, REFUSED_EXIT);
});

test("run: a job that exits 127 by itself still counts as a failed run", async () => {
    const box = sandbox();
    assert.equal((await cli(box, ["run", "--label", "docs-site: unit tests", "--", NODE, "-e", "process.exit(127)"])).code, 127);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.exit]), [["ran", 127]]);
});

test("run: a check that failed twice runs again once its command changes", async () => {
    const box = sandbox(), label = ["--label", "shop-api: unit tests"];
    for (const attempt of [1, 2]) assert.equal((await cli(box, ["run", ...label, "--", NODE, "-e", "process.exit(4)"])).code, 4, `attempt ${attempt}`);
    assert.equal((await cli(box, ["run", ...label, "--", NODE, "-e", "process.exit(4)"])).code, REFUSED_EXIT);
    const changed = await cli(box, ["run", ...label, "--", NODE, "-e", "process.exit(0)"]);
    assert.deepEqual([changed.code, changed.stderr], [0, ""]);
});
