// dotime.release.json: every bad field is named, and only the committed config is released, also when an edit is
// hidden from git status.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git as testGit, makeRepo, tempDir } from "./testkit.mjs";
import { calls, cli, config, fullConfig, head, journal, liveTarget, NODE, releaseLog, sandbox } from "./release.testkit.mjs";

const { loadSettings } = await import("./settings.mjs");
const { gitState } = await import("./git.mjs");
const { cmdRelease, committedReleaseConfig, parseReleaseConfig, RELEASE_EXIT } = await import("./release.mjs");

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
