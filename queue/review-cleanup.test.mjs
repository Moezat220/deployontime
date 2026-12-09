// The private verdict folder: its mode while the command runs, and the folders a review left behind, removed by
// the next one once their process is gone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CANCEL_EXIT } from "./exit-codes.mjs";
import { chmodSync, existsSync, mkdirSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { ended, tempDir, until } from "./testkit.mjs";
import { cli, journal, NODE, readText, review, sandbox, verdictFolders } from "./review.testkit.mjs";

// ---- the private verdict folder ----

test("review: the private verdict folder is mode 0700 while the command runs and gone after the run limit and a cancel", async () => {
    // The run limit is 3 s: long enough for the command to start and leave its pid on a busy computer.
    const limited = sandbox({ plan: { hang: true }, config: { limits: { killGraceMs: 250, defaultMin: 0.05 } } });
    const timed = await review(limited);
    assert.equal(timed.code, 124, timed.stderr);
    assert.equal(existsSync(`${limited.planFile}.pid`), true, "the command had started when the run limit came");
    assert.deepEqual(verdictFolders(limited), []);
    await until(() => ended(Number(readText(`${limited.planFile}.pid`))));

    const box = sandbox({ plan: { hang: true } });
    const running = cli(box, ["review", "--", ...box.command]);
    await until(() => existsSync(`${box.planFile}.pid`));
    const [folder] = verdictFolders(box).filter((n) => n.startsWith("verdict-"));
    const mode = spawnSync("stat", process.platform === "darwin" ? ["-f", "%Lp", join(box.home, "review", folder)]
        : ["-c", "%a", join(box.home, "review", folder)], { encoding: "utf8" }).stdout.trim();
    assert.equal(mode, "700");
    const cancel = await cli(box, ["cancel", String(running.child.pid)]).done;
    assert.equal(cancel.code, 0, cancel.stderr);
    const ran = await running.done;
    assert.equal(ran.code, CANCEL_EXIT, ran.stderr);
    assert.deepEqual(verdictFolders(box), []);
    await until(() => ended(Number(readText(`${box.planFile}.pid`))));
});

// ---- cleaning up ----

test("review: a verdict folder that cannot be removed keeps the result and gives one notice line", { skip: process.getuid?.() === 0 }, async () => {
    const box = sandbox({ plan: { write: {}, lockDir: true } });
    try {
        const ran = await review(box);
        assert.equal(ran.code, 0, ran.stderr);
        assert.match(ran.stdout, /^review: pass; /m);
        const notices = ran.stderr.split("\n").filter((line) => line.includes("could not be removed"));
        assert.equal(notices.length, 1, ran.stderr);
        assert.match(notices[0], /^dotime-queue: review: notice: the private folder .*verdict-\S+ could not be removed \(E[A-Z]+\); remove it by hand$/);
        assert.doesNotMatch(ran.stderr, /^\s+at /m, "no stack trace");
        assert.equal(journal(box)[0].exit, 0);
    } finally {
        for (const name of verdictFolders(box)) {
            try { chmodSync(join(box.home, "review", name, "locked"), 0o700); } catch { /* not that folder */ }
        }
    }
});

test("review: folders a review left behind whose process is gone are removed by the next review; those of a live one stay", async () => {
    const box = sandbox();
    const gone = spawnSync(NODE, ["-e", ""]).pid;
    const parent = join(box.home, "review");
    const left = [`verdict-${gone}-abc123`, `summary-${gone}-0123abcd`], live = `verdict-${process.pid}-def456`;
    for (const name of [...left, live]) mkdirSync(join(parent, name), { recursive: true });
    writeFileSync(join(parent, left[0], "verdict.json"), "{}");
    const ran = await review(box);
    assert.equal(ran.code, 0, ran.stderr);
    assert.deepEqual(verdictFolders(box), [live]);
});

test("review: folders without a pid, as an earlier version named them, are removed once older than a day; newer ones stay", async () => {
    const box = sandbox();
    const parent = join(box.home, "review");
    const old = ["verdict-a1B2c3", "summary-Z9y8x7", "verdict-123456"], fresh = ["verdict-q1w2e3", "summary-r4t5y6"];
    for (const name of [...old, ...fresh, "other-folder"]) mkdirSync(join(parent, name), { recursive: true });
    writeFileSync(join(parent, old[0], "verdict.json"), "{}");
    const twoDays = (Date.now() - 2 * 24 * 3600 * 1000) / 1000;
    for (const name of [...old, "other-folder"]) utimesSync(join(parent, name), twoDays, twoDays);
    const ran = await review(box);
    assert.equal(ran.code, 0, ran.stderr);
    assert.deepEqual(verdictFolders(box).sort(), [...fresh, "other-folder"].sort());
});

test("dropStale: a folder without a pid goes after a day by its own time; a link is removed, never followed", async () => {
    const { dropStale } = await import("./review.mjs");
    const parent = tempDir("review-stale"), outside = tempDir("review-stale-outside");
    writeFileSync(join(outside, "kept.txt"), "kept");
    mkdirSync(join(parent, "verdict-abc123"));
    symlinkSync(outside, join(parent, "summary-def456"));
    const now = Date.now(), day = 24 * 3600 * 1000;
    dropStale(parent, () => false, now + day - 60_000);
    assert.deepEqual(readdirSync(parent).sort(), ["summary-def456", "verdict-abc123"], "not a day old yet");
    dropStale(parent, () => false, now + day + 60_000);
    assert.deepEqual(readdirSync(parent), []);
    assert.deepEqual(readdirSync(outside), ["kept.txt"], "what a link pointed at stays");
});
