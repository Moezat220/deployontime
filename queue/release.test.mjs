// Tests of `release` and `releases`. Nothing real is ever deployed: the target is a temp folder "live" whose deploy
// script writes the commit it was handed, whose rollback writes back the previous one, and whose verify reads it. The
// flow tests drive runRelease() with real deploy, verify and rollback processes and stand-ins for the checks, the
// security scan and the build; the command tests run the real CLI with a fake gitleaks first on PATH.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import {
    cleanEnv, ended, fakeGitleaks, git as testGit, isolateProcess, makeRepo, pidIn, savePid, tempDir, track, until,
} from "./testkit.mjs";

isolateProcess("release-home");
const { DEFAULTS, loadSettings, paths } = await import("./settings.mjs");
const { gitState, REPO_LOCATION_ENV, repoKey } = await import("./git.mjs");
const { cmdString } = await import("./commands.mjs");
const { findStamp } = await import("./journal.mjs");
const { planJob, runCommand } = await import("./run.mjs");
const { runDeps } = await import("./cli.mjs");
const { REDACTED, redactArgs, redactedCommand } = await import("./redact.mjs");
const {
    cmdRelease, committedReleaseConfig, dropReleaseLock, holderWords, parseReleaseConfig,
    RELEASE_EXIT, releaseHolderGone, releaseLockHolder, settleRelease, stepEntry, stepGone, takeReleaseLock,
    updateReleaseLock,
} = await import("./release.mjs");
const { OWNER, takeSlot } = await import("./slots.mjs");
const { previousRelease, readReleases, releaseLines, releasesOf } = await import("./release-log.mjs");
const {
    outsideReleaseText, ownRelease, releaseGone, runDirect, runRelease, say: releaseSay, stepWatch, stopWatch,
} = await import("./release-job.mjs");

const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url)), NODE = process.execPath;
const WIDE_OPEN = { loadPerCore: 1000, minFreeMemPct: 0, minFreeDiskGB: 0, minBatteryPct: 0 };
const fakeToken = () => ["tk", "Q7w", "E9r", "T1y", "U3i", "O5p"].join("_");
/** A user and password pair, and an Authorization value, built at run time so no file holds a credential shape. */
const userinfo = (...parts) => parts.join(":"), bearer = (value) => ["Bearer", value].join(" ");
const ID = "0123456789abcdef";

// The fake target. Each script appends what it did to live/calls; files in live/ steer it. current.txt is written under
// a temporary name and then renamed, so a test that sees it sees all of it.
const DEPLOY = `const fs = require("node:fs"), path = require("node:path");
const live = __dirname, at = (f) => path.join(live, f);
const put = (f, text) => { fs.writeFileSync(at(f + ".part"), text); fs.renameSync(at(f + ".part"), at(f)); };
fs.appendFileSync(at("calls"), "deploy " + process.env.DOTIME_RELEASE_COMMIT + "\\n");
// The release job is the parent of the step relay, which is the deploy's own parent.
const job = () => Number(require("node:child_process").execFileSync("ps", ["-o", "ppid=", "-p", String(process.ppid)], { encoding: "utf8" }));
if (fs.existsSync(at("crash"))) process.kill(job(), "SIGKILL");
if (fs.existsSync(at("ignore-term"))) process.on("SIGTERM", () => fs.appendFileSync(at("calls"), "deploy got TERM\\n"));
if (fs.existsSync(at("deploy-hangs"))) setInterval(() => {}, 1000);
else {
    const go = () => {
        if (fs.existsSync(at("hold"))) return setTimeout(go, 50);
        if (fs.existsSync(at("deploy-fails"))) process.exit(1);
        put("current.txt", process.env.DOTIME_RELEASE_COMMIT);
    };
    go();
}
`;
const ROLLBACK = `const fs = require("node:fs"), path = require("node:path");
const at = (f) => path.join(__dirname, f);
const put = (f, text) => { fs.writeFileSync(at(f + ".part"), text); fs.renameSync(at(f + ".part"), at(f)); };
fs.appendFileSync(at("calls"), "rollback " + process.env.DOTIME_PREVIOUS_RELEASE + "\\n");
if (!process.env.DOTIME_PREVIOUS_RELEASE || fs.existsSync(at("rollback-fails"))) process.exit(1);
put("current.txt", process.env.DOTIME_PREVIOUS_RELEASE);
`;
const VERIFY = `const fs = require("node:fs"), path = require("node:path");
const at = (f) => path.join(__dirname, f), read = (f) => { try { return fs.readFileSync(at(f), "utf8").trim(); } catch { return ""; } };
fs.appendFileSync(at("calls"), "verify\\n");
if (fs.existsSync(at("verify-hangs"))) { setInterval(() => {}, 1000); return; }
const tries = read("calls").split("\\n").filter((l) => l === "verify").length;
const current = read("current.txt");
if (!current || read("bad.txt").split("\\n").includes(current)) process.exit(1);
process.exit(tries >= Number(read("pass-from") || 1) ? 0 : 1);
`;
const MARK = `require("node:fs").appendFileSync(require("node:path").join(__dirname, "calls"), "check " + process.argv.slice(2).join(" ") + "\\n");
`;

function liveTarget() {
    // Not named after a release: a command whose words name a build or a deploy is never skipped on a guessed kind.
    const live = tempDir("target-live");
    for (const [name, text] of [["deploy.cjs", DEPLOY], ["rollback.cjs", ROLLBACK], ["verify.cjs", VERIFY], ["mark.cjs", MARK]]) {
        writeFileSync(join(live, name), text);
    }
    return live;
}
const calls = (live) => { try { return readFileSync(join(live, "calls"), "utf8").split("\n").filter(Boolean); } catch { return []; } };
const current = (live) => { try { return readFileSync(join(live, "current.txt"), "utf8"); } catch { return null; } };
const fullConfig = (live, more = {}) => ({
    checks: [{ label: "tests", command: [NODE, join(live, "mark.cjs"), "tests"] }],
    deploy: [NODE, join(live, "deploy.cjs")],
    verify: { command: [NODE, join(live, "verify.cjs")], tries: 3, everySec: 1 },
    rollback: [NODE, join(live, "rollback.cjs")],
    ...more,
});
const config = (raw) => {
    const parsed = parseReleaseConfig(JSON.stringify(raw));
    assert.equal(parsed.error, undefined);
    return parsed.config;
};

// ---- the flow, with real deploy, verify and rollback processes ----

function flow({ live, raw = fullConfig(live), previous = null, deployLimitMs = 60_000, over = {} }) {
    const repo = makeRepo(join(tempDir("release-flow"), "shop"));
    const top = testGit(repo, "rev-parse", "--show-toplevel").trim();
    const log = previous ? [{ v: 1, id: "fedcba9876543210", repo: top, event: "end", outcome: "released", commit: previous, verifyTries: 1 }] : [];
    const seen = { lines: [], log, notices: [], steps: [] };
    const deps = {
        say: (text) => seen.lines.push(text), now: Date.now, gitState,
        log: { rows: () => log, append: (row) => { log.push(row); return true; } },
        check: async (step) => { seen.steps.push(["check", step.label]); return 0; },
        build: async (step) => { seen.steps.push(["build", step.label]); return 0; },
        security: async () => { seen.steps.push(["security"]); return { exit: 0, summary: { secrets: 0 } }; },
        spawnStep: (argv, { env, limitMs }) => runDirect(argv, { cwd: top, env: { ...process.env, ...env }, limitMs, graceMs: 200 }),
        sleep: async () => {}, stopped: () => null, notify: (title, message) => seen.notices.push({ title, message }),
        ...over,
    };
    const plan = { top, commit: gitState(top).head, id: ID, project: "shop", config: config(raw), deployLimitMs };
    return { repo, top, plan, deps, seen, go: () => runRelease(plan, deps) };
}
const outcomeOf = (seen) => seen.log.filter((r) => r.id === ID && r.event === "end").map((r) => r.outcome);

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

// A verify that checks what a real one would: the live target serves the commit it was told to find, and that commit
// is not a broken one.
const VERIFY_COMMIT = `const fs = require("node:fs"), path = require("node:path");
const at = (f) => path.join(__dirname, f), read = (f) => { try { return fs.readFileSync(at(f), "utf8").trim(); } catch { return ""; } };
fs.appendFileSync(at("calls"), "verify " + process.env.DOTIME_VERIFY_AFTER + " " + process.env.DOTIME_VERIFY_COMMIT + "\\n");
const current = read("current.txt");
if (!current || current !== process.env.DOTIME_VERIFY_COMMIT || read("bad.txt").split("\\n").includes(current)) process.exit(1);
`;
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

// ---- the log, the claim, the config and redaction ----

test("release log: a started line with no end line reads unknown, and only a released one is ever the previous release", () => {
    const repo = "/work/shop";
    const rows = [
        { id: "1", repo, event: "started", commit: "a".repeat(40) }, { id: "1", repo, event: "end", outcome: "released", verifyTries: 1 },
        { id: "2", repo, event: "started", commit: "b".repeat(40) },
        { id: "3", repo, event: "end", outcome: "refused", commit: "c".repeat(40), reason: "check \"shop: tests\" exited 1" },
        { id: "4", repo, event: "started", commit: "d".repeat(40) }, { id: "4", repo, event: "end", outcome: "rolled-back", commit: "d".repeat(40) },
        { id: "5", repo: "/work/other", event: "end", outcome: "released", commit: "e".repeat(40), verify: "none" },
    ];
    assert.deepEqual(releasesOf(rows, repo).map((r) => r.outcome), ["released", "unknown", "refused", "rolled-back"]);
    assert.equal(previousRelease(rows, repo).commit, "a".repeat(40));
    const lines = releaseLines(releasesOf(rows, repo), { limit: 2, tz: "UTC", repo });
    assert.equal(lines.length, 3);
    assert.match(lines[1], /^rolled-back: commit dddddddd/);
    assert.match(lines[2], /^refused: commit cccccccc, previous none, time unknown, check "shop: tests" exited 1$/);
});

