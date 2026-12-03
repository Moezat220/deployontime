// Which runs are security jobs, and which journal fields a security run keeps; pure functions, no tools.
import { test } from "node:test";
import assert from "node:assert/strict";
import "./security.testkit.mjs";

const { kindOf } = await import("./kinds.mjs");
const { journalFields, parseSecurityArgs, securityWords } = await import("./security.mjs");

test("kindOf: a free-form run label keeps the old order, deploy first; no word makes a security job, only a given kind", () => {
    assert.equal(kindOf("shop: release security check", "make all"), "deploy");
    assert.equal(kindOf("shop: secret scan", "make all"), "other");
    assert.equal(kindOf("shop: nightly", "npm audit --json"), "other");
    assert.equal(kindOf("shop: nightly", "osv-scanner scan source ."), "other");
    assert.equal(kindOf("shop: unit tests", "gitleaks git ."), "test");
    assert.equal(kindOf("shop: nightly", "make all", "security"), "security");
});

test("kindOf: security tests and a command with audit in a path stay kind test", () => {
    assert.equal(kindOf("shop: security tests", "npm test"), "test");
    assert.equal(kindOf("shop: nightly", "node --test tools/audit/log.test.mjs"), "test");
    assert.equal(kindOf("shop: nightly", "npx vitest run src/audit"), "test");
});

test("journalFields: the reason is given only for a run that ended with the scanner's own code", () => {
    const summary = { exit: 1, security: { secrets: 1 } };
    assert.deepEqual(journalFields(summary, { exit: 1, outcome: "ran" }), { security: { secrets: 1 }, reason: { class: "security" } });
    assert.deepEqual(journalFields(summary, { exit: 143, outcome: "stopped" }), { security: { secrets: 1 } });
    assert.deepEqual(journalFields({ exit: 4, security: {} }, { exit: 4, outcome: "ran" }), { security: {}, reason: { class: "not-checked" } });
    assert.deepEqual(journalFields(null, { exit: 1, outcome: "ran" }), {});
    assert.deepEqual(parseSecurityArgs(["security", "--offline"], { maxWaitMin: 60 }), {
        label: null, base: null, failOn: "high", offline: true, full: false, maxWait: 60,
    });
    assert.equal(parseSecurityArgs(["security", "--base", "main", "--full"], { maxWaitMin: 60 }).full, true);
    assert.deepEqual(securityWords({ base: "main", full: true }), ["security", "--base=main", "--full"]);
    assert.deepEqual(securityWords({ base: "main", failOn: "low", offline: true, maxWait: 0 }), [
        "security", "--base=main", "--fail-on=low", "--offline", "--max-wait=0",
    ]);
});
