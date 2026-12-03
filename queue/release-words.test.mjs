// release --dry-run and the words release takes: what a dry run prints, and the bad fields, flags and labels that
// exit 2 before anything runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { calls, cli, fakeToken, fullConfig, head, ID, journal, NODE, releaseLog, sandbox, setConfig } from "./release.testkit.mjs";

const { paths } = await import("./settings.mjs");
const { takeReleaseLock } = await import("./release.mjs");
const { takeSlot } = await import("./slots.mjs");
const { outsideReleaseText, ownRelease } = await import("./release-job.mjs");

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
