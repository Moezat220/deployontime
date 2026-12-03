// Nested runs end to end: a job that runs the queue again, the places per job, and markers that are copied or
// stale. Kept in one file, as "20 nested runs side by side" and the others are timing-sensitive.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { FOREVER, track, until } from "./testkit.mjs";
import { CLI, cli, J, journal, NODE, sandbox, slots, start, untilFile } from "./cli.testkit.mjs";

const { takeSlot } = await import("./slots.mjs");

// ---- nested runs ----

/** The words that run the queue again from inside a job. */
const innerRun = (label, ...cmd) => [NODE, CLI, "run", "--label", label, "--max-wait", "0.05", "--", ...cmd];
const nestedNotes = (box) => {
    try { return readdirSync(join(box.home, "nested")); } catch { return []; }
};

test("run: a job that runs the queue again gets its inner run started at once, also with the only slot taken", async () => {
    const box = sandbox({ config: { slots: 1 } });
    const inner = innerRun("docs-site: unit tests", NODE, "-e", "process.exit(0)");
    const outer = await cli(box, ["run", "--label", "docs-site: test suite", "--max-wait", "0.05", "--", ...inner]);
    assert.equal(outer.code, 0, outer.stderr);
    assert.equal(outer.stderr.includes("gave up"), false);
    assert.match(outer.stderr, /^dotime-queue: nested: inside "docs-site: test suite", pid \d+; starts at once: no slot, no place in line, no health gate\n$/);
    const lines = journal(box).map((line) => [line.label, line.outcome, line.exit, line.nested ?? false]);
    assert.deepEqual(lines, [["docs-site: unit tests", "ran", 0, true], ["docs-site: test suite", "ran", 0, false]]);
    assert.deepEqual([slots(box), nestedNotes(box)], [[], []]);
});

test("status: a nested run shows under its outer job while it runs, and the slot count stays at the outer job", async () => {
    const box = sandbox({ config: { slots: 1 } }), release = join(box.work, "release");
    const outer = start(box, ["run", "--label", "docs-site: test suite", "--", ...innerRun("docs-site: unit tests", NODE, "-e", untilFile(release))]);
    await until(() => nestedNotes(box).length === 1);
    // The note is written before the nested run takes its place, so wait until status shows it running.
    let shown = [];
    for (const end = Date.now() + 10_000; Date.now() < end;) {
        shown = (await cli(box, ["status"])).stdout.split("\n");
        if (!shown[2]?.includes("waiting for a nested place")) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(shown[0], "slots: 1 of 1 taken, 0 waiting; 1, set in settings");
    assert.equal(shown[1].startsWith('running "docs-site: test suite": pid '), true, shown[1]);
    assert.match(shown[2], /^ {2}nested "docs-site: unit tests": pid \d+, 0 min so far, no slot of its own$/);
    assert.equal(shown[3], 'gate: shut; no free slot: 1 of 1 taken, by "docs-site: test suite"');
    writeFileSync(release, "");
    assert.equal((await outer.done).code, 0);
    assert.deepEqual(nestedNotes(box), []);
});

test("run: a copied, stale or malformed marker is ignored and the run queues as usual", async () => {
    const box = sandbox({ config: { slots: 1 } });
    // The slot is held by a process that is not an ancestor of the runs below.
    const other = track(spawn(NODE, ["-e", FOREVER], { stdio: "ignore" }));
    takeSlot(other.pid, "shop-api: e2e", 1, {}, { slots: join(box.home, "slots"), waitingLine: join(box.home, "line") });
    for (const marker of ["slot-0", "slot-1", "../slots/slot-0"]) {
        const env = { ...box.env, DOTIME_JOB: marker };
        const result = await cli(box, ["run", "--label", "docs-site: lint", "--max-wait", "0.01", "--", NODE, "-e", "console.log('started')"], { env });
        assert.deepEqual([result.code, result.stdout], [75, ""], marker);
        assert.equal(result.stderr.includes('no free slot: 1 of 1 taken, by "shop-api: e2e"'), true, marker);
        assert.equal(result.stderr.includes("nested"), false, marker);
    }
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.nested ?? false]), [["gave-up", false], ["gave-up", false], ["gave-up", false]]);
    other.kill("SIGKILL");
});

const places = (box) => {
    try { return readdirSync(join(box.home, "places")); } catch { return []; }
};
/** A job script that saves the markers it was given in file, as "<DOTIME_JOB> <DOTIME_PARENT>", and then, when next
 *  is given, runs those words and exits the way they did. */
