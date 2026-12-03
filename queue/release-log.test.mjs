// The release log: which line is the previous release, and why a release job never gives a pass stamp.
import { test } from "node:test";
import assert from "node:assert/strict";
import { head } from "./release.testkit.mjs";

const { loadSettings } = await import("./settings.mjs");
const { findStamp } = await import("./journal.mjs");
const { planJob } = await import("./run.mjs");
const { previousRelease, releaseLines, releasesOf } = await import("./release-log.mjs");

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
