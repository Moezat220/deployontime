// The release flow, driven through runRelease() with real deploy, verify and rollback processes: released,
// refused, rolled back or not restored, what verify is handed, and the limits and stops that refuse a release.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { calls, current, fakeToken, flow, fullConfig, ID, liveTarget, NODE, outcomeOf, VERIFY_COMMIT } from "./release.testkit.mjs";

const { gitState } = await import("./git.mjs");
const { cmdString } = await import("./commands.mjs");
const { parseReleaseConfig, RELEASE_EXIT } = await import("./release.mjs");
const { previousRelease } = await import("./release-log.mjs");
const { runDirect } = await import("./release-job.mjs");

test("release flow: checks, security and the deploy pass and verify passes on the 3rd try: released, logged with started first", async () => {
    const live = liveTarget();
    writeFileSync(join(live, "pass-from"), "3");
    const box = flow({ live });
    assert.equal(await box.go(), 0);
    assert.equal(current(live), box.plan.commit);
    assert.deepEqual(calls(live), [`deploy ${box.plan.commit}`, "verify", "verify", "verify"]);
    const own = box.seen.log.filter((r) => r.id === ID);
    assert.deepEqual(own.map((r) => r.event), ["started", "end"]);
    assert.equal(own[0].previous, null);
    assert.deepEqual(own[0].checks, ["tests"]);
    assert.deepEqual(own[0].security, { secrets: 0 });
    assert.deepEqual(own[1].outcome, "released");
    assert.equal(own[1].verifyTries, 3);
    assert.deepEqual(box.seen.steps, [["check", "shop: tests"], ["security"]]);
});

test("release flow: a failing check refuses the release and the deploy is never spawned", async () => {
    const live = liveTarget();
    const box = flow({ live, over: { check: async () => 1 } });
    assert.equal(await box.go(), RELEASE_EXIT.refused);
    assert.deepEqual(calls(live), []);
    assert.deepEqual(outcomeOf(box.seen), ["refused"]);
    assert.equal(box.seen.log.some((r) => r.event === "started"), false);
});

for (const [exit, words] of [[1, /security found something at or above high \(exit 1\)/], [4, /exit 4\); not checked is never a pass/]]) {
    test(`release flow: security exit ${exit} refuses the release before anything is deployed`, async () => {
        const live = liveTarget();
        const box = flow({ live, over: { security: async () => ({ exit, summary: null }) } });
        assert.equal(await box.go(), RELEASE_EXIT.refused);
        assert.deepEqual(calls(live), []);
        assert.match(box.seen.log.at(-1).reason, words);
    });
}

test("release flow: a build that changes a tracked file refuses the release before the deploy", async () => {
    const live = liveTarget();
    const box = flow({ live, raw: fullConfig(live, { build: ["npm", "run", "build"] }) });
    box.deps.build = async () => { writeFileSync(join(box.repo, "notes.txt"), "changed by the build\n"); return 0; };
    assert.equal(await box.go(), RELEASE_EXIT.refused);
    assert.deepEqual(calls(live), []);
    assert.match(box.seen.log.at(-1).reason, /uncommitted changes after the checks and the build; a step must not change tracked files/);
});

test("release flow: verify fails, the rollback brings the previous release back, verify passes: rolled-back exit", async () => {
    const live = liveTarget();
    const previous = "a".repeat(40);
    const box = flow({ live, previous });
    writeFileSync(join(live, "bad.txt"), `${box.plan.commit}\n`);
    assert.equal(await box.go(), RELEASE_EXIT.rolledBack);
    assert.equal(current(live), previous);
    assert.deepEqual(calls(live), [`deploy ${box.plan.commit}`, "verify", "verify", "verify", `rollback ${previous}`, "verify"]);
    assert.deepEqual(outcomeOf(box.seen), ["rolled-back"]);
    assert.equal(box.seen.log.find((r) => r.event === "started").previous, previous);
    // A rolled-back release is never the previous one: the one before it still is.
    assert.equal(previousRelease(box.seen.log, box.top).commit, previous);
});

test("release flow: the first release failing ends not-restored with a notice, and no rollback is spawned", async () => {
    const live = liveTarget();
    writeFileSync(join(live, "deploy-fails"), "");
    const box = flow({ live });
    assert.equal(await box.go(), RELEASE_EXIT.notRestored);
    assert.deepEqual(calls(live).filter((c) => c.startsWith("rollback")), []);
    assert.deepEqual(outcomeOf(box.seen), ["not-restored"]);
    assert.match(box.seen.log.at(-1).reason, /deploy exited 1; there is no earlier release to roll back to/);
    assert.equal(box.seen.notices.length, 1);
    assert.match(box.seen.lines.join("\n"), /NOT RESTORED: exit 7/);
});

