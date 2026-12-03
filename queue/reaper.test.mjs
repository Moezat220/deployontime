// reap() and idle dev servers, on made-up process tables: which group is the server's own, when an idle one is
// stopped, and when it is only reported or left alone. Real signals go only to processes that this file starts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { HOUR, MB, MINUTE, NOW, pass, SETTINGS } from "./reaper.testkit.mjs";

const { groupRows, serverOnly, shortCommand } = await import("./reaper.mjs");

const SERVER = "node /srv/shop-api/node_modules/.bin/next dev -p 4100";
const serverGroup = (cpu, fields = {}) => [
    { pid: 2400, ppid: 1, pgid: 2400, age: 95 * MINUTE, cpu, pcpu: 0.2, rss: 256 * MB, cmd: SERVER, ...fields },
    {
        pid: 2401, ppid: 2400, pgid: 2400, age: 94 * MINUTE, cpu: 0, pcpu: 0, rss: 128 * MB,
        cmd: "node /srv/shop-api/node_modules/next/dist/server/lib/start-server.js",
    },
];
const SAMPLE_AGE = SETTINGS.idle.serverIdleMin + 2;
const sampledBefore = (cpu, minutesAgo = SAMPLE_AGE) => ({ samples: { 2400: [{ t: NOW - minutesAgo * MINUTE, cpu }] } });

test("groupRows: collects rows under their process group", () => {
    const groups = groupRows([...serverGroup(1), { pid: 2500, ppid: 1, pgid: 2500, cmd: "sleep 60" }]);
    assert.deepEqual([...groups].map(([pgid, rows]) => [pgid, rows.map((r) => r.pid)]), [[2400, [2400, 2401]], [2500, [2500]]]);
});

test("groupRows: time grows in step with the rows, also when one group holds them all", () => {
    const rows = Array.from({ length: 50_000 }, (_, i) => ({ pid: 10_000 + i, ppid: 1, pgid: 4200, cmd: "node worker.js" }));
    const began = performance.now(), groups = groupRows(rows);
    assert.equal(groups.get(4200).length, 50_000);
    assert.ok(performance.now() - began < 1500, "50000 rows took too long");
});

test("shortCommand: program name and first argument without their folders", () => {
    assert.equal(shortCommand(SERVER), "node next");
    assert.equal(shortCommand("/opt/tools/bin/python3 -m http.server"), "python3 -m");
    assert.equal(shortCommand("  pnpm   run   dev "), "pnpm run");
    assert.equal(shortCommand("nodemon"), "nodemon");
    assert.equal(shortCommand(""), "");
});

test("reap: stops a dev-server group that stayed idle for the window and says so", async () => {
    const early = await pass(serverGroup(300), {}, { now: NOW - SAMPLE_AGE * MINUTE });
    assert.deepEqual([early.stops, early.notices, early.state.samples[2400].length], [[], [], 1]);
    const late = await pass(serverGroup(302), early.state);
    assert.deepEqual(late.stops, [[2400, 2]]);
    assert.deepEqual(late.stopped, [`node next (process group 2400, 2.0 s of CPU in ${SAMPLE_AGE} min, 384 MB of memory)`]);
    assert.equal(late.lines[0], `stopped after idling: ${late.stopped[0]}`);
    assert.deepEqual(late.notices, [["dotime: dev servers stopped", late.stopped[0]]]);
    assert.deepEqual(late.state.samples, {});
});

test("serverOnly: a group is the server's own when it holds only the server, its children and launchers above it", () => {
    const row = (pid, ppid, cmd) => ({ pid, ppid, pgid: 3000, cmd });
    const vite = row(3002, 3001, "node /srv/docs-site/node_modules/.bin/vite");
    assert.equal(serverOnly([row(3000, 1, "npm run dev"), row(3001, 3000, "sh -c vite"), vite, row(3003, 3002, "esbuild --service")], vite), true);
    assert.equal(serverOnly([row(3000, 1, "node /opt/tools/agent.js --task docs"), row(3001, 3000, "sh -c vite"), vite], vite), false);
    assert.equal(serverOnly([row(3001, 1, "sh -c vite"), vite, row(3004, 3001, "make watch-css")], vite), false);
    assert.equal(serverOnly([row(3001, 1, "make -C /srv/npm watch-all"), vite], vite), false, "a folder named npm does not make a launcher");
    assert.equal(serverOnly([row(3000, 1, "node /opt/tools/lib/pnpm/bin/pnpm.cjs dev"), row(3001, 3000, "sh -c vite"), vite], vite), true);
});