const saveMarker = (file, next = null) => `const e = process.env; require("node:fs").writeFileSync(${J(file)}, e.DOTIME_JOB + " " + e.DOTIME_PARENT); `
    + (next ? `const r = require("node:child_process").spawnSync(${J(next[0])}, ${J(next.slice(1))}, { stdio: "inherit" }); process.exit(r.status ?? 1);` : "");

test("run: one job that starts 20 nested runs side by side never has more than nestedPerJob of them running", async () => {
    const box = sandbox({ config: { slots: 1, nestedPerJob: 2 } }), times = join(box.work, "times");
    mkdirSync(times);
    // Each shard, once started, holds its place on what it can see in the files, never on a clock. It holds until all
    // 20 runs have come in (each has a note in the nested folder from the moment it arrives, and a shard that ended
    // has its end file), so the rest wait for a place. And it holds until another shard runs beside it (a start file
    // with no end file) or every other shard has ended, so however slowly a machine brings the runs up or starts
    // them, two shards always run at once. A shard still holding after 120 s writes what it saw to a stuck file and
    // ends, so a run that never comes in fails the test with that message instead of hanging it.
    const shard = (i) => `const fs = require("node:fs"), dir = ${J(times)}, notes = ${J(join(box.home, "nested"))}; `
        + `fs.writeFileSync(dir + "/${i}.start", String(Date.now())); `
        + `const count = (folder, re) => fs.readdirSync(folder).filter((name) => re.test(name)).length; `
        + `const arrived = () => count(notes, /^nested-\\d+\\.json$/) + count(dir, /\\.end$/); `
        + `const has = (name) => fs.existsSync(dir + "/" + name), others = [...Array(20).keys()].filter((n) => n !== ${i}); `
        + `const beside = () => others.some((n) => has(n + ".start") && !has(n + ".end")); `
        + `const restEnded = () => others.every((n) => has(n + ".end")); `
        + `const guard = Date.now() + 120000; `
        + `const t = setInterval(() => { if (Date.now() > guard) { `
        + `fs.writeFileSync(dir + "/${i}.stuck", "shard ${i} held 120 s: " + arrived() + " of 20 runs came in, " `
        + `+ (beside() ? "one" : "none") + " ran beside it"); process.exit(1); } `
        + `if (arrived() < 20 || !(beside() || restEnded())) return; clearInterval(t); `
        + `setTimeout(() => fs.writeFileSync(dir + "/${i}.end", String(Date.now())), 250); }, 20);`;
    const words = Array.from({ length: 20 }, (_, i) => [CLI, "run", "--label", `docs-site: shard ${i}`, "--max-wait", "0", "--", NODE, "-e", shard(i)]);
    const fanOut = `const { spawn } = require("node:child_process"); const all = ${J(words)}; `
        + `Promise.all(all.map((words) => new Promise((done) => spawn(${J(NODE)}, words, { stdio: "ignore" }).on("exit", done))))`
        + `.then((codes) => { console.log(JSON.stringify(codes)); process.exit(codes.every((c) => c === 0) ? 0 : 1); });`;
    const outer = await cli(box, ["run", "--label", "docs-site: test suite", "--", NODE, "-e", fanOut]);
    const stuck = readdirSync(times).filter((name) => name.endsWith(".stuck")).map((name) => readFileSync(join(times, name), "utf8"));
    assert.deepEqual(stuck, [], "no shard held its place until the 120 s guard");
    assert.equal(outer.code, 0, outer.stderr);
    assert.deepEqual(JSON.parse(outer.stdout), Array(20).fill(0), "all 20 finished with exit 0");
    const events = [];
    for (let i = 0; i < 20; i++) {
        events.push([Number(readFileSync(join(times, `${i}.start`), "utf8")), 1], [Number(readFileSync(join(times, `${i}.end`), "utf8")), -1]);
    }
    let running = 0, most = 0;
    for (const [, step] of events.sort((a, b) => a[0] - b[0] || a[1] - b[1])) most = Math.max(most, running += step);
    assert.equal(most, 2, "at most 2 ran at once, and the places were used");
    const lines = journal(box);
    assert.deepEqual([lines.length, lines.filter((line) => line.nested && line.outcome === "ran" && line.exit === 0).length], [21, 20]);
    assert.equal(lines.filter((line) => "nested" in line.waitBy).length >= 9, true, "the waits for a place are journalled");
    assert.deepEqual([slots(box), nestedNotes(box), places(box)], [[], [], []]);
});

