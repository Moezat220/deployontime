// Pass stamps: when a passing run on the same commit lets the next run be skipped, and every reason it does not.
import { test } from "node:test";
import assert from "node:assert/strict";
import { folder, iso, MINUTE, run, skippedLine, stamp, START } from "./journal.testkit.mjs";

const { findStamp, record, skipStamp } = await import("./journal.mjs");
const commandKeys = await import("./redact.mjs");

test("findStamp: found for a passing clean run on the folder's commit", () => {
    const found = stamp([run()]);
    assert.equal(found.stamp.label, "mobile-app: integration suite");
    assert.equal(
        found.text,
        'stamp: commit 1a2b3c4d, passed 25 min ago by "mobile-app: integration suite", ' +
            'command npm run test:integration, run time 6.5 min, tree clean at start, finished 2031-03-14 16:30 UTC'
    );
});

test("findStamp: the match text narrows runs by label or command, in any letter case", () => {
    const lines = [run(), run({ label: "mobile-app: bundle", cmd: "npm run bundle:ios", exit: 3, endedAt: iso(4) })];
    assert.equal(stamp(lines, folder, "INTEGRATION").stamp.cmd, "npm run test:integration");
    assert.equal(stamp(lines, folder, "test:").stamp.cmd, "npm run test:integration");
    assert.equal(
        stamp(lines, folder, "bundle").text,
        'no stamp: newest clean run failed, "mobile-app: bundle", exit 3, commit 1a2b3c4d, ' +
            'ended 2031-03-14 16:34 UTC'
    );
    assert.equal(stamp(lines, folder, "lint").text, 'no stamp: no finished run on record, project mobile-app, filter "lint"');
});

test("findStamp: explains each reason for not finding one", () => {
    assert.equal(stamp([run()], { ...folder, head: null }).text, "no stamp: this folder is not a git checkout");
    assert.equal(stamp([run()], { ...folder, head: null, clean: null, repository: true }).text, "no stamp: the current branch has no commits yet");
    assert.equal(stamp([run()], { ...folder, clean: null }).text, "no stamp: git status could not be read");
    assert.equal(stamp([run()], { ...folder, clean: false }).text, "no stamp: the working tree has uncommitted changes");
    assert.equal(stamp([run({ project: "shop-api" })]).text, "no stamp: no finished run on record, project mobile-app");
    assert.equal(stamp([], folder).stamp, null);
    assert.equal(
        stamp([run()], { ...folder, head: "d00d1e55aa11" }).text,
        "no stamp: commit differs, folder at d00d1e55, newest run at 1a2b3c4d (ended 2031-03-14 16:30 UTC), " +
            "project mobile-app"
    );
    assert.equal(
        stamp([run({ clean: false }), run({ clean: null })]).text,
        "no stamp: every run at 1a2b3c4d began with uncommitted changes, project mobile-app"
    );
});

test("findStamp: a failure after a pass gives no stamp, a pass after a failure gives one, stops are skipped", () => {
    assert.equal(stamp([run(), run({ exit: 1, endedAt: iso(9) })]).stamp, null);
    assert.equal(stamp([run({ exit: 1 }), run({ endedAt: iso(9) })]).stamp.endedAt, iso(9));
    assert.equal(stamp([run(), run({ outcome: "stopped", exit: 130, endedAt: iso(9) }), run({ exit: 137, endedAt: iso(11) })]).stamp.endedAt, iso(0));
    assert.equal(stamp([run(), run({ outcome: "timed-out", exit: 124, endedAt: iso(9) })]).stamp.endedAt, iso(0));
});

test("findStamp and skipStamp: a skipped line is never a stamp, and a failure after the pass on the commit voids it", () => {
    const folder = { project: "mobile-app", head: "1a2b3c4d5e6f", clean: true };
    const check = { label: "mobile-app: integration suite", cmd: "npm run test:integration", cwd: "/srv/mobile-app", fp: "c0ffee" };
    const line = (fields = {}) => run({ cwd: check.cwd, fp: check.fp, ...fields });
    const opts = { tz: "UTC", at: START + 60 * MINUTE };
    assert.equal(findStamp([skippedLine()], folder, "", opts).stamp, null);
    assert.equal(skipStamp([skippedLine({ cwd: check.cwd, fp: check.fp })], folder, check, opts), null);
    const pass = line({ endedAt: iso(0) });
    assert.equal(skipStamp([pass, skippedLine({ endedAt: iso(5), cwd: check.cwd, fp: check.fp })], folder, check, opts).endedAt, iso(0));
    assert.equal(skipStamp([pass], folder, { ...check, label: "mobile-app: unit tests" }, opts), null);
    assert.equal(skipStamp([pass], folder, { ...check, cmd: "npm run test:unit" }, opts), null);
    assert.equal(skipStamp([pass], { ...folder, clean: false }, check, opts), null);
    for (const later of [line({ endedAt: iso(9), exit: 1, clean: false }), line({ endedAt: iso(9), outcome: "timed-out", exit: 124 })]) {
        assert.equal(skipStamp([pass, later], folder, check, opts), null, JSON.parse(later).outcome);
    }
    const elsewhere = line({ endedAt: iso(9), exit: 1, head: "9e8d7c6b5a4f" });
    assert.equal(skipStamp([pass, elsewhere], folder, check, opts).endedAt, iso(0), "a failure on another commit");
    const stoppedLater = line({ endedAt: iso(9), outcome: "stopped", exit: 143 });
    assert.equal(skipStamp([pass, stoppedLater], folder, check, opts).endedAt, iso(0), "a stopped run says nothing");
});

