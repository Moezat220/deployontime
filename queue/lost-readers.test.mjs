// Many readers at once: finders with old readings in a loop never free a live holder's slot, and readers at the
// same moment write one line per lost run.
import { track } from "./testkit.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { home, NODE, putSlot, rowsOf } from "./lost.testkit.mjs";

const { snapshot } = await import("./slots.mjs");

/** A pid that has just ended. */
const deadPid = () => Number(spawnSync(NODE, ["-e", "console.log(process.pid)"], { encoding: "utf8" }).stdout);

test("claim race: finders with old readings of dead holders, in a loop, never free the slot of a live holder", async () => {
    const files = home();
    mkdirSync(files.slots, { recursive: true });
    const dead = deadPid();
    const slot = join(files.slots, "slot-0.json");
    const deadline = Date.now() + 2500;
    const lostUrl = JSON.stringify(new URL("./lost.mjs", import.meta.url).href);
    const slotsUrl = JSON.stringify(new URL("./slots.mjs", import.meta.url).href);
    // The holder puts a dead holder's file in the slot, waits until a finder frees it, takes the slot itself and
    // checks while it holds it that its file stays.
    const holder = `import fs from "node:fs";
        const slot = ${JSON.stringify(slot)}, temp = slot + ".tmp-h"; let holds = 0, stolen = 0, k = 0;
        const put = (entry) => { fs.writeFileSync(temp, JSON.stringify(entry)); try { fs.linkSync(temp, slot); return true; }
            catch { return false; } finally { fs.rmSync(temp, { force: true }); } };
        while (Date.now() < ${deadline}) {
            k++;
            put({ pid: ${dead}, born: 1000, at: k, label: "shop-api: unit tests", ...(k % 2 ? { pgid: ${dead}, startedAt: k } : {}) });
            const by = Date.now() + 200; while (fs.existsSync(slot) && Date.now() < by) { /* a finder frees it */ }
            if (!put({ pid: process.pid, born: 2000, at: k, label: "shop-api: live" })) continue;
            holds++;
            let ino = null; try { ino = fs.statSync(slot).ino; } catch { stolen++; continue; }
            for (let i = 0; i < 300; i++) { let now = null; try { now = fs.statSync(slot).ino; } catch {} if (now !== ino) { stolen++; break; } }
            try { if (fs.statSync(slot).ino === ino) fs.rmSync(slot); } catch {}
        }
        console.log(JSON.stringify({ holds, stolen }));`;
    // A finder takes fresh readings, as status and run do, and also tries again the dead holders it read before.
    const finder = `import fs from "node:fs"; const { recordLost } = await import(${lostUrl}); const { snapshot } = await import(${slotsUrl});
        const dirs = ${JSON.stringify(files)}, slot = ${JSON.stringify(slot)}; const seen = []; let claims = 0;
        while (Date.now() < ${deadline}) {
            let entry = null; try { entry = JSON.parse(fs.readFileSync(slot, "utf8")); } catch {}
            if (entry?.pid === ${dead}) seen.push(entry);
            if (seen.length) { recordLost(slot, seen[Math.floor(Math.random() * seen.length)], dirs); claims++; }
            snapshot({ dirs, prune: true, ages: () => new Map() }); claims++;
        }
        console.log(JSON.stringify({ claims }));`;
    const start = (script) => {
        const child = track(spawn(NODE, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] }));
        let out = "";
        child.stdout.on("data", (chunk) => { out += chunk; });
        return new Promise((done) => child.on("exit", () => done(JSON.parse(out))));
    };
    const [held, ...found] = await Promise.all([start(holder), start(finder), start(finder)]);
    const claims = found.reduce((sum, f) => sum + f.claims, 0);
    process.stdout.write(`# claim race: ${held.stolen} stolen of ${held.holds} live holds, ${claims} claims\n`);
    assert.ok(held.holds > 20 && claims > 1000, JSON.stringify({ held, claims }));
    assert.equal(held.stolen, 0);
    const rows = rowsOf(files.journal);
    const dup = rows.filter((r, i) => rows.findIndex((o) => o.startedAt === r.startedAt) !== i);
    assert.deepEqual(dup, [], "one lost line per run");
});

test("snapshot: status and other readers record a lost run; the reaper's dry run, with lost false, does not", () => {
    const files = home();
    const pid = deadPid();
    putSlot(files, 0, pid);
    const dry = snapshot({ dirs: files, lost: false });
    assert.deepEqual([dry.holders.length, rowsOf(files.journal).length], [0, 0]);
    assert.equal(existsSync(join(files.slots, "slot-0.json")), true);
    snapshot({ dirs: files });
    assert.deepEqual(rowsOf(files.journal).map((r) => [r.outcome, r.pid]), [["lost", pid]]);
    assert.equal(existsSync(join(files.slots, "slot-0.json")), false);
    snapshot({ dirs: files, prune: true });
    assert.equal(rowsOf(files.journal).length, 1);
});

test("snapshot: many readers at the same moment write one line per lost run", async () => {
    const files = home();
    const pids = [deadPid(), deadPid(), deadPid()];
    pids.forEach((pid, n) => putSlot(files, n, pid));
    const script = `const { snapshot } = await import(${JSON.stringify(new URL("./slots.mjs", import.meta.url).href)});`
        + `snapshot({ dirs: ${JSON.stringify(files)} });`;
    const readers = Array.from({ length: 6 }, () => track(spawn(NODE, ["--input-type=module", "-e", script], { stdio: "ignore" })));
    await Promise.all(readers.map((child) => new Promise((done) => child.on("exit", done))));
    const rows = rowsOf(files.journal);
    assert.deepEqual(rows.map((r) => r.pid).sort(), [...pids].sort());
});