test("run: a nested run whose parent ends while it waits for a place waits for a slot like any run, and shows in the line", async () => {
    const box = sandbox({ config: { slots: 1, nestedPerJob: 1 } }), f = (name) => join(box.work, name);
    const stamp = (name) => `require("node:fs").writeFileSync(${J(f(name))}, String(Date.now()));`;
    const shardA = [CLI, "run", "--label", "docs-site: shard a", "--max-wait", "0.5", "--", NODE, "-e", `${stamp("a.start")} ${untilFile(f("a.release"))}`];
    const shardB = [CLI, "run", "--label", "docs-site: shard b", "--max-wait", "0.5", "--", NODE, "-e", stamp("b.start")];
    // The outer job starts shard a, then shard b once a runs, and ends once b waits and the test says so. What shard b
    // says goes to a file, so the test can see when it has looked at the slots.
    const fanOut = `const { spawn } = require("node:child_process"), fs = require("node:fs"); let b = false; `
        + `const go = (words, err = "ignore") => spawn(${J(NODE)}, words, { stdio: ["ignore", "ignore", err] }); go(${J(shardA)}); `
        + `const t = setInterval(() => { if (!fs.existsSync(${J(f("a.start"))})) return; `
        + `if (!b) { b = true; go(${J(shardB)}, fs.openSync(${J(f("b.err"))}, "a")); } `
        + `if (fs.readdirSync(${J(join(box.home, "nested"))}).length >= 2 && fs.existsSync(${J(f("outer.release"))})) process.exit(0); }, 20);`;
    const outer = start(box, ["run", "--label", "docs-site: test suite", "--", NODE, "-e", fanOut]);
    await until(() => slots(box).length === 1);
    const nextJob = `${stamp("next.start")} const fs = require("node:fs"); `
        + `const t = setInterval(() => { if (fs.existsSync(${J(f("next.release"))})) { clearInterval(t); ${stamp("next.end")} } }, 20);`;
    const next = start(box, ["run", "--label", "shop-api: e2e", "--max-wait", "0.5", "--", NODE, "-e", nextJob]);
    await until(() => readdirSync(join(box.home, "line")).length === 1 && nestedNotes(box).length === 2);
    // Shard b's note is written before its first look at the places, so the note alone does not show that it waited.
    // It says its place in line just before it naps, and that nap is booked to nested when it ends: only then does the
    // parent end.
    const sawPlaceTaken = /^dotime-queue: in line for a nested place: position 1, .*; no free nested place: 1 of 1 taken under "docs-site: test suite"/m;
    await until(() => existsSync(f("b.err")) && sawPlaceTaken.test(readFileSync(f("b.err"), "utf8")));
    writeFileSync(f("outer.release"), "");
    assert.equal((await outer.done).code, 0);
    await until(() => existsSync(f("next.start")));
    writeFileSync(f("a.release"), "");
    await until(() => journal(box).some((line) => line.label === "docs-site: shard a"));
    const waitingB = 'waiting 1 "docs-site: shard b": pid ';
    await until(async () => (await cli(box, ["status"])).stdout.includes(waitingB));
    // Its ticket is in the line before it first looks at the slots. Only once it has seen the slot taken by the next
    // job is that wait booked to the slots, so the next job is not let go before then.
    const sawSlotTaken = /^dotime-queue: in line: position 1, .*; no free slot: 1 of 1 taken, by "shop-api: e2e"$/m;
    await until(() => existsSync(f("b.err")) && sawSlotTaken.test(readFileSync(f("b.err"), "utf8")));
    assert.equal(existsSync(f("b.start")), false, "shard b does not run beside the job that holds the slot");
    writeFileSync(f("next.release"), "");
    assert.equal((await next.done).code, 0);
    await until(() => journal(box).some((line) => line.label === "docs-site: shard b"));
    assert.equal(Number(readFileSync(f("b.start"), "utf8")) >= Number(readFileSync(f("next.end"), "utf8")), true);
    const b = journal(box).find((line) => line.label === "docs-site: shard b");
    assert.deepEqual([b.outcome, b.exit, b.nested ?? false, "nested" in b.waitBy, "slots" in b.waitBy], ["ran", 0, false, true, true]);
    // The run writes its journal line just before it frees its slot, so the slot can still be listed for a moment.
    await until(() => slots(box).length === 0 && nestedNotes(box).length === 0 && places(box).length === 0);
    assert.deepEqual([slots(box), nestedNotes(box), places(box)], [[], [], []]);
});