test("reap: a launcher that names the server is not taken for it, so its other program is never stopped", async () => {
    const both = [
        { pid: 2400, ppid: 1, pgid: 2400, age: 95 * MINUTE, cpu: 1, pcpu: 0, rss: 4 * MB, cmd: "sh -c vite & make watch-css" },
        { pid: 2401, ppid: 2400, pgid: 2400, age: 95 * MINUTE, cpu: 300, pcpu: 0, rss: 128 * MB, cmd: "node /srv/docs-site/node_modules/.bin/vite" },
        { pid: 2402, ppid: 2400, pgid: 2400, age: 95 * MINUTE, cpu: 1, pcpu: 0, rss: 16 * MB, cmd: "make watch-css" },
    ];
    const run = await pass(both.map((p, i) => (i === 1 ? { ...p, cpu: 302 } : p)), sampledBefore(302));
    assert.deepEqual(run.stops, []);
    assert.ok(run.lines.some((l) => l.includes("shares its group with another program")), "the vite process is the server, the launcher is not");
});

test("reap: launchers of other shapes are never taken for the server either", async () => {
    const group = (top, extra) => [
        { pid: 2400, ppid: 1, pgid: 2400, age: 95 * MINUTE, cpu: 1, pcpu: 0, rss: 4 * MB, cmd: top },
        { pid: 2401, ppid: 2400, pgid: 2400, age: 95 * MINUTE, cpu: 302, pcpu: 0, rss: 128 * MB, cmd: "node /srv/docs-site/node_modules/.bin/vite" },
        ...(extra ? [{ pid: 2402, ppid: 2400, pgid: 2400, age: 95 * MINUTE, cpu: 1, pcpu: 0, rss: 16 * MB, cmd: extra }] : []),
    ];
    for (const top of [
        "sh -ec vite & make watch-css",
        "bash -lc vite & make watch-css",
        "/usr/bin/env bash -c vite & make watch-css",
        "node /srv/docs-site/node_modules/.bin/concurrently vite make watch-css",
    ]) {
        const run = await pass(group(top, "make watch-css"), sampledBefore(302));
        assert.deepEqual(run.stops, [], `${top}: the other program must keep running`);
        assert.ok(run.lines.some((l) => l.includes("shares its group with another program")), top);
    }
    const alone = await pass(group("bash -lc vite"), sampledBefore(302));
    assert.deepEqual(alone.stops, [[2400, 2]], "a launcher that holds only the server is part of the server's group");
});

test("reap: an idle dev server that shares its group with another program is reported, not stopped", async () => {
    const shared = [
        ...serverGroup(302),
        {
            pid: 2399, ppid: 1, pgid: 2400, age: 95 * MINUTE, cpu: 0, pcpu: 0, rss: 64 * MB,
            cmd: "node /opt/tools/agent.js --task docs",
        },
    ];
    shared[0] = { ...shared[0], ppid: 2399 };
    const run = await pass(shared, sampledBefore(300));
    assert.deepEqual([run.stops, run.notices], [[], []]);
    assert.ok(run.lines.some((l) => l.includes("shares its group with another program: left running")));
});

test("reap: leaves a server alone while it is busy, new, or protected", async () => {
    const idle = serverGroup(302), state = sampledBefore(300);
    const cases = {
        "busy": [serverGroup(390), {}],
        "started a few minutes ago": [serverGroup(302, { age: 9 * MINUTE }).slice(0, 1), {}],
        "holds a slot by pid": [idle, { holders: [{ pid: 2401, label: "shop-api: e2e" }] }],
        "holds a slot by group": [idle, { holders: [{ pid: 77, pgid: 2400, label: "shop-api: e2e" }] }],
        "matches the keep pattern": [serverGroup(302, { cmd: "/Applications/Studio.app/Contents/Helpers/node next dev" }), {}],
        "is the reaper's own group": [idle, { myPgid: 2400 }],
        "runs a one-shot test in the group": [
            [
                ...idle,
                { pid: 2402, ppid: 2400, pgid: 2400, age: MINUTE, cpu: 0, pcpu: 0, rss: MB, cmd: "npx playwright test" },
            ],
            {},
        ],
    };
    for (const [name, [rows, options]] of Object.entries(cases)) assert.deepEqual((await pass(rows, state, options)).stops, [], name);
    assert.equal((await pass(idle, state)).stops.length, 1);
});

