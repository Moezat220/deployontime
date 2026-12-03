// runCommand with a made-up health reading: the wait limit, a high load with an idle or busy CPU, and the shared
// reading with its saved CPU times.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fakeClock, journal, makeDeps, NODE, sandbox } from "./run.testkit.mjs";

const { runCommand } = await import("./run.mjs");
const { cmdStatus, runDeps } = await import("./cli.mjs");
const { readHealth } = await import("./health.mjs");
const { DEFAULTS } = await import("./settings.mjs");

// ---- runCommand, with a made-up reading or a clock moved by hand ----

test("run: when the wait limit runs out, exit 75 names each health reading that kept the gate shut", async () => {
    const box = sandbox({ health: { loadPerCore: 2, minFreeDiskGB: 12 } }), clock = fakeClock();
    const reading = { load: 50, cores: 4, freePct: 70, diskGB: 0, battery: null };
    const d = makeDeps(box, { now: clock.now, sleep: clock.sleep, readHealth: () => reading, spawn: assert.fail });
    const code = await runCommand(["run", "--label", "docs-site: build", "--max-wait", "0.01", "--", NODE, "-e", "console.log('started')"], box.ctx, d.deps);
    assert.equal(code, 75);
    const why = "load too high: 50.0 now, 8.0 allowed; disk too low: 0.0 GB free, 12 GB needed";
    const hint = "; hint: the job starts once there is more free disk; to start with less, lower health.minFreeDiskGB in "
        + box.ctx.files.config;
    assert.equal(d.said.includes(`in line: position 1, 0 min waited, wait limit 0.01 min; ${why}${hint}`), true);
    assert.equal(d.said.at(-1), `gave up: exit 75, position 1, 0 min waited; ${why}; hint: --max-wait 0 waits without limit`);
    const [line] = journal(box);
    assert.deepEqual([line.outcome, line.exit, Object.keys(line.waitBy).sort(), line.startedAt], ["gave-up", 75, ["disk", "load"], null]);
    assert.deepEqual(readdirSync(join(box.home, "line")), []);
    const printed = [];
    assert.equal(cmdStatus(box.ctx, { readHealth: () => reading, print: (text) => printed.push(text) }), 0);
    assert.equal(`${printed.join("\n")}\n`, `slots: 0 of ${DEFAULTS.slots} taken, 0 waiting; ${DEFAULTS.slots}, set in settings\ngate: shut; ${why}\n`);
});

test("run and status: a high load with an idle CPU starts the job, with a busy CPU it waits, both judged alike", async () => {
    const box = sandbox({ health: { loadPerCore: 2 } });
    const calmed = { load: 14.8, cores: 4, busyCpuPct: 12, freePct: 70, diskGB: 100, battery: null };
    const status = (reading) => {
        const printed = [], asked = [];
        cmdStatus(box.ctx, { readHealth: (options) => { asked.push(options); return reading; }, print: (text) => printed.push(text) });
        assert.deepEqual(asked, [{ limits: box.ctx.settings.health, cpuSince: null }], "status takes the reading with the gate limits");
        return printed.at(-1);
    };
    const start = fakeClock(), d = makeDeps(box, { now: start.now, sleep: start.sleep, readHealth: () => calmed });
    assert.equal(await runCommand(["run", "--label", "docs-site: build", "--max-wait", "0.01", "--", NODE, "-e", "process.exit(0)"], box.ctx, d.deps), 0);
    assert.equal(status(calmed), "gate: open");
    const busy = { ...calmed, busyCpuPct: 97 }, clock = fakeClock();
    const held = makeDeps(box, { now: clock.now, sleep: clock.sleep, readHealth: () => busy, spawn: assert.fail });
    const code = await runCommand(["run", "--label", "docs-site: build", "--max-wait", "0.01", "--", NODE, "-e", "process.exit(0)"], box.ctx, held.deps);
    const why = "load too high: 14.8 now, 8.0 allowed; CPU 97% busy now";
    assert.deepEqual([code, held.said.at(-1)], [75, `gave up: exit 75, position 1, 0 min waited; ${why}; hint: --max-wait 0 waits without limit`]);
    assert.equal(status(busy), `gate: shut; ${why}`);
});

test("run: the shared reading the cli hands to run is taken with the gate limits, so an idle CPU lets a job start", async () => {
    const box = sandbox({ health: { loadPerCore: 2 } }), clock = fakeClock(), asked = [];
    // One core, a quarter busy, on a CPU clock that moves only while the reading waits.
    let cpuMs = 0;
    const probes = {
        load: () => ({ load: 14.8, cores: 4 }), memory: () => 70, disk: () => 100, battery: () => null,
        cpuTimes: () => ({ at: cpuMs, cpus: [{ times: { user: cpuMs / 4, nice: 0, sys: 0, idle: (cpuMs * 3) / 4, irq: 0 } }] }),
        wait: (ms) => { cpuMs += ms; },
    };
    const read = (options) => { asked.push(options); return readHealth({ ...options, probes }); };
    const { readHealth: shared } = runDeps(box.ctx, read);
    const d = makeDeps(box, { now: clock.now, sleep: clock.sleep, readHealth: shared });
    const code = await runCommand(["run", "--label", "docs-site: build", "--max-wait", "0.01", "--", NODE, "-e", "process.exit(0)"], box.ctx, d.deps);
    assert.deepEqual(asked.map((options) => options.limits), [box.ctx.settings.health], "run reads the health with the gate limits");
    assert.deepEqual([code, d.said.filter((text) => text.startsWith("gave up"))], [0, []]);
    assert.equal(JSON.parse(readFileSync(box.ctx.files.healthCache, "utf8")).reading.busyCpuPct, 25);
});

test("status: measures the CPU against the CPU times saved with the shared reading, and leaves the file as it was", () => {
    const box = sandbox();
    const cpuTimes = { at: 40_000, cpus: [{ times: { user: 100, nice: 0, sys: 50, idle: 850, irq: 0 } }] };
    const saved = JSON.stringify({ at: 40_000, reading: { load: 1, cores: 4, freePct: 70, diskGB: 100, battery: null }, cpuTimes });
    writeFileSync(box.ctx.files.healthCache, saved);
    const asked = [];
    const reading = { load: 1, cores: 4, busyCpuPct: null, freePct: 70, diskGB: 100, battery: null };
    cmdStatus(box.ctx, { readHealth: (options) => { asked.push(options); return reading; }, print: () => {} });
    assert.deepEqual(asked, [{ limits: box.ctx.settings.health, cpuSince: cpuTimes }]);
    assert.equal(readFileSync(box.ctx.files.healthCache, "utf8"), saved);
});

test("run: the journal line stores the fingerprint as fp, the name older copies of the queue read", async () => {
    const box = sandbox(), d = makeDeps(box);
    const args = ["run", "--label", "docs-site: build", "--", NODE, "-e", "process.exit(0)"];
    assert.equal(await runCommand(args, box.ctx, d.deps), 0);
    const [line] = journal(box);
    assert.deepEqual([typeof line.fp, /^[0-9a-f]+$/.test(line.fp), "fingerprint" in line], ["string", true, false]);
});
