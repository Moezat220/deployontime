// Stops during a release: stepWatch and stopWatch, when the release process counts as gone, and a stop that meets
// a release process reaped while the job looks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { until } from "./testkit.mjs";
import { calls, current, flow, liveTarget, NODE, outcomeOf } from "./release.testkit.mjs";

const { RELEASE_EXIT } = await import("./release.mjs");
const { releaseGone, runDirect, stepWatch, stopWatch } = await import("./release-job.mjs");

test("stepWatch: a stop while the release process lives reaches the deploy; once it has died, the deploy is left to finish", async () => {
    const make = () => {
        const subs = new Set();
        let first = null;
        return {
            stopped: () => first, onStop: (fn) => { subs.add(fn); return () => subs.delete(fn); },
            fire: (signal) => { first ??= signal; for (const fn of [...subs]) fn(signal); },
        };
    };
    const script = "setTimeout(() => process.exit(0), 1500)";
    for (const orphaned of [false, true]) {
        const watch = make();
        let spawned = null;
        const going = runDirect([NODE, "-e", script], {
            cwd: "/", env: process.env, limitMs: 30_000, graceMs: 200, watch: stepWatch(watch, () => orphaned), onSpawn: (c) => { spawned = c; },
        });
        await until(() => spawned?.pid > 0, 5000);
        watch.fire("SIGTERM");
        const ran = await going;
        if (orphaned) {
            assert.equal(ran.stopped, null);
            assert.equal(ran.code, 0, "the deploy ran to its end");
        } else {
            assert.equal(ran.stopped, "SIGTERM");
            assert.equal(ran.signal, "SIGTERM");
        }
    }
    const watch = make();
    watch.fire("SIGHUP");
    assert.equal(stepWatch(watch, () => true).stopped(), null, "an earlier stop is not the step's either");
    assert.equal(stepWatch(watch, () => false).stopped(), "SIGHUP");
});

test("stopWatch: every handler of one signal gets the same stop object, and the next signal a new one", () => {
    const signals = new EventEmitter(), watch = stopWatch(signals), seen = [];
    watch.onStop((signal, stop) => seen.push(["first", signal, stop]));
    watch.onStop((signal, stop) => seen.push(["second", signal, stop]));
    signals.emit("SIGTERM", "SIGTERM");
    signals.emit("SIGTERM", "SIGTERM");
    watch.drop();
    assert.deepEqual(seen.map(([who, signal]) => [who, signal]), [["first", "SIGTERM"], ["second", "SIGTERM"], ["first", "SIGTERM"], ["second", "SIGTERM"]]);
    assert.equal(seen[0][2], seen[1][2], "one object for the handlers of one signal");
    assert.notEqual(seen[2][2], seen[0][2], "a new one for the next signal");
    assert.equal(seen[2][2], seen[3][2]);
});

// The readings of releaseGone() as stand-ins: each takes the next answer of its list and is written down in asked.
const goneReadings = (gone, zombie) => {
    const asked = [];
    const answer = releaseGone({
        gone: () => { asked.push("gone"); return gone.shift(); },
        zombie: () => { asked.push("zombie"); return zombie.shift(); },
    });
    return { answer, asked };
};

test("releaseGone: a release process that lives is not gone, after all three readings", () => {
    assert.deepEqual(goneReadings([false, false], [false]), { answer: false, asked: ["gone", "zombie", "gone"] });
});

test("releaseGone: gone at the first reading, it is gone and nothing more is read", () => {
    assert.deepEqual(goneReadings([true], []), { answer: true, asked: ["gone"] });
});

test("releaseGone: a zombie is gone, and the third reading is not taken", () => {
    assert.deepEqual(goneReadings([false], [true]), { answer: true, asked: ["gone", "zombie"] });
});

test("releaseGone: reaped between the first and the second reading, it is gone at the third", () => {
    assert.deepEqual(goneReadings([false, true], [false]), { answer: true, asked: ["gone", "zombie", "gone"] });
});

// A release job's stops as the job wrapper sends them: through stopWatch, with an emitter standing in for the process.
const flowWithStops = (live, orphaned, more = {}) => {
    const signals = new EventEmitter(), watch = stopWatch(signals), exits = [];
    const box = flow({
        live, ...more,
        over: {
            stopped: watch.stopped, onStop: watch.onStop, orphaned, exit: (code) => exits.push(code),
            spawnStep: (argv, { env, limitMs, forward }) => runDirect(argv, {
                cwd: live, env: { ...process.env, ...env }, limitMs, graceMs: 200, watch: forward ? stepWatch(watch, orphaned) : null,
            }),
        },
    });
    return { ...box, exits, stop: (signal) => signals.emit(signal, signal), drop: watch.drop };
};

test("release flow: one stop, and the release process reaped while the job reads whether it is a zombie: unknown, the deploy not stopped", async () => {
    const live = liveTarget();
    writeFileSync(join(live, "hold"), "");
    // The release process lives, then dies and is a zombie, and its parent reaps it while the job reads its state.
    let state = "alive";
    const asked = [];
    const orphaned = () => releaseGone({
        gone: () => { asked.push(["gone", state]); return state === "reaped"; },
        zombie: () => {
            asked.push(["zombie", state]);
            if (state === "zombie") state = "reaped";
            return false;
        },
    });
    const box = flowWithStops(live, orphaned, { deployLimitMs: 10_000 });
    const going = box.go();
    await until(() => calls(live).some((c) => c.startsWith("deploy")), 10_000);
    state = "zombie";
    asked.length = 0;
    box.stop("SIGTERM");
    assert.deepEqual(asked, [["gone", "zombie"], ["zombie", "zombie"], ["gone", "reaped"]], "one answer for the one stop");
    assert.deepEqual(box.exits, [RELEASE_EXIT.notRestored]);
    assert.deepEqual(outcomeOf(box.seen), ["unknown"]);
    assert.match(box.seen.log.at(-1).reason, /the release process ended and the job was stopped by SIGTERM during the deploy/);
    assert.match(box.seen.notices[0].title, /release outcome unknown/);
    // The stop was not passed on: the deploy finishes once it is let go.
    rmSync(join(live, "hold"));
    await going;
    box.drop();
    assert.equal(current(live), box.plan.commit, "the deploy ran to its end");
    assert.deepEqual(outcomeOf(box.seen), ["unknown"], "one end line per release");
});

test("release flow: one stop, one answer: read as not gone by the job, the stop reaches the deploy even if a later reading says gone", async () => {
    const live = liveTarget();
    writeFileSync(join(live, "deploy-hangs"), "");
    // Not gone until the stop; after it, not gone at the first reading and gone at every later one, as when ps gave
    // no answer for a zombie that its parent reaps just after.
    let stopped = false;
    const answers = [];
    const orphaned = () => {
        if (!stopped) return false;
        answers.push(answers.length > 0);
        return answers.at(-1);
    };
    const box = flowWithStops(live, orphaned, { deployLimitMs: 5000 });
    const going = box.go();
    await until(() => calls(live).some((c) => c.startsWith("deploy")), 10_000);
    stopped = true;
    box.stop("SIGTERM");
    assert.deepEqual(answers, [false], "the job and the deploy step act on the one answer read for this stop");
    assert.deepEqual(box.exits, []);
    assert.equal(await going, RELEASE_EXIT.notRestored);
    box.drop();
    assert.deepEqual(outcomeOf(box.seen), ["not-restored"]);
    assert.match(box.seen.log.at(-1).reason, /^deploy was stopped by SIGTERM; /);
});