test("release log: a refusal takes previous from its end line; a started line gives it first; an old end line has none", () => {
    const repo = "/work/shop", a = "a".repeat(40), b = "b".repeat(40);
    const rows = [
        { id: "1", repo, event: "end", outcome: "refused", commit: "c".repeat(40), previous: a, reason: "review found a problem (exit 1)" },
        { id: "2", repo, event: "started", commit: "d".repeat(40), previous: b },
        { id: "2", repo, event: "end", outcome: "rolled-back", commit: "d".repeat(40), previous: a },
        { id: "3", repo, event: "end", outcome: "refused", commit: "e".repeat(40), reason: "an old line" },
        { id: "4", repo, event: "end", outcome: "refused", commit: "f".repeat(40), previous: null, reason: "a first release" },
    ];
    const list = releasesOf(rows, repo);
    assert.deepEqual(list.map((r) => r.previous ?? null), [a, b, null, null]);
    const lines = releaseLines(list, { limit: 4, tz: "UTC", repo });
    assert.deepEqual(lines.slice(1).map((l) => l.split(", ").slice(0, 2).join(", ")), [
        "refused: commit ffffffff, previous none", "refused: commit eeeeeeee, previous none",
        "rolled-back: commit dddddddd, previous bbbbbbbb", "refused: commit cccccccc, previous aaaaaaaa",
    ]);
});

test("release claim: a second release of the same repository is refused while the first holds it; one whose holder is gone is taken", () => {
    const home = tempDir("release-claim");
    const dirs = { releaseLocks: join(home, "release-locks"), lost: join(home, "lost") };
    const first = takeReleaseLock(dirs, "/work/shop");
    assert.ok(first.file);
    const second = takeReleaseLock(dirs, "/work/shop", { owner: { pid: process.pid + 1, born: 1 } });
    assert.equal(second.file, undefined);
    assert.equal(second.held.pid, process.pid);
    assert.ok(takeReleaseLock(dirs, "/work/other").file, "another repository has a claim of its own");
    // A holder that has ended: its claim is freed through the claim of lost.mjs, and taken.
    const dead = spawnSync(NODE, ["-e", ""]).pid;
    writeFileSync(first.file, JSON.stringify({ pid: dead, born: Date.now() - 1000, at: Date.now() - 1000, repo: "/work/shop" }));
    const again = takeReleaseLock(dirs, "/work/shop");
    assert.ok(again.file);
    assert.equal(releaseLockHolder(dirs, "/work/shop").pid, process.pid);
});

test("release config: only deploy is required; every bad field is named", () => {
    const ok = parseReleaseConfig(JSON.stringify({ deploy: ["npm", "run", "deploy"] }));
    assert.deepEqual(ok.config, { checks: [], build: null, deploy: ["npm", "run", "deploy"], verify: null, rollback: null, security: { failOn: "high" } });
    const withVerify = parseReleaseConfig(JSON.stringify({ deploy: ["d"], verify: { command: ["v"] } }));
    assert.deepEqual(withVerify.config.verify, { command: ["v"], tries: 3, everySec: 10, timeoutSec: 60 });
    const bad = [
        ["{", /is not valid JSON/], ["[]", /needs one JSON object/], ["{}", /deploy is missing/],
        [{ deploy: "npm run deploy" }, /deploy needs a command as a list of words/],
        [{ deploy: [] }, /deploy needs a command/], [{ deploy: ["d"], rollbak: ["r"] }, /rollbak is not a known field/],
        [{ deploy: ["d"], build: [""] }, /build needs a command/],
        [{ deploy: ["d"], checks: {} }, /checks needs a list/],
        [{ deploy: ["d"], checks: [{ command: ["t"] }] }, /checks\[0\]\.label needs a short text/],
        [{ deploy: ["d"], checks: [{ label: "a: b", command: ["t"] }] }, /checks\[0\]\.label needs a short text with no colon/],
        [{ deploy: ["d"], checks: [{ label: "t", command: ["t"] }, { label: "t", command: ["u"] }] }, /checks\[1\]\.label "t" is given twice/],
        [{ deploy: ["d"], checks: [{ label: "t", command: "t" }] }, /checks\[0\]\.command needs a command/],
        [{ deploy: ["d"], verify: { command: ["v"], tries: 0 } }, /verify\.tries needs a whole number from 1 to 20/],
        [{ deploy: ["d"], verify: { command: ["v"], tries: 21 } }, /verify\.tries/],
        [{ deploy: ["d"], verify: { command: ["v"], everySec: 301 } }, /verify\.everySec needs a whole number of seconds from 1 to 300/],
        [{ deploy: ["d"], verify: { command: ["v"], everySec: 1.5 } }, /verify\.everySec/],
        [{ deploy: ["d"], verify: { tries: 3 } }, /verify\.command needs a command/],
        [{ deploy: ["d"], security: { failOn: "severe" } }, /security\.failOn needs one of low, moderate, high, critical/],
        [{ deploy: ["d"], security: { base: "main" } }, /security\.base is not a known field/],
    ];
    for (const [raw, words] of bad) {
        const parsed = parseReleaseConfig(typeof raw === "string" ? raw : JSON.stringify(raw));
        assert.match(parsed.error ?? "", words, JSON.stringify(raw));
        assert.match(parsed.error, /^dotime\.release\.json: /);
    }
});

test("redaction: values after token, key, secret, password and auth flags, in both spellings, and NAME=value words", () => {
    const words = ["deploy", "--token", "t1", "--api-key=k1", "--Secret", "s1", "--password=p1", "--auth", "a1", "DEPLOY_TOKEN=t2", "--name", "web", "x=1"];
    assert.deepEqual(redactArgs(words), [
        "deploy", "--token", REDACTED, `--api-key=${REDACTED}`, "--Secret", REDACTED, `--password=${REDACTED}`, "--auth", REDACTED,
        `DEPLOY_TOKEN=${REDACTED}`, "--name", "web", "x=1",
    ]);
    assert.equal(redactedCommand(["npm", "run", "deploy"]), "npm run deploy");
    assert.equal(redactedCommand(["d", "--token"]), "d --token");
});

test("kind release: never a pass stamp, and the release job is never refused by the repeated-failure stop", () => {
    const settings = loadSettings({}, { configText: "{}" });
    const base = { label: "shop: release", project: "shop", projectKey: "shop", cwd: "/work/shop", head: "a".repeat(40), clean: true };
    const at = (min) => new Date(Date.parse("2026-01-01T00:00:00Z") + min * 60_000).toISOString();
    const failed = (min) => ({
        ...base, cmd: "node release-job.mjs", kind: "release", outcome: "ran", exit: 7, fp: "f1", endedAt: at(min), startedAt: at(min),
    });
    const rows = [failed(1), failed(2)];
    const request = {
        label: base.label, command: "node release-job.mjs", kind: "release", project: "shop", cwd: base.cwd, head: base.head,
        fingerprint: "f1", queuedAt: Date.parse(at(3)), tz: "UTC", ownJob: true,
    };
    assert.equal(planJob(request, settings, rows).refusal, null);
    assert.equal(planJob({ ...request, ownJob: false }, settings, rows).refusal !== null, true, "another command of kind release is refused");
    assert.equal(planJob({ ...request, kind: "deploy" }, settings, rows).refusal !== null, true, "a deploy job is still refused");
    const passed = [{ ...failed(4), exit: 0 }].map((r) => JSON.stringify(r));
    assert.equal(findStamp(passed, { project: "shop", head: base.head, clean: true, repository: true }, "", { tz: "UTC" }).stamp, null);
});

// ---- the command, end to end ----

/** A state folder, a fake target, a repository with dotime.release.json committed, and a bin folder with a fake
 *  gitleaks first on PATH (none with gitleaks: false). */
function sandbox({ raw = null, settings = {}, gitleaks = true } = {}) {
    const home = tempDir("release-home");
    writeFileSync(join(home, "config.json"), JSON.stringify({
        pollMs: 60, slots: DEFAULTS.slots, health: WIDE_OPEN, limits: { killGraceMs: 250 }, ...settings,
    }));
    const live = liveTarget();
    const repo = makeRepo(join(tempDir("release-repo"), "shop"), { "notes.txt": "first\n", "dotime.release.json": JSON.stringify(raw ?? fullConfig(live)) });
    const bin = tempDir("release-bin");
    if (gitleaks) fakeGitleaks(bin);
    const PATH = [bin, dirname(NODE), "/usr/bin", "/bin"].join(":");
    const top = testGit(repo, "rev-parse", "--show-toplevel").trim();
    return { home, live, repo, env: cleanEnv(home, { PATH }), top, key: repoKey(repo) };
}
const setConfig = (box, raw) => {
    writeFileSync(join(box.repo, "dotime.release.json"), JSON.stringify(raw));
    testGit(box.repo, "commit", "-q", "-am", "config");
};
/** Runs the CLI. With limitMs, a run still going after that is stopped and ends with code null and a "still running" line,
 *  so a release that should have been refused fails the test at once instead of waiting on a held deploy. */