test("skipStamp: the stamp must come from the same folder, with the same code fingerprint", () => {
    const folder = { project: "mobile-app", head: "1a2b3c4d5e6f", clean: true };
    const check = { label: "mobile-app: integration suite", cmd: "npm run test:integration", cwd: "/srv/mobile-app/web", fp: "c0ffee" };
    const opts = { tz: "UTC", at: START + 60 * MINUTE };
    const pass = run({ endedAt: iso(0), cwd: check.cwd, fp: check.fp });
    assert.equal(skipStamp([pass], folder, check, opts).endedAt, iso(0));
    assert.equal(skipStamp([pass], folder, { ...check, cwd: "/srv/mobile-app/api" }, opts), null, "another folder");
    assert.equal(skipStamp([pass], folder, { ...check, fp: "beef" }, opts), null, "another fingerprint");
    assert.equal(skipStamp([pass], folder, { ...check, fp: null }, opts), null, "no fingerprint now");
    assert.equal(skipStamp([run({ endedAt: iso(0), cwd: check.cwd })], folder, check, opts), null, "no fingerprint on the pass");
    const failedElsewhere = run({ endedAt: iso(9), exit: 1, cwd: "/srv/mobile-app/api", fp: check.fp });
    assert.equal(skipStamp([pass, failedElsewhere], folder, check, opts).endedAt, iso(0), "a failure in another folder");
});

test("record and skipStamp: the command is stored with its secrets hidden, and only an equal hash or a plain old line stamps it", () => {
    const { commandKey } = commandKeys;
    const raw = 'npm test "--api-key=k1" --token k2';
    const row = record({ label: "mobile-app: unit tests", cwd: "/srv/mobile-app", queuedAt: START, endedAt: START, outcome: "ran", cmd: raw });
    assert.equal(row.cmd, 'npm test "--api-key=***" --token "***"');
    assert.equal(commandKey(row.cmd), row.cmd, "redacting the stored form again changes nothing");
    assert.equal(record({ label: "x: y", outcome: "lost", cmd: null }).cmd, null);
    const folder = { project: "mobile-app", head: "1a2b3c4d5e6f", clean: true };
    const check = { label: "mobile-app: unit tests", cmd: raw, cwd: "/srv/mobile-app", fp: "c0ffee" };
    const opts = { tz: "UTC", at: START + 60 * MINUTE };
    const line = (cmd, more = {}) => run({ label: check.label, cwd: check.cwd, fp: check.fp, endedAt: iso(0), cmd, ...more });
    // A line without the keyed hash of the command cannot tell two values of a hidden part apart, so it
    // stamps only a command with no hidden part; with the hash on both sides, the hashes decide.
    assert.equal(skipStamp([line(row.cmd)], folder, check, opts), null, "a redacted line without a hash");
    assert.equal(skipStamp([line(raw)], folder, check, opts), null, "a line written before redaction, without a hash");
    const hashed = (cmd, cmdKey) => line(cmd, { cmdKey });
    assert.equal(skipStamp([hashed(row.cmd, "aa11")], folder, { ...check, cmdKey: "aa11" }, opts)?.endedAt, iso(0), "equal hashes");
    assert.equal(skipStamp([hashed(row.cmd, "aa11")], folder, { ...check, cmdKey: "bb22" }, opts), null, "other hashes");
    assert.equal(skipStamp([hashed(row.cmd, "aa11")], folder, check, opts), null, "a job without a hash");
    const plain = { ...check, cmd: "npm test" };
    assert.equal(skipStamp([line("npm test")], folder, { ...plain, cmdKey: "cc33" }, opts)?.endedAt, iso(0), "an old plain line");
    assert.equal(skipStamp([line(row.cmd)], folder, plain, opts), null, "another command");
    const found = findStamp([line(raw)], folder, "k1", opts);
    assert.equal(found.stamp, null, "the hidden value is not found by --match");
    assert.equal(findStamp([line(raw)], folder, "unit", opts).text.includes("k1"), false, "nor printed");
});