test("run: three levels of nesting finish with nestedPerJob 1 and one slot, each level the parent of the next", async () => {
    const box = sandbox({ config: { slots: 1, nestedPerJob: 1 } }), seen = [0, 1, 2, 3].map((n) => join(box.work, `marker-${n}`));
    const level3 = innerRun("docs-site: level 3", NODE, "-e", saveMarker(seen[3]));
    const level2 = innerRun("docs-site: level 2", NODE, "-e", saveMarker(seen[2], level3));
    const level1 = innerRun("docs-site: level 1", NODE, "-e", saveMarker(seen[1], level2));
    const outer = await cli(box, ["run", "--label", "docs-site: test suite", "--max-wait", "0.05", "--", NODE, "-e", saveMarker(seen[0], level1)]);
    assert.equal(outer.code, 0, outer.stderr);
    assert.equal(outer.stderr.includes("gave up"), false);
    const markers = seen.map((file) => readFileSync(file, "utf8").split(" "));
    assert.deepEqual(markers.map(([slot]) => slot), ["slot-0", "slot-0", "slot-0", "slot-0"], "every level names the outer slot, as older copies read it");
    assert.equal(markers[0][1], "slot-0");
    for (const n of [1, 2, 3]) assert.match(markers[n][1], /^nested-\d+$/, `level ${n} is handed its own parent's marker`);
    assert.equal(new Set(markers.map(([, parent]) => parent)).size, 4, "each level names a different parent");
    const lines = journal(box).map((line) => [line.label, line.outcome, line.exit, line.nested ?? false]);
    assert.deepEqual(lines, [
        ["docs-site: level 3", "ran", 0, true], ["docs-site: level 2", "ran", 0, true], ["docs-site: level 1", "ran", 0, true],
        ["docs-site: test suite", "ran", 0, false],
    ]);
    assert.deepEqual([slots(box), nestedNotes(box), places(box)], [[], [], []]);
});

test("run: a nested run's marker copied out of its job, or left over after it, is ignored and the run queues as usual", async () => {
    const box = sandbox({ config: { slots: 1 } }), seen = join(box.work, "marker"), release = join(box.work, "release");
    // The marker is written under another name and then renamed, so the file the test waits for is never seen half
    // written.
    const waitThenEnd = `require("node:fs").writeFileSync(${J(`${seen}.part`)}, process.env.DOTIME_PARENT); `
        + `require("node:fs").renameSync(${J(`${seen}.part`)}, ${J(seen)}); ${untilFile(release)}`;
    const outer = start(box, ["run", "--label", "docs-site: test suite", "--", ...innerRun("docs-site: unit tests", NODE, "-e", waitThenEnd)]);
    await until(() => existsSync(seen));
    const marker = readFileSync(seen, "utf8");
    assert.match(marker, /^nested-\d+$/);
    const env = { ...box.env, DOTIME_JOB: "slot-0", DOTIME_PARENT: marker };
    const tryWith = (label) => cli(box, ["run", "--label", label, "--max-wait", "0.01", "--", NODE, "-e", "console.log('started')"], { env });
    const copied = await tryWith("docs-site: lint");
    assert.deepEqual([copied.code, copied.stdout], [75, ""]);
    assert.equal(copied.stderr.includes('no free slot: 1 of 1 taken, by "docs-site: test suite"'), true, copied.stderr);
    assert.equal(copied.stderr.includes("nested"), false);
    assert.equal(places(box).length, 1, "the copied marker took no place");
    writeFileSync(release, "");
    assert.equal((await outer.done).code, 0);
    const other = track(spawn(NODE, ["-e", FOREVER], { stdio: "ignore" }));
    takeSlot(other.pid, "shop-api: e2e", 1, {}, { slots: join(box.home, "slots"), waitingLine: join(box.home, "line") });
    const stale = await tryWith("docs-site: link check");
    assert.deepEqual([stale.code, stale.stdout, stale.stderr.includes("nested")], [75, "", false]);
    assert.deepEqual(journal(box).filter((line) => line.outcome === "gave-up").map((line) => line.nested ?? false), [false, false]);
    other.kill("SIGKILL");
});