test("reap: a custom keep pattern replaces the default one", async () => {
    const keeping = (keepPattern) => ({ ...SETTINGS, reaper: { ...SETTINGS.reaper, keepPattern } });
    assert.deepEqual((await pass(serverGroup(302), sampledBefore(300), { settings: keeping("start-server\\.js$") })).stops, []);
    const inApps = serverGroup(302, { cmd: "/Applications/Studio.app/Contents/Helpers/node next dev" });
    assert.equal((await pass(inApps, sampledBefore(300), { settings: keeping("^preview-only ") })).stops.length, 1);
});

test("reap: a dry run lists the servers and stops nothing", async () => {
    const dry = await pass(serverGroup(302), sampledBefore(300), { dry: true });
    assert.deepEqual([dry.stops, dry.notices], [[], []]);
    assert.deepEqual(dry.lines, [
        "server group 2400: node next, 95 min old, 302 s of CPU so far, state idle",
        `dry run, would stop after idling: node next (process group 2400, 2.0 s of CPU in ${SAMPLE_AGE} min, 384 MB of memory)`,
    ]);
});

test("reap: samples of vanished groups are dropped, and a calm run says so", async () => {
    const calm = await pass(
        serverGroup(302),
        { samples: { 2400: [{ t: NOW - 5 * MINUTE, cpu: 301 }], 8800: [{ t: NOW - 5 * MINUTE, cpu: 4 }] } },
        { load: 1.25, swapPct: 3.4 },
    );
    assert.deepEqual(Object.keys(calm.state.samples), ["2400"]);
    assert.deepEqual(calm.lines, ["quiet: dev-server groups under watch 1, 3% of swap in use, load 1.3"]);
});

test("reap: a longer idle window still stops the server once it has passed", async () => {
    const settings = { ...SETTINGS, idle: { ...SETTINGS.idle, serverIdleMin: 60 } };
    let state = {}, stoppedAt = [];
    for (let minute = -75; minute <= 0 && !stoppedAt.length; minute += 5) {
        const run = await pass(serverGroup(302, { age: 4 * HOUR }), state, { settings, now: NOW + minute * MINUTE });
        state = run.state;
        if (run.stops.length) stoppedAt.push(minute);
    }
    assert.deepEqual(stoppedAt, [-15]);
});

test("reap: an idle server whose stop was refused is reported as a failed stop, not as stopped", async () => {
    const early = await pass(serverGroup(300), {}, { now: NOW - SAMPLE_AGE * MINUTE });
    const refused = async () => ({ stopped: false, why: "TERM refused (EPERM)" });
    const late = await pass(serverGroup(302), early.state, { stop: refused });
    const text = `stop failed: idle dev server node next (process group 2400, 2.0 s of CPU in ${SAMPLE_AGE} min, 384 MB of memory), TERM refused (EPERM)`;
    assert.deepEqual(late.stopped, []);
    assert.deepEqual(late.lines, [text]);
    assert.equal(late.state.samples[2400].length, 2, "the server stays under watch");
    assert.deepEqual(late.notices, [["dotime: dev server stop failed", text]]);
    // One notice per group within the hour, and the next after it.
    const again = await pass(serverGroup(303), late.state, { stop: refused, now: NOW + 30 * MINUTE });
    assert.deepEqual([again.lines.length, again.notices], [1, []]);
    const later = await pass(serverGroup(304), again.state, { stop: refused, now: NOW + 61 * MINUTE });
    assert.equal(later.notices.length, 1);
    // A group that is gone is forgotten.
    assert.deepEqual((await pass([], later.state)).state.stopFailedTold, {});
});