test("release flow: a deploy cut off by its run limit takes the rollback path", async () => {
    const live = liveTarget();
    writeFileSync(join(live, "deploy-hangs"), "");
    const previous = "b".repeat(40);
    const box = flow({ live, previous, deployLimitMs: 400 });
    assert.equal(await box.go(), RELEASE_EXIT.rolledBack);
    assert.equal(current(live), previous);
    assert.match(box.seen.log.at(-1).reason, /deploy was cut off at its run limit/);
    assert.deepEqual(calls(live).filter((c) => c.startsWith("deploy")).length, 1, "the deploy is never tried again");
});

test("release flow: a rollback that fails, or verify failing after it, ends not-restored", async () => {
    for (const [file, words] of [["rollback-fails", /rollback exited 1/], ["bad-previous", /verify failed 3 times after it/]]) {
        const live = liveTarget();
        writeFileSync(join(live, "deploy-fails"), "");
        const previous = "c".repeat(40);
        if (file === "rollback-fails") writeFileSync(join(live, file), "");
        else writeFileSync(join(live, "bad.txt"), `${previous}\n`);
        const box = flow({ live, previous });
        assert.equal(await box.go(), RELEASE_EXIT.notRestored);
        assert.match(box.seen.log.at(-1).reason, words);
    }
});

const VERIFY_KEYS = ["DOTIME_VERIFY_COMMIT", "DOTIME_VERIFY_AFTER"];
const RELEASE_KEYS = ["DOTIME_RELEASE_COMMIT", "DOTIME_PREVIOUS_RELEASE", ...VERIFY_KEYS];
// The flow with its spawnStep wrapped to keep the env the release hands each step.
function envFlow(live, previous) {
    writeFileSync(join(live, "verify-commit.cjs"), VERIFY_COMMIT);
    const box = flow({ live, previous, raw: fullConfig(live, { verify: { command: [NODE, join(live, "verify-commit.cjs")], tries: 2, everySec: 1 } }) });
    const spawn = box.deps.spawnStep, envs = [];
    box.deps.spawnStep = (argv, opts) => {
        envs.push([opts.name, Object.fromEntries(RELEASE_KEYS.filter((k) => k in opts.env).map((k) => [k, opts.env[k]]))]);
        return spawn(argv, opts);
    };
    return { box, envs };
}

test("release flow: verify after the deploy gets the release commit as DOTIME_VERIFY_COMMIT and AFTER=deploy; the deploy gets neither", async () => {
    const live = liveTarget();
    const previous = "d".repeat(40);
    const { box, envs } = envFlow(live, previous);
    const commit = box.plan.commit;
    assert.equal(await box.go(), 0);
    assert.deepEqual(calls(live), [`deploy ${commit}`, `verify deploy ${commit}`]);
    assert.deepEqual(envs, [
        ["deploy", { DOTIME_RELEASE_COMMIT: commit, DOTIME_PREVIOUS_RELEASE: previous }],
        ["verify", { DOTIME_RELEASE_COMMIT: commit, DOTIME_PREVIOUS_RELEASE: previous, DOTIME_VERIFY_COMMIT: commit, DOTIME_VERIFY_AFTER: "deploy" }],
    ]);
});

test("release flow: after a failed verify and the rollback, verify checks the previous commit and the release ends rolled-back", async () => {
    const live = liveTarget();
    const previous = "e".repeat(40);
    const { box, envs } = envFlow(live, previous);
    const commit = box.plan.commit;
    writeFileSync(join(live, "bad.txt"), `${commit}\n`);
    assert.equal(await box.go(), RELEASE_EXIT.rolledBack);
    assert.equal(current(live), previous);
    assert.deepEqual(outcomeOf(box.seen), ["rolled-back"]);
    assert.deepEqual(calls(live), [
        `deploy ${commit}`, `verify deploy ${commit}`, `verify deploy ${commit}`, `rollback ${previous}`, `verify rollback ${previous}`,
    ]);
    const same = { DOTIME_RELEASE_COMMIT: commit, DOTIME_PREVIOUS_RELEASE: previous };
    assert.deepEqual(envs.map(([name]) => name), ["deploy", "verify", "verify", "rollback", "verify"]);
    assert.deepEqual(envs[3][1], same, "the rollback gets no verify variable");
    assert.deepEqual(envs[4][1], { ...same, DOTIME_VERIFY_COMMIT: previous, DOTIME_VERIFY_AFTER: "rollback" });
});