function cli(box, args, { limitMs = 0, cwd = box.repo } = {}) {
    const child = track(spawn(NODE, [CLI, ...args], { cwd, env: box.env, stdio: ["ignore", "pipe", "pipe"] }));
    const seen = { stdout: "", stderr: "" };
    child.stdout.on("data", (t) => { seen.stdout += t; });
    child.stderr.on("data", (t) => { seen.stderr += t; });
    const stop = () => { seen.stderr += `\n(test: still running after ${limitMs} ms, stopped)`; child.kill("SIGKILL"); };
    const limit = limitMs > 0 ? setTimeout(stop, limitMs) : null;
    return new Promise((resolve) => child.on("close", (code) => { clearTimeout(limit); resolve({ code, ...seen }); }));
}
const read = (file) => { try { return readFileSync(file, "utf8"); } catch { return ""; } };
const releaseLog = (box) => readReleases(join(box.home, "releases.jsonl"));
const journal = (box) => read(join(box.home, "journal.jsonl")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
const head = (box) => testGit(box.repo, "rev-parse", "HEAD").trim();
const newCommit = (box, text) => {
    writeFileSync(join(box.repo, "notes.txt"), text);
    testGit(box.repo, "commit", "-q", "-am", text.trim());
    return head(box);
};

test("release: happy path through the queue; the token is in no printed line, release log line or journal line", async () => {
    const box = sandbox();
    const token = fakeToken();
    setConfig(box, fullConfig(box.live, {
        checks: [{ label: "tests", command: [NODE, join(box.live, "mark.cjs"), `--auth=${token}`] }],
        deploy: [NODE, join(box.live, "deploy.cjs"), "--token", token, `DEPLOY_KEY=${token}`],
    }));
    const ran = await cli(box, ["release"]);
    assert.equal(ran.code, 0, ran.stderr);
    assert.equal(current(box.live), head(box));
    assert.match(ran.stderr, /release: released: commit [0-9a-f]{8} is live, verified on try 1/);
    assert.match(ran.stderr, /nested: inside "shop: release"/);
    const log = releaseLog(box);
    assert.deepEqual(log.map((r) => `${r.event} ${r.outcome ?? ""}`.trim()), ["started", "end released"]);
    assert.equal(log[0].commit, head(box));
    assert.equal(log[0].security.secrets, 0);
    assert.match(log[0].commands.deploy, /--token "\*\*\*" "DEPLOY_KEY=\*\*\*"$/);
    const rows = journal(box);
    assert.deepEqual(rows.map((r) => [r.label, r.kind, r.nested ?? false]), [
        ["shop: tests", "test", true], ["shop: release security", "security", true], ["shop: release", "release", false],
    ]);
    assert.match(rows[0].cmd, /--auth=\*\*\*/);
    for (const text of [ran.stdout, ran.stderr, read(join(box.home, "releases.jsonl")), read(join(box.home, "journal.jsonl"))]) {
        assert.equal(text.includes(token), false);
    }
    assert.ok(calls(box.live).includes("check --auth=" + token), "the check itself got the real value");
});

test("release: the release job finds its own release even when its process group reaches the slot late: not refused", async () => {
    const box = sandbox(), home = { DOTIME_HOME: box.home }, said = [], say = (text) => said.push(text);
    const ctx = { settings: loadSettings(home), files: paths(home), tz: "UTC", jobEnv: box.env };
    // The release job is started, and then this process stands still for a moment before the job's process group is
    // noted in its slot, as a busy computer can hold a release between the two.
    const lateSpawn = (program, args, options) => {
        const child = track(spawn(program, args, { ...options, stdio: ["ignore", "ignore", "pipe", "pipe"] }), { group: true });
        child.stderr.on("data", (text) => said.push(String(text)));
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
        return child;
    };
    const deps = { ...runDeps(ctx), spawn: lateSpawn, say, signals: new EventEmitter() };
    const code = await cmdRelease([], ctx, {
        say, print: say, cwd: () => box.repo, gitState, repoTop: () => box.top, now: Date.now, notify: () => {},
        run: (args, more) => runCommand(args, more, deps), wouldSkip: () => ({ skip: false }),
    });
    assert.equal(code, 0, said.join("\n"));
    assert.equal(current(box.live), head(box));
    assert.deepEqual(releaseLog(box).map((r) => `${r.event} ${r.outcome ?? ""}`.trim()), ["started", "end released"]);
    assert.deepEqual(journal(box).map((r) => [r.label, r.outcome, r.exit, r.nested ?? false]), [
        ["shop: tests", "ran", 0, true], ["shop: release security", "ran", 0, true], ["shop: release", "ran", 0, false],
    ]);
});

test("release: a dirty tree is refused before anything is queued, and a missing gitleaks (security exit 4) is refused", async () => {
    const box = sandbox();
    writeFileSync(join(box.repo, "notes.txt"), "not committed\n");
    const dirty = await cli(box, ["release"]);
    assert.equal(dirty.code, RELEASE_EXIT.refused, dirty.stderr);
    assert.match(dirty.stderr, /refused: exit 5; the working tree has uncommitted changes/);
    assert.deepEqual(journal(box), []);
    assert.deepEqual(calls(box.live), []);
    const noScanner = sandbox({ gitleaks: false });
    const ran = await cli(noScanner, ["release"]);
    assert.equal(ran.code, RELEASE_EXIT.refused, ran.stderr);
    assert.match(releaseLog(noScanner).at(-1).reason, /security could not run every check \(exit 4\)/);
    assert.deepEqual(calls(noScanner.live).filter((c) => c.startsWith("deploy")), []);
});

test("release: a pass of another command under the same label does not skip a check; a pass of the same command does", async () => {
    const box = sandbox();
    const other = await cli(box, ["run", "--label", "shop: tests", "--", NODE, "-e", "process.exit(0)"]);
    assert.equal(other.code, 0, other.stderr);
    const first = await cli(box, ["release"]);
    assert.equal(first.code, 0, first.stderr);
    assert.deepEqual(calls(box.live).filter((c) => c.startsWith("check")), ["check tests"], "the check ran");
    assert.doesNotMatch(first.stderr, /skipped:/);
    const second = await cli(box, ["release"]);
    assert.equal(second.code, 0, second.stderr);
    assert.match(second.stderr, /skipped: "shop: tests" already passed on commit/);
    assert.deepEqual(calls(box.live).filter((c) => c.startsWith("check")), ["check tests"], "skipped by run's own rule");
});

test("release: the rollback runs with the only slot held, never waits in line and runs after two failed rollbacks", async () => {
    const box = sandbox({ settings: { slots: 1, maxSlots: 1 } });
    setConfig(box, fullConfig(box.live, { verify: { command: [NODE, join(box.live, "verify.cjs")], tries: 2, everySec: 1 } }));
    const first = await cli(box, ["release"]);
    assert.equal(first.code, 0, first.stderr);
    const good = head(box);
    const bad = newCommit(box, "second\n");
    writeFileSync(join(box.live, "bad.txt"), `${bad}\n`);
    const rollback = cmdString([NODE, join(box.live, "rollback.cjs")]);
    const failedRollback = (n) => JSON.stringify({
        v: 1, label: "shop: rollback", project: "shop", projectKey: "shop", cwd: box.top, cmd: rollback, head: bad, clean: true,
        outcome: "ran", exit: 1, kind: "deploy", fp: "x", startedAt: new Date(Date.now() - n * 1000).toISOString(),
        endedAt: new Date(Date.now() - n * 1000 + 10).toISOString(), queuedAt: new Date(Date.now() - n * 1000).toISOString(),
    });
    writeFileSync(join(box.home, "journal.jsonl"), `${read(join(box.home, "journal.jsonl"))}${failedRollback(20)}\n${failedRollback(10)}\n`);
    const ran = await cli(box, ["release"]);
    assert.equal(ran.code, RELEASE_EXIT.rolledBack, ran.stderr);
    assert.equal(current(box.live), good);
    assert.match(ran.stderr, /rolled back: exit 6; verify failed 2 times after the deploy; commit [0-9a-f]{8} is live again/);
    assert.doesNotMatch(ran.stderr, /dotime-queue: in line:|refused:|gave up:/);
    assert.deepEqual(releaseLog(box).filter((r) => r.event === "end").map((r) => r.outcome), ["released", "rolled-back"]);
});

// Writes the release variables its step sees to live/envs as one JSON line, then runs the fake step named after it.
const ENV_LOG = `const fs = require("node:fs"), path = require("node:path");
const keys = ["DOTIME_RELEASE_COMMIT", "DOTIME_PREVIOUS_RELEASE", "DOTIME_VERIFY_COMMIT", "DOTIME_VERIFY_AFTER"];
const seen = Object.fromEntries(keys.filter((k) => k in process.env).map((k) => [k, process.env[k]]));
const [, , name, script, ...rest] = process.argv;
fs.appendFileSync(path.join(__dirname, "envs"), JSON.stringify([name, seen]) + "\\n");
process.argv = [process.argv[0], path.join(__dirname, script), ...rest];
require(path.join(__dirname, script));
`;

test("release: verify variables already in the release's own environment reach no step; verify gets its own values", async () => {
    const box = sandbox();
    box.env = { ...box.env, DOTIME_VERIFY_COMMIT: "0".repeat(40), DOTIME_VERIFY_AFTER: "deploy" };
    writeFileSync(join(box.live, "verify-commit.cjs"), VERIFY_COMMIT);
    writeFileSync(join(box.live, "env-log.cjs"), ENV_LOG);
    const logged = (name, script, ...rest) => [NODE, join(box.live, "env-log.cjs"), name, script, ...rest];
    setConfig(box, fullConfig(box.live, {
        checks: [{ label: "tests", command: logged("check", "mark.cjs", "tests") }],
        deploy: logged("deploy", "deploy.cjs"), rollback: logged("rollback", "rollback.cjs"),
        verify: { command: logged("verify", "verify-commit.cjs"), tries: 2, everySec: 1 },
    }));
    const first = await cli(box, ["release"]);
    assert.equal(first.code, 0, first.stderr);
    const good = head(box);
    const bad = newCommit(box, "second\n");
    writeFileSync(join(box.live, "bad.txt"), `${bad}\n`);
    const ran = await cli(box, ["release"]);
    assert.equal(ran.code, RELEASE_EXIT.rolledBack, ran.stderr);
    assert.equal(current(box.live), good);
    const envs = read(join(box.live, "envs")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const atFirst = { DOTIME_RELEASE_COMMIT: good, DOTIME_PREVIOUS_RELEASE: "" };
    const second = { DOTIME_RELEASE_COMMIT: bad, DOTIME_PREVIOUS_RELEASE: good };
    assert.deepEqual(envs, [
        ["check", {}], ["deploy", atFirst], ["verify", { ...atFirst, DOTIME_VERIFY_COMMIT: good, DOTIME_VERIFY_AFTER: "deploy" }],
        ["check", {}], ["deploy", second],
        ["verify", { ...second, DOTIME_VERIFY_COMMIT: bad, DOTIME_VERIFY_AFTER: "deploy" }],
        ["verify", { ...second, DOTIME_VERIFY_COMMIT: bad, DOTIME_VERIFY_AFTER: "deploy" }],
        ["rollback", second], ["verify", { ...second, DOTIME_VERIFY_COMMIT: good, DOTIME_VERIFY_AFTER: "rollback" }],
    ]);
});

test("release: a crash between the started and end lines reads unknown, exits 7 with a notice, and is never the previous release", async () => {
    const box = sandbox();
    const first = await cli(box, ["release"]);
    assert.equal(first.code, 0, first.stderr);
    const good = head(box);
    newCommit(box, "second\n");
    writeFileSync(join(box.live, "crash"), "");
    const ran = await cli(box, ["release"]);
    assert.equal(ran.code, RELEASE_EXIT.notRestored, ran.stderr);
    assert.match(ran.stderr, /NOT RESTORED: exit 7; outcome unknown/);
    assert.match(read(join(box.home, "notify.log")), /release outcome unknown/);
    const rows = releaseLog(box);
    assert.deepEqual(releasesOf(rows, box.key).map((r) => r.outcome), ["released", "unknown"]);
    assert.equal(previousRelease(rows, box.key).commit, good);
    const list = await cli(box, ["releases"]);
    assert.equal(list.code, 0);
    assert.match(list.stdout, /^unknown: commit [0-9a-f]{8}, previous [0-9a-f]{8}/m);
    assert.match(list.stdout, /^released: commit [0-9a-f]{8}, previous none/m);
});

test("release: two releases of one repository at once, the second is refused", async () => {
    const box = sandbox();
    writeFileSync(join(box.live, "hold"), "");
    const first = cli(box, ["release"]);
    await until(() => calls(box.live).some((c) => c.startsWith("deploy")), 30_000);
    const second = await cli(box, ["release"]);
    assert.equal(second.code, RELEASE_EXIT.refused, second.stderr);
    assert.match(second.stderr, new RegExp("another release of this repository is running: the release process pid \\d+, "
        + "its release job pid \\d+, its deploy step pid \\d+ \\(node\\); the claim is \\S+release-locks/[0-9a-f]{16}\\.json"));
    rmSync(join(box.live, "hold"));
    const done = await first;
    assert.equal(done.code, 0, done.stderr);
    assert.deepEqual(releasesOf(releaseLog(box), box.key).map((r) => r.outcome), ["released", "refused"]);
});

test("release --dry-run: prints every step with the redacted commands and runs nothing", async () => {
    const box = sandbox();
    const token = fakeToken();
    setConfig(box, fullConfig(box.live, {
        deploy: [NODE, join(box.live, "deploy.cjs"), `--token=${token}`], build: [NODE, join(box.live, "mark.cjs"), "build"],
    }));
    const ran = await cli(box, ["release", "--dry-run"]);
    assert.equal(ran.code, 0, ran.stderr);
    assert.match(ran.stdout, /^release: dry run, nothing is run; repository .*shop, commit [0-9a-f]{8}, tree clean$/m);
    assert.match(ran.stdout, /^release: previous release none/m);
    assert.match(ran.stdout, /^release: 1\. check "shop: tests": would run; command /m);
    assert.match(ran.stdout, /^release: 3\. build: would run, never skipped;/m);
    assert.match(ran.stdout, /deploy: run limit 30 min; command .*deploy\.cjs "--token=\*\*\*"$/m);
    assert.equal(`${ran.stdout}${ran.stderr}`.includes(token), false);
    // The verify variables are set when verify runs; the dry run, which runs nothing, does not show them.
    assert.equal(`${ran.stdout}${ran.stderr}`.includes("DOTIME_VERIFY_"), false);
    assert.deepEqual(calls(box.live), []);
    assert.deepEqual(journal(box), []);
    assert.equal(existsSync(join(box.home, "releases.jsonl")), false);
});

test("release: a bad config field, a bad flag or --limit exit 2 and run nothing", async () => {
    const box = sandbox();
    setConfig(box, fullConfig(box.live, { verify: { command: ["v"], tries: 0 } }));
    for (const args of [["release"], ["release", "--dry-run"]]) {
        const ran = await cli(box, args);
        assert.equal(ran.code, 2, ran.stderr);
        assert.match(ran.stderr, /dotime\.release\.json: verify\.tries needs a whole number from 1 to 20/);
    }
    for (const args of [["release", "--max-wait", "soon"], ["release", "--dryrun"], ["releases", "--limit", "0"]]) {
        assert.equal((await cli(box, args)).code, 2, args.join(" "));
    }
    assert.deepEqual(calls(box.live), []);
    assert.deepEqual(journal(box), []);
});

// ---- round 2: repository identity, log failures, orphaned steps, redaction, tracked config, stops, time, verify ----

const addWorktree = (box) => {
    const wt = join(tempDir("release-wt"), "shop-wt");
    testGit(box.repo, "worktree", "add", "-q", "-b", "wt", wt);
    return wt;
};

test("release claim: a linked worktree is the same repository, so a claim taken from the main one refuses it", () => {
    const box = sandbox();
    const wt = addWorktree(box);
    assert.equal(repoKey(wt), repoKey(box.repo));
    assert.notEqual(testGit(wt, "rev-parse", "--show-toplevel").trim(), box.top);
    const dirs = { releaseLocks: join(box.home, "release-locks"), lost: join(box.home, "lost") };
    assert.ok(takeReleaseLock(dirs, repoKey(box.repo), { top: box.top }).file);
    const fromWorktree = takeReleaseLock(dirs, repoKey(wt), { owner: { pid: process.pid + 1, born: 1 }, top: wt });
    assert.equal(fromWorktree.file, undefined);
    assert.equal(fromWorktree.held.pid, process.pid);
    // A separate clone is another repository with a claim of its own.
    const clone = join(tempDir("release-clone"), "shop");
    testGit(dirname(clone), "clone", "-q", box.repo, clone);
    assert.notEqual(repoKey(clone), repoKey(box.repo));
});

test("release: from a linked worktree, a second release is refused while the main one runs, and finds its previous release", async () => {
    const box = sandbox();
    const wt = addWorktree(box);
    writeFileSync(join(box.live, "hold"), "");
    const first = cli(box, ["release"]);
    await until(() => calls(box.live).some((c) => c.startsWith("deploy")), 30_000);
    const second = await cli(box, ["release", "--cwd", wt]);
    assert.equal(second.code, RELEASE_EXIT.refused, second.stderr);
    assert.match(second.stderr, /another release of this repository is running/);
    rmSync(join(box.live, "hold"));
    assert.equal((await first).code, 0);
    const third = await cli(box, ["release", "--cwd", wt]);
    assert.equal(third.code, 0, third.stderr);
    const started = releaseLog(box).filter((r) => r.event === "started");
    assert.equal(started.length, 2);
    assert.equal(started[1].previous, head(box), "the release from the main worktree is the previous one");
    assert.equal(started[1].top, testGit(wt, "rev-parse", "--show-toplevel").trim());
    assert.deepEqual(releasesOf(releaseLog(box), box.key).map((r) => r.outcome), ["released", "refused", "released"]);
});

test("release flow: a started line that cannot be written refuses the release before the deploy", async () => {
    const live = liveTarget();
    const box = flow({ live });
    box.deps.log = { rows: () => box.seen.log, append: (row) => (row.event === "started" ? false : (box.seen.log.push(row), true)) };
    assert.equal(await box.go(), RELEASE_EXIT.refused);
    assert.deepEqual(calls(live), [], "nothing was deployed");
    assert.match(box.seen.lines.join("\n"), /refused: exit 5; the started line could not be written to the release log.*nothing was deployed/);
});

test("release settle: a job that exited 0, 6 or 7 with no end line of its own is unknown, exit 7 with a notice", () => {
    for (const exit of [0, RELEASE_EXIT.rolledBack, RELEASE_EXIT.notRestored]) {
        const file = join(tempDir("release-settle"), "releases.jsonl");
        const lines = [], notices = [], ends = [];
        const code = settleRelease({
            id: ID, key: "/work/shop/.git", project: "shop", exit, files: { releases: file }, say: (t) => lines.push(t),
            notify: (title) => notices.push(title), logEnd: (reason, outcome = "refused") => ends.push(outcome),
        });
        assert.equal(code, RELEASE_EXIT.notRestored, `exit ${exit}`);
        assert.match(lines.join("\n"), /NOT RESTORED: exit 7; outcome unknown/);
        assert.doesNotMatch(lines.join("\n"), /nothing was deployed/);
        assert.deepEqual(notices, ["shop: release outcome unknown"]);
        assert.deepEqual(ends, ["unknown"]);
    }
    const lines = [];
    const refused = settleRelease({
        id: ID, key: "/work/shop/.git", project: "shop", exit: 1, files: { releases: join(tempDir("release-settle"), "r.jsonl") },
        say: (t) => lines.push(t), notify: () => assert.fail("no notice"), logEnd: () => true,
    });
    assert.equal(refused, RELEASE_EXIT.refused);
    assert.match(lines.join("\n"), /nothing was deployed/);
});

test("release claim: held while the release job or the group of its step lives, after the release process is gone", async () => {
    const home = tempDir("release-orphan-claim");
    const dirs = { releaseLocks: join(home, "release-locks"), lost: join(home, "lost") };
    const dead = { pid: spawnSync(NODE, ["-e", ""]).pid, born: Date.now() - 1000 };
    const lockAs = (fields) => {
        const outer = { ...dead, at: Date.now() - 1000 };
        rmSync(dirs.releaseLocks, { recursive: true, force: true });
        assert.ok(takeReleaseLock(dirs, "/work/shop/.git", { owner: outer, gone: () => true }).file);
        assert.ok(updateReleaseLock(dirs, "/work/shop/.git", outer, fields));
    };
    lockAs({ job: OWNER });
    assert.equal(releaseHolderGone(releaseLockHolder(dirs, "/work/shop/.git")), false);
    assert.equal(takeReleaseLock(dirs, "/work/shop/.git").file, undefined, "the release job still lives");
    const step = track(spawn(NODE, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" }));
    lockAs({ job: dead, step: stepEntry(step, "deploy", [NODE]) });
    assert.equal(takeReleaseLock(dirs, "/work/shop/.git").file, undefined, "the deploy it left still runs");
    process.kill(-step.pid, "SIGKILL");
    await until(() => releaseHolderGone(releaseLockHolder(dirs, "/work/shop/.git")), 10_000);
    assert.ok(takeReleaseLock(dirs, "/work/shop/.git").file, "every holder is gone");
    // The update only touches a claim that is still the one of the given release process.
    assert.equal(updateReleaseLock(dirs, "/work/shop/.git", dead, { job: OWNER }), false);
});

test("release flow: told to stop after its release process died, the job writes unknown and sends the notice before it exits", async () => {
    const live = liveTarget();
    writeFileSync(join(live, "deploy-hangs"), "");
    const stops = [], exits = [];
    const box = flow({
        live, deployLimitMs: 1500,
        over: { onStop: (fn) => { stops.push(fn); return () => {}; }, orphaned: () => true, exit: (code) => exits.push(code) },
    });
    const going = box.go();
    await until(() => calls(live).some((c) => c.startsWith("deploy")), 10_000);
    stops.forEach((fn) => fn("SIGTERM"));
    assert.deepEqual(exits, [RELEASE_EXIT.notRestored]);
    assert.deepEqual(outcomeOf(box.seen), ["unknown"]);
    assert.match(box.seen.log.at(-1).reason, /the release process ended and the job was stopped by SIGTERM during the deploy/);
    assert.match(box.seen.notices[0].title, /release outcome unknown/);
    await going;
    assert.deepEqual(outcomeOf(box.seen), ["unknown"], "one end line per release");
});

// Once the release process is gone, the job wrapper sends the release job TERM, and KILL after killGraceMs; the job
// must write its end line in between. A long grace, so even a slow machine writes it long before the KILL could come;
// the job ends on the TERM itself, so the grace only bounds how long the wrapper waits after it.
const GRACE_MS = 10_000;
// The job wrapper below a release process. It may outlive the release job by up to the grace, so a test waits for it.
const wrapperBelow = (pid) => {
    const rows = spawnSync("ps", ["-A", "-o", "pid=,ppid=,args="], { encoding: "utf8" }).stdout.split("\n");
    const row = rows.map((line) => line.trim().split(/\s+/))
        .find(([, ppid, ...args]) => Number(ppid) === pid && args.some((arg) => arg.endsWith("job-wrapper.mjs")));
    return Number(row?.[0]);
};
const endOutcomes = (box) => releaseLog(box).filter((r) => r.event === "end").map((r) => r.outcome);

test("release: the release process killed during the deploy: unknown line and notice, and the claim held while the deploy runs", async () => {
    const box = sandbox({ settings: { limits: { killGraceMs: GRACE_MS, orphanCheckMs: 100 } } });
    writeFileSync(join(box.live, "hold"), "");
    const child = track(spawn(NODE, [CLI, "release"], { cwd: box.repo, env: box.env, stdio: "ignore" }));
    await until(() => calls(box.live).some((c) => c.startsWith("deploy")), 30_000);
    const wrapper = wrapperBelow(child.pid);
    assert.ok(wrapper > 1, "the release process runs its release job below a job wrapper");
    child.kill("SIGKILL");
    const unknownEnd = () => releaseLog(box).find((r) => r.event === "end" && r.outcome === "unknown");
    await until(() => !!unknownEnd(), 30_000);
    assert.match(unknownEnd().reason, /the release process ended and the job was stopped by SIGTERM during the deploy/);
    assert.deepEqual(endOutcomes(box), ["unknown"], "one end line per release");
    // The deploy step runs in its own session: stopping the job must leave it running, and the claim must name it.
    const claim = releaseLockHolder({ releaseLocks: join(box.home, "release-locks") }, box.key);
    assert.ok(claim?.step?.pid, "the claim names the deploy step");
    assert.equal(stepGone(claim.step), false, "the deploy step was stopped together with the release job");
    // The log line is written first and the notice just after it, so the notice may lag the line for a moment.
    await until(() => /release outcome unknown/.test(read(join(box.home, "notify.log"))), 30_000);
    assert.match(read(join(box.home, "notify.log")), /release outcome unknown/);
    assert.equal(stepGone(claim.step), false, "the deploy step was stopped after the outcome was written");
    const second = await cli(box, ["release"], { limitMs: 60_000 });
    assert.equal(second.code, RELEASE_EXIT.refused, second.stderr);
    assert.match(second.stderr, /another release of this repository is running: its deploy step pid \d+ \(node\)/);
    // The stop the queue sends once the release process is gone is not passed on: the deploy finishes on its own.
    rmSync(join(box.live, "hold"));
    await until(() => current(box.live) !== null, 30_000);
    assert.equal(current(box.live), gitState(box.repo).head);
    await until(() => releaseHolderGone(releaseLockHolder({ releaseLocks: join(box.home, "release-locks") }, box.key) ?? {}), 30_000);
    const third = await cli(box, ["release"]);
    assert.equal(third.code, 0, third.stderr);
    await until(() => ended(wrapper), 30_000);
});

test("release: the release process killed during the deploy and not yet reaped by its parent: unknown line, notice, the deploy left to run", async () => {
    const box = sandbox({ settings: { limits: { killGraceMs: GRACE_MS, orphanCheckMs: 100 } } });
    writeFileSync(join(box.live, "hold"), "");
    const pidFile = join(box.live, "release.pid");
    // A parent that never waits for its child: once killed, the release process stays a zombie until this shell ends.
    // It writes the pid under a temporary name and renames it, so the file is there only once the whole pid is.
    const parent = track(spawn("/bin/sh", ["-c", '"$0" "$1" release & echo $! > "$2.part" && mv "$2.part" "$2"; exec sleep 600', NODE, CLI, pidFile],
        { cwd: box.repo, env: box.env, stdio: "ignore" }));
    await until(() => calls(box.live).some((c) => c.startsWith("deploy")) && existsSync(pidFile), 30_000);
    const release = pidIn(pidFile);
    const wrapper = wrapperBelow(release);
    assert.ok(wrapper > 1, "the release process runs its release job below a job wrapper");
    // Kill the release process only once the parent runs sleep: a shell could still reap it, sleep never does, so it
    // stays a zombie until the parent ends. ps -o comm= can print a path, hence endsWith.
    const command = () => spawnSync("ps", ["-o", "comm=", "-p", String(parent.pid)], { encoding: "utf8" }).stdout.trim();
    await until(() => command().endsWith("sleep"), 30_000);
    process.kill(release, "SIGKILL");
    await until(() => ended(release), 30_000);
    assert.equal(spawnSync("ps", ["-o", "stat=", "-p", String(release)], { encoding: "utf8" }).stdout.trim()[0], "Z",
        "the release process is a zombie that its parent has not reaped");
    const unknownEnd = () => releaseLog(box).find((r) => r.event === "end" && r.outcome === "unknown");
    await until(() => releaseLog(box).some((r) => r.event === "end"), 30_000);
    assert.ok(unknownEnd(), JSON.stringify(releaseLog(box).filter((r) => r.event === "end")));
    assert.match(unknownEnd().reason, /the release process ended and the job was stopped by SIGTERM during the deploy/);
    assert.deepEqual(endOutcomes(box), ["unknown"], "one end line per release");
    await until(() => /release outcome unknown/.test(read(join(box.home, "notify.log"))), 30_000);
    const claim = releaseLockHolder({ releaseLocks: join(box.home, "release-locks") }, box.key);
    assert.ok(claim?.step?.pid, "the claim names the deploy step");
    assert.equal(stepGone(claim.step), false, "the deploy step was stopped together with the release job");
    assert.deepEqual(calls(box.live).filter((c) => c.startsWith("deploy")).length, 1);
    parent.kill("SIGKILL");
    rmSync(join(box.live, "hold"));
    await until(() => current(box.live) !== null, 30_000);
    assert.equal(current(box.live), gitState(box.repo).head);
    await until(() => ended(wrapper), 30_000);
});

// The release job below a job wrapper.
const jobBelow = (wrapper) => {
    const rows = spawnSync("ps", ["-A", "-o", "pid=,ppid=,args="], { encoding: "utf8" }).stdout.split("\n");
    const row = rows.map((line) => line.trim().split(/\s+/))
        .find(([, ppid, ...args]) => Number(ppid) === wrapper && args.some((arg) => arg.endsWith("release-job.mjs")));
    return Number(row?.[0]);
};
// A stand-in ps that, when the release job asks for the state of a zombie (-o stat= -p <pid>), writes the pid to the
// file paused in marks and waits for the file go before it runs the real ps. It does this once. Every other call,
// the step relay's among them, runs the real ps at once. While it waits it ignores TERM, so the time limit the job
// reads ps with cannot end the wait early: spawnSync waits for it all the same.
const pausingPs = (realPs, marks) => `#!/bin/sh
if [ "$1 $2 $3" = "-o stat= -p" ] && [ ! -e "${marks}/paused" ] \\
    && "${realPs}" -o stat= -p "$4" | grep -q Z && "${realPs}" -o args= -p "$PPID" | grep -q 'release-job[.]mjs'; then
    trap '' TERM
    echo "$4" > "${marks}/paused.part" && mv "${marks}/paused.part" "${marks}/paused"
    while [ ! -e "${marks}/go" ]; do sleep 0.01; done
fi
exec "${realPs}" "$@"
`;

test("release: the release process reaped while the release job reads whether it is a zombie: unknown line, notice, the deploy left to run", async () => {
    const box = sandbox({ settings: { limits: { killGraceMs: GRACE_MS, orphanCheckMs: 100 } } });
    writeFileSync(join(box.live, "hold"), "");
    const realPs = spawnSync("/bin/sh", ["-c", "command -v ps"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } }).stdout.trim();
    const marks = tempDir("ps-marks"), standIn = tempDir("ps-stand-in");
    writeFileSync(join(standIn, "ps"), pausingPs(realPs, marks));
    chmodSync(join(standIn, "ps"), 0o755);
    const env = { ...box.env, PATH: `${standIn}:${box.env.PATH}` };
    const pidFile = join(box.live, "release.pid");
    // As in the test above: a parent that never waits for its child, so the killed release process stays a zombie
    // until the test ends the parent.
    const parent = track(spawn("/bin/sh", ["-c", '"$0" "$1" release & echo $! > "$2.part" && mv "$2.part" "$2"; exec sleep 600', NODE, CLI, pidFile],
        { cwd: box.repo, env, stdio: "ignore" }));
    await until(() => calls(box.live).some((c) => c.startsWith("deploy")) && existsSync(pidFile), 30_000);
    const release = pidIn(pidFile);
    const wrapper = wrapperBelow(release);
    assert.ok(wrapper > 1, "the release process runs its release job below a job wrapper");
    const job = jobBelow(wrapper);
    assert.ok(job > 1, "the job wrapper runs the release job");
    const command = () => spawnSync("ps", ["-o", "comm=", "-p", String(parent.pid)], { encoding: "utf8" }).stdout.trim();
    await until(() => command().endsWith("sleep"), 30_000);
    const state = () => spawnSync("ps", ["-o", "stat=", "-p", String(release)], { encoding: "utf8" }).stdout.trim();
    process.kill(release, "SIGKILL");
    // The stop reaches the release job, which finds the release process a zombie and asks ps for its state: the
    // stand-in holds that reading while the parent reaps the release process, then lets the real ps answer.
    await until(() => existsSync(join(marks, "paused")), 30_000);
    assert.equal(pidIn(join(marks, "paused")), release);
    assert.equal(state()[0], "Z", "not reaped before the release job asked for its state");
    parent.kill("SIGKILL");
    await until(() => state() === "", 30_000);
    writeFileSync(join(marks, "go"), "");
    await until(() => ended(job), 30_000);
    const unknownEnd = () => releaseLog(box).find((r) => r.event === "end" && r.outcome === "unknown");
    assert.ok(unknownEnd(), JSON.stringify(releaseLog(box).filter((r) => r.event === "end")));
    assert.match(unknownEnd().reason, /the release process ended and the job was stopped by SIGTERM during the deploy/);
    assert.deepEqual(endOutcomes(box), ["unknown"], "one end line per release");
    await until(() => /release outcome unknown/.test(read(join(box.home, "notify.log"))), 30_000);
    const claim = releaseLockHolder({ releaseLocks: join(box.home, "release-locks") }, box.key);
    assert.ok(claim?.step?.pid, "the claim names the deploy step");
    assert.equal(stepGone(claim.step), false, "the deploy step was stopped together with the release job");
    assert.deepEqual(calls(box.live).filter((c) => c.startsWith("deploy")).length, 1);
    rmSync(join(box.live, "hold"));
    await until(() => current(box.live) !== null, 30_000);
    assert.equal(current(box.live), gitState(box.repo).head);
    await until(() => ended(wrapper), 30_000);
});

test("release: cancelled by its pid while a check runs, it ends 5, refused, and the deploy never starts", async () => {
    // A long grace, so the release job ends on the TERM and writes its own end line long before any KILL could come.
    const box = sandbox({ settings: { limits: { killGraceMs: 10_000 } } });
    const checkPid = join(box.live, "check.pid");
    setConfig(box, fullConfig(box.live, { checks: [{ label: "tests", command: [NODE, "-e", savePid(checkPid)] }] }));
    const release = cli(box, ["release"], { limitMs: 60_000 });
    await until(() => existsSync(checkPid), 30_000);
    const check = pidIn(checkPid);
    const holder = JSON.parse(read(join(box.home, "slots", readdirSync(join(box.home, "slots")).find((n) => /^slot-\d+\.json$/.test(n)))));
    assert.equal(holder.label, "shop: release");
    const cancelled = await cli(box, ["cancel", String(holder.pid)], { limitMs: 30_000 });
    assert.equal(cancelled.code, 0, cancelled.stderr);
    assert.equal(cancelled.stdout, `cancelled: "shop: release", pid ${holder.pid}, was running; its slot is free\n`);
    const ran = await release;
    assert.equal(ran.code, RELEASE_EXIT.refused, ran.stderr);
    assert.match(ran.stderr, /release: refused: exit 5; stopped by SIGTERM before the deploy; nothing was deployed/);
    assert.match(ran.stderr, /dotime-queue: cancelled: exit 8, stopped after \d+ min run, as dotime-queue cancel asked/);
    await until(() => ended(check), 10_000);
    assert.deepEqual(calls(box.live), [], "the deploy fake, verify and rollback were never started");
    assert.equal(current(box.live), null);
    const log = releaseLog(box);
    assert.deepEqual(log.map((r) => [r.event, r.outcome, r.reason]), [["end", "refused", "stopped by SIGTERM before the deploy"]]);
    const rows = journal(box);
    assert.deepEqual(rows.filter((r) => r.label === "shop: release").map((r) => [r.outcome, r.exit, typeof r.cancelledAt]),
        [["cancelled", 8, "string"]]);
    assert.deepEqual(rows.filter((r) => r.label === "shop: tests" && r.exit === 0), [], "the cancelled check is no pass");
    assert.deepEqual(readdirSync(join(box.home, "slots")).filter((n) => /^slot-\d+\.json$/.test(n)), []);
});

test("release: the release job killed during the deploy while the release process lives: the claim stays until the deploy ends", async () => {
    const box = sandbox({ settings: { limits: { killGraceMs: 250, orphanCheckMs: 100 } } });
    writeFileSync(join(box.live, "hold"), "");
    writeFileSync(join(box.live, "crash"), "");
    const first = await cli(box, ["release"]);
    assert.equal(first.code, RELEASE_EXIT.notRestored, first.stderr);
    assert.match(first.stderr, /NOT RESTORED: exit 7; outcome unknown/);
    const dirs = { releaseLocks: join(box.home, "release-locks"), lost: join(box.home, "lost") };
    const held = releaseLockHolder(dirs, box.key);
    assert.ok(held, "the claim file stays while the deploy runs");
    assert.equal(held.left, true, "the release process has let go of its own part");
    assert.equal(releaseHolderGone(held), false);
    rmSync(join(box.live, "crash"));
    const second = await cli(box, ["release"]);
    assert.equal(second.code, RELEASE_EXIT.refused, second.stderr);
    assert.match(second.stderr, /another release of this repository is running: its deploy step pid \d+ \(node\); the claim is /);
    assert.doesNotMatch(second.stderr, /the release process pid/);
    rmSync(join(box.live, "hold"));
    await until(() => current(box.live) !== null, 30_000);
    await until(() => releaseHolderGone(releaseLockHolder(dirs, box.key) ?? {}), 30_000);
    const third = await cli(box, ["release"]);
    assert.equal(third.code, 0, third.stderr);
    assert.equal(releaseLockHolder(dirs, box.key), null, "a release that ends with nothing left running removes its claim");
});

test("release claim: let go of by a release process whose job or step still lives, removed once none does", () => {
    const home = tempDir("release-drop");
    const dirs = { releaseLocks: join(home, "release-locks"), lost: join(home, "lost") };
    const key = "/work/shop/.git";
    const take = (fields) => {
        rmSync(dirs.releaseLocks, { recursive: true, force: true });
        const { file } = takeReleaseLock(dirs, key);
        assert.ok(updateReleaseLock(dirs, key, OWNER, fields));
        return file;
    };
    const step = { pid: 4242, pgid: 4242, born: 1, name: "deploy", command: "node" };
    let file = take({ job: { pid: 4241, born: 1 }, step });
    dropReleaseLock(file, process.pid, { gone: () => true, groupGone: () => false });
    assert.equal(releaseLockHolder(dirs, key).left, true, "a step that runs keeps the file");
    assert.equal(releaseHolderGone(releaseLockHolder(dirs, key), { gone: () => false, groupGone: () => false }), false);
    const left = releaseLockHolder(dirs, key);
    // The release process itself still lives here (gone is false for it alone): it holds nothing once it has let go.
    assert.equal(releaseHolderGone(left, { gone: (e) => e !== left, groupGone: () => true }), true);
    assert.equal(releaseHolderGone({ ...left, left: undefined }, { gone: (e) => e !== left && !e.pid, groupGone: () => true }), false);
    file = take({ job: { pid: 4241, born: 1 } });
    dropReleaseLock(file, process.pid, { gone: () => false, groupGone: () => true });
    assert.equal(releaseLockHolder(dirs, key).left, true, "a release job that lives keeps the file");
    file = take({ job: { pid: 4241, born: 1 }, step });
    dropReleaseLock(file, process.pid, { gone: () => true, groupGone: () => true });
    assert.equal(releaseLockHolder(dirs, key), null, "nothing left running: the file is removed");
    file = take({ step });
    dropReleaseLock(file, process.pid + 1, { gone: () => true, groupGone: () => false });
    assert.equal(releaseLockHolder(dirs, key).left, undefined, "another process's claim is never touched");
});

test("redaction: URL user info, Authorization and Cookie headers, Bearer, -t, the wider names, and each part of a shell string", () => {
    const cases = [
        [["curl", `https://${userinfo("deployer", "pw1")}@example.test/hook`], ["curl", `https://${REDACTED}@example.test/hook`]],
        [["curl", "-H", `Authorization: ${bearer("abc1")}`], ["curl", "-H", `Authorization: ${REDACTED}`]],
        [["curl", "-H", "Cookie: sid=abc2; theme=dark"], ["curl", "-H", `Cookie: ${REDACTED}`]],
        [["curl", "-H", "Authorization:", "Basic abc3"], ["curl", "-H", "Authorization:", REDACTED]],
        [["tool", "Bearer", "abc4"], ["tool", "Bearer", REDACTED]],
        [["tool", "-t", "abc5", "--name", "web"], ["tool", "-t", REDACTED, "--name", "web"]],
        [["tool", "--pass", "p", "--bearer=b", "--credential", "c", "--cookie", "k", "--session=s", "SESSION_ID=i"],
            ["tool", "--pass", REDACTED, `--bearer=${REDACTED}`, "--credential", REDACTED, "--cookie", REDACTED, `--session=${REDACTED}`,
                `SESSION_ID=${REDACTED}`]],
        [["sh", "-c", "deploy --token abc6 --region eu"], ["sh", "-c", `deploy --token ${REDACTED} --region eu`]],
        [["sh", "-c", "DEPLOY_KEY=abc7 deploy --api-key=abc8"], ["sh", "-c", `DEPLOY_KEY=${REDACTED} deploy --api-key=${REDACTED}`]],
        [["sh", "-c", `curl -H 'Authorization: ${bearer("abc9")}' https://${userinfo("u", "abc10")}@example.test`],
            ["sh", "-c", `curl -H 'Authorization: ${REDACTED}' https://${REDACTED}@example.test`]],
    ];
    for (const [words, want] of cases) assert.deepEqual(redactArgs(words), want, words.join(" "));
    assert.equal(redactedCommand(["npm", "run", "deploy", "--", "--region", "eu"]), "npm run deploy -- --region eu");
});

test("release: a dotime.release.json that git does not track is refused with exit 5; --dry-run says so", async () => {
    const box = sandbox();
    writeFileSync(join(box.repo, ".gitignore"), "dotime.release.json\n");
    testGit(box.repo, "rm", "-q", "--cached", "dotime.release.json");
    testGit(box.repo, "add", ".gitignore");
    testGit(box.repo, "commit", "-q", "-m", "untrack the config");
    assert.equal(existsSync(join(box.repo, "dotime.release.json")), true);
    const ran = await cli(box, ["release"]);
    assert.equal(ran.code, RELEASE_EXIT.refused, ran.stderr);
    assert.match(ran.stderr, /refused: exit 5; dotime\.release\.json is not tracked by git/);
    assert.deepEqual(calls(box.live), []);
    assert.deepEqual(journal(box), []);
    const dry = await cli(box, ["release", "--dry-run"]);
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /dotime\.release\.json is not tracked by git: the release would be refused/);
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

test("release log: a released line is the previous release only when its verify ran, or no verify was set and it says so", () => {
    const repo = "/work/shop/.git";
    const released = (id, commit, more) => [{ id, repo, event: "started", commit }, { id, repo, event: "end", outcome: "released", ...more }];
    assert.equal(previousRelease(released("1", "a".repeat(40), {}), repo), null);
    assert.equal(previousRelease(released("1", "a".repeat(40), { verifyTries: 0 }), repo), null);
    assert.equal(previousRelease(released("1", "a".repeat(40), { verifyTries: 2 }), repo).commit, "a".repeat(40));
    assert.equal(previousRelease(released("1", "a".repeat(40), { verify: "none" }), repo).commit, "a".repeat(40));
    const rows = [...released("1", "a".repeat(40), { verify: "none" }), ...released("2", "b".repeat(40), {})];
    assert.equal(previousRelease(rows, repo).commit, "a".repeat(40), "a line that says neither is passed over");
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

// ---- round 3: the step's own identity in the claim, an orphaned deploy left to finish, wider redaction ----

test("release claim: a step is held by its leader's start marks; a group number given to another process frees the claim", async () => {
    const home = tempDir("release-step-marks");
    const dirs = { releaseLocks: join(home, "release-locks"), lost: join(home, "lost") };
    const dead = { pid: spawnSync(NODE, ["-e", ""]).pid, born: Date.now() - 1000 };
    const forever = () => track(spawn(NODE, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" }));
    const lockAs = (step) => {
        rmSync(dirs.releaseLocks, { recursive: true, force: true });
        assert.ok(takeReleaseLock(dirs, "/work/shop/.git", { owner: dead, gone: () => true }).file);
        assert.ok(updateReleaseLock(dirs, "/work/shop/.git", dead, { job: dead, step }));
    };
    const real = forever();
    await until(() => real.pid > 0, 5000);
    const entry = stepEntry(real, "deploy", [NODE, "deploy.cjs", "--token", "abc"]);
    assert.equal(entry.command, "node", "the name of the program, never its words");
    lockAs(entry);
    assert.equal(stepGone(entry), false);
    const held = takeReleaseLock(dirs, "/work/shop/.git");
    assert.equal(held.file, undefined, "the real step still runs");
    assert.match(holderWords(held.held, held.claim), new RegExp(`^its deploy step pid ${real.pid} \\(node\\); the claim is .+\\.json$`));
    // A process of its own group that started long before the step was kept: the number now names someone else.
    const stranger = forever();
    await until(() => stranger.pid > 0, 5000);
    const reused = { ...stepEntry(stranger, "deploy", [NODE]), born: Date.now() - 3_600_000 };
    if (Number.isInteger(reused.ticks)) reused.ticks += 1;
    lockAs(reused);
    assert.equal(stepGone(reused), true);
    assert.ok(takeReleaseLock(dirs, "/work/shop/.git").file, "a reused group number does not hold the claim");
    // Without a start time nothing tells a step from a stranger.
    assert.equal(stepGone({ pgid: real.pid, name: "deploy" }), true);
    // The leader gone but its group still has a member: still the step's own group.
    assert.equal(stepGone(entry, { isAlive: () => false, hasGroup: () => true }), false);
    assert.equal(stepGone(entry, { isAlive: () => false, hasGroup: () => false }), true);
});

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

test("redaction: -u and --user hide the password, -p and --password the value, and headers named like a key, token, secret or auth", () => {
    const cases = [
        [["curl", "-u", userinfo("deployer", "pw1"), "https://example.test"], ["curl", "-u", userinfo("deployer", REDACTED), "https://example.test"]],
        [["curl", "--user", userinfo("deployer", "pw2")], ["curl", "--user", userinfo("deployer", REDACTED)]],
        [["curl", `--user=${userinfo("deployer", "pw3")}`], ["curl", `--user=${userinfo("deployer", REDACTED)}`]],
        [["curl", "--user", "deployer"], ["curl", "--user", "deployer"]],
        [["db", "-p", "pw4", "--name", "web"], ["db", "-p", REDACTED, "--name", "web"]],
        [["db", "--password", "pw5"], ["db", "--password", REDACTED]],
        [["db", "--password=pw6"], ["db", `--password=${REDACTED}`]],
        [["curl", "-H", "X-Api-Key: k1"], ["curl", "-H", `X-Api-Key: ${REDACTED}`]],
        [["curl", "-H", "x-auth-token:k2"], ["curl", "-H", `x-auth-token:${REDACTED}`]],
        [["curl", "-H", "X-Client-Secret: k3"], ["curl", "-H", `X-Client-Secret: ${REDACTED}`]],
        [["curl", "-H", "X-Upstream-Auth: k4"], ["curl", "-H", `X-Upstream-Auth: ${REDACTED}`]],
        [["curl", "-H", "X-Api-Key:", "k5"], ["curl", "-H", "X-Api-Key:", REDACTED]],
        [["sh", "-c", `curl -u ${userinfo("ops", "pw7")} -H 'X-Api-Key: k6' https://example.test`],
            ["sh", "-c", `curl -u ${userinfo("ops", REDACTED)} -H 'X-Api-Key: ${REDACTED}' https://example.test`]],
    ];
    for (const [words, want] of cases) assert.deepEqual(redactArgs(words), want, words.join(" "));
    assert.equal(redactedCommand(["curl", "-H", "Accept: application/json", "https://example.test"]),
        "curl -H \"Accept: application/json\" https://example.test");
});

test("release: a dotime.release.json edit hidden by skip-worktree or assume-unchanged is refused with exit 5; the deploy never runs", async () => {
    for (const flag of ["--skip-worktree", "--assume-unchanged"]) {
        const box = sandbox();
        testGit(box.repo, "update-index", flag, "dotime.release.json");
        // The hidden edit drops every check and deploys an unreviewed command.
        writeFileSync(join(box.repo, "dotime.release.json"), JSON.stringify({ checks: [], deploy: [NODE, join(box.live, "deploy.cjs"), "unreviewed"] }));
        assert.equal(testGit(box.repo, "status", "--porcelain"), "", `${flag}: plain git status shows nothing`);
        const ran = await cli(box, ["release"]);
        assert.equal(ran.code, RELEASE_EXIT.refused, ran.stderr);
        assert.match(ran.stderr, /refused: exit 5; the working tree has uncommitted changes/, flag);
        assert.deepEqual([calls(box.live), journal(box)], [[], []], flag);
        assert.deepEqual(releaseLog(box).map((r) => r.outcome), ["refused"], flag);
    }
});

test("release: with a tree git calls clean, a working config that is not the committed one is still refused; the deploy never runs", async () => {
    const live = liveTarget(), home = tempDir("release-home");
    const repo = makeRepo(join(tempDir("release-repo"), "shop"), { "dotime.release.json": JSON.stringify(fullConfig(live)) });
    const top = testGit(repo, "rev-parse", "--show-toplevel").trim(), commit = gitState(top).head;
    writeFileSync(join(repo, "dotime.release.json"), JSON.stringify({ checks: [], deploy: [NODE, join(live, "deploy.cjs")] }));
    const said = [], runs = [];
    const deps = {
        say: (t) => said.push(t), print: (t) => said.push(t), cwd: () => repo, gitState: () => ({ head: commit, clean: true }), repoTop: () => top,
        now: Date.now, notify: () => {}, run: async (args) => { runs.push(args); return 0; }, wouldSkip: () => ({ skip: false }),
    };
    const files = { journal: join(home, "journal.jsonl"), releases: join(home, "releases.jsonl"), locks: join(home, "locks") };
    const code = await cmdRelease([], { settings: loadSettings({}, { configText: "{}" }), files, tz: "UTC" }, deps);
    assert.equal(code, RELEASE_EXIT.refused, said.join("\n"));
    assert.match(said.join("\n"), /refused: exit 5; dotime\.release\.json differs from the one in commit [0-9a-f]{8}; a release runs only the committed file/);
    assert.deepEqual([runs, calls(live)], [[], []]);
    // The committed file is what is read; a missing one is refused, and an equal one is the config.
    assert.match(committedReleaseConfig(top, commit).refused, /differs from the one in commit/);
    testGit(repo, "checkout", "--", "dotime.release.json");
    assert.deepEqual(committedReleaseConfig(top, commit).config, config(fullConfig(live)));
    testGit(repo, "rm", "-q", "dotime.release.json");
    testGit(repo, "commit", "-q", "-m", "drop the config");
    assert.match(committedReleaseConfig(top, gitState(top).head).refused, /dotime\.release\.json is not in commit [0-9a-f]{8}/);
});

test("release --dry-run: a pass stamp older than the window run reads is no skip, as run makes none on it", async () => {
    const box = sandbox();
    const check = [NODE, join(box.live, "mark.cjs"), "tests"];
    const passed = await cli(box, ["run", "--label", "shop: tests", "--", ...check]);
    assert.equal(passed.code, 0, passed.stderr);
    const fresh = await cli(box, ["release", "--dry-run"]);
    assert.match(fresh.stdout, /^release: 1\. check "shop: tests": would be skipped, passed on commit [0-9a-f]{8}; /m, "a fresh pass is a skip");
    const file = join(box.home, "journal.jsonl");
    const back = (t) => (t ? new Date(Date.parse(t) - 15 * 86_400_000).toISOString() : t);
    const rows = readFileSync(file, "utf8").trim().split("\n").map((t) => JSON.parse(t));
    const older = (r) => ({ ...r, queuedAt: back(r.queuedAt), startedAt: back(r.startedAt), endedAt: back(r.endedAt) });
    writeFileSync(file, rows.map((r) => `${JSON.stringify(older(r))}\n`).join(""));
    const old = await cli(box, ["release", "--dry-run"]);
    assert.equal(old.code, 0, old.stderr);
    assert.match(old.stdout, /^release: 1\. check "shop: tests": would run; /m);
    const ran = await cli(box, ["run", "--label", "shop: tests", "--", ...check]);
    assert.doesNotMatch(ran.stderr, /skipped:/, "run makes no skip on it either");
});

test("release: a --label with a line break or a direction mark is refused with exit 2 before any lock or log line", async () => {
    const box = sandbox();
    for (const label of ["shop: release\nqueue: done", "shop: release\u202e"]) {
        const ran = await cli(box, ["release", "--label", label]);
        assert.equal(ran.code, 2, ran.stderr);
        assert.match(ran.stderr, /--label must not contain line breaks, other control characters or direction marks/);
    }
    assert.deepEqual(releaseLog(box), []);
    assert.deepEqual(journal(box), []);
    assert.equal(existsSync(join(box.home, "release-locks")) && readdirSync(join(box.home, "release-locks")).length > 0, false);
});

test("release job: its stderr lines go through printable(), so a check label cannot move the cursor or set a title", () => {
    const written = [];
    const write = process.stderr.write;
    process.stderr.write = (text) => written.push(String(text));
    try {
        releaseSay('release: check "shop: tests\u001b[2J\u001b]0;owned\u0007\u202e": npm test');
    } finally {
        process.stderr.write = write;
    }
    assert.deepEqual(written, ['dotime-queue: release: check "shop: tests[2J]0;owned": npm test\n']);
});

test("release job: started by hand it is refused with exit 2; an empty process listing is named in the refusal", () => {
    const box = sandbox(), files = paths({ DOTIME_HOME: box.home });
    const job = fileURLToPath(new URL("./release-job.mjs", import.meta.url));
    const words = [job, `--top=${box.top}`, `--commit=${head(box)}`, `--id=${ID}`];
    const byHand = spawnSync(NODE, words, { cwd: box.repo, env: box.env, encoding: "utf8" });
    const refusal = "release job: not inside a release job that holds this repository's claim; start it with dotime-queue release";
    assert.deepEqual([byHand.status, byHand.stderr], [2, `dotime-queue: ${refusal}\n`]);
    assert.deepEqual(calls(box.live), []);
    // This process holds a slot and the claim, as a release does; 7002 is a made-up release job below its wrapper, 7001.
    takeSlot(process.pid, "shop: release", 1, { pgid: 7001 }, files);
    assert.ok(takeReleaseLock(files, box.key, { top: box.top }).file);
    const ask = { env: { DOTIME_PARENT: "slot-0" }, pid: 7002 };
    const rows = [{ pid: process.pid, ppid: 1 }, { pid: 7001, ppid: process.pid }, { pid: 7002, ppid: 7001 }];
    assert.deepEqual(ownRelease(files, box.key, { ...ask, rows }), { inside: true, listed: 3 });
    assert.deepEqual(ownRelease(files, box.key, { ...ask, rows: [] }), { inside: false, listed: 0 });
    assert.equal(outsideReleaseText(3), refusal);
    assert.equal(outsideReleaseText(0), "release job: not inside a release job that holds this repository's claim, and the process "
        + "listing came back empty, so no process above this one was found; start it with dotime-queue release");
});

// ---- the folder and the commit each step of a release sees ----

// A step that notes where it ran: the folder of its own file, the folder it was started in, and the top folder and
// the commit git names there. It is committed as scripts/where.cjs and named in the config by that relative path, so
// it also tells which repository's file a relative command found. As the fake gitleaks it notes every call. A step
// of the config also notes which of the variables that name a repository to git it was started with; the scan sets
// some of them itself for its own copies, so the fake gitleaks notes none.
const WHERE = `const fs = require("node:fs"), path = require("node:path"), { execFileSync } = require("node:child_process");
const quiet = { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] };
const git = (...args) => { try { return execFileSync("git", args, quiet).trim(); } catch { return null; } };
const tool = path.basename(process.argv[1]) === "gitleaks", args = process.argv.slice(2), file = process.env.STEPS_FILE;
const step = tool ? "gitleaks " + (args[0] === "version" ? "version" : args[1].split("=")[0]) : args[0];
const named = tool ? null : ${JSON.stringify(REPO_LOCATION_ENV)}.filter((name) => name in process.env);
const where = { step, script: __dirname, cwd: process.cwd(), named, top: git("rev-parse", "--show-toplevel"), head: git("rev-parse", "HEAD") };
fs.appendFileSync(file, JSON.stringify(where) + "\\n");
if (tool && args[0] === "version") console.log("8.30.1");
else if (tool) fs.writeFileSync(args.find((a) => a.startsWith("--report-path=")).slice(14), "[]");
if (step === "deploy" && fs.existsSync(file + ".deploy-fails")) process.exit(1);
`;
const whereStep = (step) => [NODE, "scripts/where.cjs", step];
const WHERE_CONFIG = {
    checks: [{ label: "tests", command: whereStep("tests") }, { label: "lint", command: whereStep("lint") }],
    build: whereStep("build"), deploy: whereStep("deploy"),
    verify: { command: whereStep("verify"), tries: 1, everySec: 1 }, rollback: whereStep("rollback"),
};
const SCANS = ["gitleaks version", "gitleaks --log-opts", "gitleaks --staged", "gitleaks --pre-commit"];
const UNTIL_DEPLOY = ["tests", "lint", ...SCANS, "build", "deploy"];

/** Two repositories that both hold scripts/where.cjs, "shop" with the release config and a folder sub, and "other"
 *  with a commit of its own, and a state folder with the noting gitleaks first on PATH. */
function folderBox() {
    const home = tempDir("release-home"), bin = tempDir("release-bin"), steps = join(tempDir("release-steps"), "steps.jsonl");
    writeFileSync(join(home, "config.json"), JSON.stringify({ pollMs: 60, slots: DEFAULTS.slots, health: WIDE_OPEN, limits: { killGraceMs: 250 } }));
    const files = { "scripts/where.cjs": WHERE, "sub/keep.txt": "kept\n" };
    const config = JSON.stringify(WHERE_CONFIG);
    const repo = makeRepo(join(tempDir("release-repo"), "shop"), { ...files, "notes.txt": "shop\n", "dotime.release.json": config });
    const other = makeRepo(join(tempDir("release-other"), "other"), { ...files, "notes.txt": "other\n" });
    writeFileSync(join(bin, "gitleaks"), `#!${NODE}\n${WHERE}`);
    chmodSync(join(bin, "gitleaks"), 0o755);
    const env = cleanEnv(home, { PATH: [bin, dirname(NODE), "/usr/bin", "/bin"].join(":"), STEPS_FILE: steps });
    const topOf = (dir) => testGit(dir, "rev-parse", "--show-toplevel").trim();
    return { home, repo, other: topOf(other), env, steps, top: topOf(repo), topOf };
}
/** What the steps noted, in order. The fake gitleaks is no file of a repository, so its own folder is left out. */
const noted = (box) => read(box.steps).split("\n").filter(Boolean).map((line) => JSON.parse(line))
    .map((row) => (row.step.startsWith("gitleaks") ? { ...row, script: null } : row));
/** What every step of a release must have noted: the released top folder and commit, that repository's own file, and
 *  none of the variables that name a repository. */
const stepsAt = (names, top, commit) => names.map((step) => ({
    step, script: step.startsWith("gitleaks") ? null : join(top, "scripts"), cwd: top, named: step.startsWith("gitleaks") ? null : [],
    top, head: commit,
}));

/** A release that passes, then one of a new commit whose deploy fails, both started with the same words in the folder
 *  cwd. Every step of both, the rollback and the verify after it too, must have noted the top folder of repo, the
 *  checkout that is released, and the commit released. Returns the two commits and what the steps noted. */
async function releaseTwice(box, words, { cwd, repo = box.repo }) {
    const top = box.topOf(repo), commitOf = () => testGit(repo, "rev-parse", "HEAD").trim();
    const first = commitOf();
    const ran = await cli(box, words, { cwd });
    assert.equal(ran.code, 0, ran.stderr);
    const steps = noted(box);
    assert.deepEqual(steps, stepsAt([...UNTIL_DEPLOY, "verify"], top, first));
    rmSync(box.steps);
    writeFileSync(join(repo, "notes.txt"), "second\n");
    testGit(repo, "commit", "-q", "-am", "second");
    const second = commitOf();
    writeFileSync(`${box.steps}.deploy-fails`, "");
    const back = await cli(box, words, { cwd });
    assert.equal(back.code, RELEASE_EXIT.rolledBack, back.stderr);
    assert.deepEqual(noted(box), stepsAt([...UNTIL_DEPLOY, "rollback", "verify"], top, second));
    return { first, second, steps: [...steps, ...noted(box)] };
}

test("release --cwd from a folder of another repository: every step runs at the released top folder, on its commit", async () => {
    const box = folderBox();
    assert.notEqual(head(box), testGit(box.other, "rev-parse", "HEAD").trim());
    const { first, second, steps } = await releaseTwice(box, ["release", "--cwd", box.repo], { cwd: box.other });
    // The pass stamp of a check names the folder and the commit the check itself noted when it ran.
    const ranAt = steps.filter((row) => row.step === "tests").map((row) => [row.cwd, row.head, "ran", 0]);
    const stamped = journal(box).filter((row) => row.label === "shop: tests");
    assert.deepEqual(stamped.map((row) => [row.cwd, row.head, row.outcome, row.exit]), ranAt);
    assert.deepEqual(ranAt, [[box.top, first, "ran", 0], [box.top, second, "ran", 0]]);
    assert.equal((await cli(box, ["passed", "--match", "shop: tests", "--cwd", box.repo], { cwd: box.other })).code, 0);
    assert.equal((await cli(box, ["passed", "--match", "shop: tests"], { cwd: box.other })).code, 1, "no stamp for the other repository");
});

test("release from a folder below the top folder: the relative commands of the config run at the top folder", async () => {
    const box = folderBox();
    await releaseTwice(box, ["release"], { cwd: join(box.top, "sub") });
});

test("release --cwd of a linked worktree, from the main one at another commit: every step runs in the worktree", async () => {
    const box = folderBox();
    const wt = join(tempDir("release-wt"), "shop-wt");
    testGit(box.repo, "worktree", "add", "-q", "-b", "wt", wt);
    writeFileSync(join(wt, "notes.txt"), "in the worktree\n");
    testGit(wt, "commit", "-q", "-am", "worktree");
    assert.notEqual(testGit(wt, "rev-parse", "HEAD").trim(), head(box));
    await releaseTwice(box, ["release", "--cwd", wt], { cwd: box.repo, repo: wt });
});

test("release started with the variables that name a repository set for another one: every step's own git reads the released one", async () => {
    const box = folderBox(), elsewhere = join(box.other, ".git");
    const names = {
        GIT_DIR: elsewhere, GIT_WORK_TREE: box.other, GIT_INDEX_FILE: join(elsewhere, "index"), GIT_COMMON_DIR: elsewhere,
        GIT_OBJECT_DIRECTORY: join(elsewhere, "objects"), GIT_ALTERNATE_OBJECT_DIRECTORIES: join(elsewhere, "objects"),
    };
    assert.deepEqual(Object.keys(names).sort(), [...REPO_LOCATION_ENV].sort());
    Object.assign(box.env, names);
    await releaseTwice(box, ["release"], { cwd: box.repo });
    // Only a release takes them out: the job of a plain run gets the environment it was started with.
    rmSync(box.steps);
    const plain = await cli(box, ["run", "--label", "shop: where", "--", NODE, "scripts/where.cjs", "plain"]);
    assert.equal(plain.code, 0, plain.stderr);
    assert.deepEqual(noted(box).map((row) => [row.step, row.cwd, row.named]), [["plain", box.top, [...REPO_LOCATION_ENV]]]);
});

test("release --cwd of a folder in no repository, or of none at all: refused with exit 5 from inside a repository too, nothing run", async () => {
    const box = folderBox(), plain = tempDir("release-plain");
    for (const dir of [plain, join(plain, "gone")]) {
        const ran = await cli(box, ["release", "--cwd", dir]);
        assert.deepEqual([ran.code, ran.stdout], [RELEASE_EXIT.refused, ""]);
        assert.equal(ran.stderr, `dotime-queue: release: refused: exit 5; ${dir} is not in a git repository; nothing was deployed\n`);
        const dry = await cli(box, ["release", "--dry-run", "--cwd", dir]);
        assert.deepEqual([dry.code, dry.stdout], [2, ""]);
        assert.equal(dry.stderr, `dotime-queue: release: ${dir} is not in a git repository; dotime.release.json is read at its top folder\n`);
    }
    assert.deepEqual([noted(box), journal(box), releaseLog(box)], [[], [], []]);
});