test("release flow: a failed deploy, the rollback, then verify checks the previous commit with AFTER=rollback: rolled-back", async () => {
    const live = liveTarget();
    const previous = "f".repeat(40);
    const { box, envs } = envFlow(live, previous);
    const commit = box.plan.commit;
    writeFileSync(join(live, "deploy-fails"), "");
    assert.equal(await box.go(), RELEASE_EXIT.rolledBack);
    assert.equal(current(live), previous);
    assert.deepEqual(outcomeOf(box.seen), ["rolled-back"]);
    assert.deepEqual(calls(live), [`deploy ${commit}`, `rollback ${previous}`, `verify rollback ${previous}`]);
    const same = { DOTIME_RELEASE_COMMIT: commit, DOTIME_PREVIOUS_RELEASE: previous };
    assert.deepEqual(envs, [
        ["deploy", same], ["rollback", same], ["verify", { ...same, DOTIME_VERIFY_COMMIT: previous, DOTIME_VERIFY_AFTER: "rollback" }],
    ]);
});

test("release flow: a started line that cannot be written refuses the release before the deploy", async () => {
    const live = liveTarget();
    const box = flow({ live });
    box.deps.log = { rows: () => box.seen.log, append: (row) => (row.event === "started" ? false : (box.seen.log.push(row), true)) };
    assert.equal(await box.go(), RELEASE_EXIT.refused);
    assert.deepEqual(calls(live), [], "nothing was deployed");
    assert.match(box.seen.lines.join("\n"), /refused: exit 5; the started line could not be written to the release log.*nothing was deployed/);
});

test("release flow: a stop that arrives after the last check, before the deploy is spawned, refuses the release", async () => {
    const live = liveTarget();
    let looks = 0;
    const box = flow({ live });
    box.deps.gitState = (top) => { looks++; return gitState(top); };
    box.deps.stopped = () => (looks >= 2 ? "SIGTERM" : null);
    assert.equal(await box.go(), RELEASE_EXIT.refused);
    assert.deepEqual(calls(live), [], "the deploy was never spawned");
    assert.match(box.seen.log.at(-1).reason, /stopped by SIGTERM before the deploy/);
});

test("runDirect: a stop that was received already starts nothing", async () => {
    let spawned = false;
    const watch = { stopped: () => "SIGINT", onStop: () => () => {} };
    const ran = await runDirect(["deploy"], { cwd: "/", env: {}, limitMs: 1000, graceMs: 10, watch }, () => {
        spawned = true;
        throw new Error("spawned");
    });
    assert.equal(spawned, false);
    assert.equal(ran.stopped, "SIGINT");
});

test("release flow: with less of the job's run limit left than the deploy, rollback and verify may need, it refuses", async () => {
    const live = liveTarget();
    const box = flow({ live });
    box.plan.deadline = Date.now() + 60_000;
    assert.equal(await box.go(), RELEASE_EXIT.refused);
    assert.deepEqual(calls(live), []);
    assert.match(box.seen.log.at(-1).reason,
        /only [\d.]+ min of the release job's run limit is left, and the deploy, the rollback and verify may need [\d.]+ min/);
    const enough = flow({ live: liveTarget() });
    enough.plan.deadline = Date.now() + 60 * 60_000;
    assert.equal(await enough.go(), 0);
});

test("release flow: no verify set is recorded on the end line, and the started line keeps the check commands redacted", async () => {
    const live = liveTarget();
    const token = fakeToken();
    const raw = fullConfig(live, { checks: [{ label: "tests", command: [NODE, join(live, "mark.cjs"), "--token", token] }] });
    delete raw.verify;
    const box = flow({ live, raw });
    assert.equal(await box.go(), 0);
    const started = box.seen.log.find((r) => r.event === "started");
    assert.deepEqual(started.checkCommands, [{ label: "tests", command: `${cmdString([NODE, join(live, "mark.cjs")])} --token "***"` }]);
    assert.equal(JSON.stringify(box.seen.log).includes(token), false);
    assert.equal(box.seen.log.at(-1).verify, "none");
    assert.equal(previousRelease(box.seen.log, box.top).commit, box.plan.commit);
});

test("release config and flow: verify.timeoutSec is each try's limit, 1 to 600, default 60", async () => {
    for (const bad of [0, 601, 1.5, "10"]) {
        assert.match(parseReleaseConfig(JSON.stringify({ deploy: ["d"], verify: { command: ["v"], timeoutSec: bad } })).error ?? "",
            /verify\.timeoutSec needs a whole number of seconds from 1 to 600/);
    }
    const live = liveTarget();
    writeFileSync(join(live, "verify-hangs"), "");
    const verify = { command: [NODE, join(live, "verify.cjs")], tries: 1, everySec: 1, timeoutSec: 1 };
    const box = flow({ live, raw: fullConfig(live, { verify }) });
    const began = Date.now();
    assert.equal(await box.go(), RELEASE_EXIT.notRestored);
    assert.ok(Date.now() - began < 20_000);
    assert.match(box.seen.lines.join("\n"), /verify after the deploy: try 1 of 1 failed, verify was cut off at its run limit of 1 s/);
});
