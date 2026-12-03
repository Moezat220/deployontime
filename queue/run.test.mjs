// The steps of `run`, driven in this process with the stand-ins of run.testkit.mjs: planJob, the real deps, the
// journal writer, the failure reason and scheduled runs. The other steps have run-*.test.mjs files of their own.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir } from "./testkit.mjs";
import { CALM, countingJob, journal, MINUTE, NODE, NOW, runAt, sandbox, slots } from "./run.testkit.mjs";

const { EXIT, journalWriter, ownJobOf, planJob, realDeps, reasonOf, viaNested } = await import("./run.mjs");
const { reasonLine } = await import("./job-wrapper.mjs");
const { readHealth } = await import("./health.mjs");
const { DEFAULTS } = await import("./settings.mjs");
const { notify } = await import("./notify.mjs");
const { addNotice } = await import("./notices.mjs");
const { gitState } = await import("./git.mjs");
const { sleepMs } = await import("./timer.mjs");
const { watchChanges } = await import("./wake.mjs");

// ---- planJob ----

const passedRun = (fields = {}) => ({
    projectKey: "docs-site", label: "docs-site: build", cmd: "pnpm run build", kind: "build", outcome: "ran", exit: 0, runMin: 8,
    endedAt: new Date(NOW - 60 * MINUTE).toISOString(), ...fields,
});
const failedRun = (minutesAgo) => ({
    projectKey: "shop-api", label: "shop-api: unit tests", cmd: "pnpm test", cwd: "/srv/shop-api", outcome: "ran", exit: 4,
    head: "ab12cd34ef", fp: "f00d", endedAt: new Date(NOW - minutesAgo * MINUTE).toISOString(),
});
const request = (fields = {}) => ({
    label: "docs-site: build", command: "pnpm run build", maxRun: null, priority: false, afterFix: null, project: "docs-site",
    cwd: "/srv/docs-site", head: "ab12cd34ef", fingerprint: "f00d", queuedAt: NOW, tz: "UTC", ...fields,
});

test("planJob: the limit comes from the journal rows, and the details name it", () => {
    const rows = Array.from({ length: 5 }, () => passedRun());
    const plan = planJob(request(), DEFAULTS, rows);
    assert.deepEqual([plan.kind, plan.stem, plan.limit.limitMin, plan.refusal, plan.afterFixUsed], ["build", "pnpm run build", 12, null, false]);
    assert.deepEqual(plan.details, { kind: "build", stem: "pnpm run build", limitMin: 12, limitBasis: plan.limit.basis, fp: "f00d" });
    assert.equal(planJob(request({ maxRun: 45 }), DEFAULTS, rows).limit.basis, "the --max-run flag");
    assert.equal(planJob(request({ kind: "Deploy" }), DEFAULTS, []).kind, "deploy");
});

test("planJob: refuses a check that failed twice on unchanged code, unless --after-fix is given", () => {
    const rows = [failedRun(90), failedRun(30)];
    const asked = request({ label: "shop-api: unit tests", command: "pnpm test", project: "shop-api", cwd: "/srv/shop-api" });
    const refused = planJob(asked, DEFAULTS, rows);
    assert.equal(refused.refusal.reason.startsWith('same check failed twice on unchanged code: "shop-api: unit tests", commit ab12cd34, exit 4 at '), true);
    const allowed = planJob({ ...asked, afterFix: "raised the pool size" }, DEFAULTS, rows);
    assert.deepEqual([allowed.refusal, allowed.afterFixUsed, allowed.details.afterFix], [null, true, "raised the pool size"]);
    assert.deepEqual([planJob({ ...asked, fingerprint: "beef" }, DEFAULTS, rows).refusal, planJob(asked, DEFAULTS, []).refusal], [null, null]);
});

test("planJob: --kind security or release keeps the repeated-failure stop unless the command is the queue's own job", () => {
    const rows = [failedRun(90), failedRun(30)];
    const asked = request({ label: "shop-api: unit tests", command: "pnpm test", project: "shop-api", cwd: "/srv/shop-api" });
    for (const kind of ["security", "Security", "release"]) {
        assert.notEqual(planJob({ ...asked, kind }, DEFAULTS, rows).refusal, null, kind);
        assert.equal(planJob({ ...asked, kind, ownJob: true }, DEFAULTS, rows).refusal, null, `${kind}, the queue's own job`);
    }
    assert.notEqual(planJob({ ...asked, kind: "test", ownJob: true }, DEFAULTS, rows).refusal, null, "only those two kinds are let through");
});

test("ownJobOf: only this node running the queue's own scanner or release job", () => {
    const scanner = fileURLToPath(new URL("./security-scan.mjs", import.meta.url));
    const releaseJob = fileURLToPath(new URL("./release-job.mjs", import.meta.url));
    assert.equal(ownJobOf("security", [process.execPath, scanner, "--fail-on=high"]), true);
    assert.equal(ownJobOf("release", [process.execPath, releaseJob, "--top=/srv/shop"]), true);
    assert.equal(ownJobOf("security", [process.execPath, releaseJob]), false);
    assert.equal(ownJobOf("release", ["node", releaseJob]), false);
    assert.equal(ownJobOf("security", ["sh", "-c", "exit 1"]), false);
    assert.equal(ownJobOf("test", [process.execPath, scanner]), false);
    assert.equal(ownJobOf("constructor", [process.execPath, scanner]), false);
});

// ---- realDeps ----

test("realDeps: the real command reads git and stores notices through the same deps the tests replace", () => {
    const real = realDeps({ readHealth: () => CALM, notify: () => {}, after: () => null });
    assert.deepEqual([real.gitState, real.addNotice, real.signals], [gitState, addNotice, process]);
});

test("realDeps: a wait sleeps on a timer it can cut short, and watches its folders with watchChanges", () => {
    const real = realDeps({ readHealth: () => CALM, notify: () => {}, after: () => null });
    assert.deepEqual([real.sleep, real.watchFolders], [sleepMs, watchChanges]);
});

// ---- journalWriter ----

test("journalWriter: note() fills in the start, commit, wait and details, and finish() writes one line", () => {
    const box = sandbox();
    const writer = journalWriter({
        label: "docs-site: build", folder: "docs-site", cwd: box.work, priority: false, queuedAt: NOW,
        command: "pnpm run build", details: { kind: "build" }, file: box.ctx.files.journal, now: () => NOW + 3 * MINUTE,
        pid: 4321,
    });
    writer.note({ commit: { head: "ab12cd34ef", clean: true }, tally: { slots: 60_000 } });
    writer.note({ startedAt: NOW + MINUTE, details: { kind: "lint" } });
    writer.finish("ran", 0);
    writer.finish("ran", 1);
    const lines = journal(box);
    const facts = (line) => [line.outcome, line.exit, line.head, line.clean, line.waitBy.slots, line.runMin, line.kind, line.pid];
    assert.deepEqual(lines.map(facts), [["ran", 0, "ab12cd34ef", true, 1, 2, "lint", 4321]]);
});

// ---- scheduled runs ----

test("run: a run started by the schedule tick names its job in scheduled; a manual run's line has no such field", async () => {
    const box = sandbox(), job = countingJob(), label = "docs-site: nightly job";
    assert.equal((await runAt(box, job.args(label))).code, 0);
    assert.equal((await runAt(box, job.args(label), { env: { DOTIME_SCHEDULED: "0a1b2c3d" } })).code, 0);
    assert.equal((await runAt(box, job.args(label), { env: { DOTIME_SCHEDULED: "not-an-id" } })).code, 0);
    const [manual, scheduled, odd] = journal(box);
    assert.equal("scheduled" in manual, false);
    assert.equal(scheduled.scheduled, "0a1b2c3d");
    assert.equal("scheduled" in odd, false, "anything but 8 hex digits is no id");
    const { scheduled: id, ...rest } = scheduled;
    assert.deepEqual(Object.keys(rest), Object.keys(manual), "the field is the only difference");
    assert.equal(id, "0a1b2c3d");
});

test("run: a refused scheduled run keeps scheduled, and the job of a scheduled run does not get DOTIME_SCHEDULED", async () => {
    const box = sandbox(), job = countingJob(), label = "docs-site: nightly job";
    job.failWith(1);
    for (let n = 0; n < 2; n++) assert.equal((await runAt(box, job.args(label), { env: { DOTIME_SCHEDULED: "0a1b2c3d" } })).code, 1);
    assert.equal((await runAt(box, job.args(label), { env: { DOTIME_SCHEDULED: "0a1b2c3d" } })).code, EXIT.refused);
    assert.deepEqual(journal(box).map((line) => [line.outcome, line.scheduled]), [["ran", "0a1b2c3d"], ["ran", "0a1b2c3d"], ["refused", "0a1b2c3d"]]);
    const seen = join(tempDir("run-scheduled"), "seen");
    const args = ["run", "--label", "docs-site: env", "--", NODE, "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(seen)}, process.env.DOTIME_SCHEDULED ?? "none")`];
    process.env.DOTIME_SCHEDULED = "0a1b2c3d";
    try {
        assert.equal((await runAt(box, args, { env: { DOTIME_SCHEDULED: "0a1b2c3d" } })).code, 0);
    } finally { delete process.env.DOTIME_SCHEDULED; }
    assert.equal(readFileSync(seen, "utf8"), "none", "a run nested in it would count as scheduled too");
});

test("reasonOf: a pass gets no reason; a failure the class the wrapper sent, or unknown with where the output went", () => {
    const ran = { outcome: "ran" };
    const sent = reasonLine({ seen: true, found: { class: "network", sign: "ECONNRESET" } });
    assert.deepEqual(reasonOf(ran, { code: 0, signal: null, report: "" }), {});
    assert.deepEqual(reasonOf(ran, { code: 1, signal: null, report: sent }), { reason: { class: "network", sign: "ECONNRESET" } });
    assert.deepEqual(reasonOf(ran, { code: 1, signal: null, report: reasonLine({ seen: true, found: null }) }), { reason: { class: "unknown" } });
    for (const source of ["tty", "pipe", "other", "unread"]) {
        const got = reasonOf(ran, { code: 1, signal: null, report: reasonLine({ seen: false, source }) });
        assert.deepEqual(got, { reason: { class: "unknown", source } }, source);
    }
    assert.deepEqual(reasonOf(ran, { code: 1, signal: null, report: reasonLine({ seen: false }) }), { reason: { class: "unknown", source: "lost" } });
    assert.deepEqual(reasonOf(ran, { code: 1, signal: null, report: "" }), { reason: { class: "unknown", source: "lost" } });
    const stopped = { outcome: "stopped", signal: "SIGTERM" };
    assert.deepEqual(reasonOf(stopped, { code: null, signal: "SIGTERM", report: "" }), { reason: { class: "signal", sign: "SIGTERM" } });
    const byExit = { outcome: "stopped", signal: "SIGKILL" };
    const killed = reasonLine({ seen: true, found: { class: "memory", sign: "Killed" } });
    assert.deepEqual(reasonOf(byExit, { code: 137, signal: null, report: killed }), { reason: { class: "memory", sign: "Killed" } });
});

test("viaNested: a job whose nested run failed while it ran gets via nested; other jobs and passes are left as they are", () => {
    const started = Date.parse("2031-06-09T12:00:00.000Z");
    const at = (minutes) => new Date(started + minutes * 60_000).toISOString();
    const inner = { nested: true, parentPid: 4100, outcome: "ran", exit: 1, endedAt: at(2) };
    const reason = { reason: { class: "test", sign: "# fail" } };
    assert.deepEqual(viaNested(reason, { pid: 4100, startedAt: started, rows: [inner] }),
        { reason: { class: "test", sign: "# fail", via: "nested" } });
    assert.deepEqual(viaNested(reason, { pid: 4200, startedAt: started, rows: [inner] }), reason, "nested in another job");
    assert.deepEqual(viaNested(reason, { pid: 4100, startedAt: started + 3 * 60_000, rows: [inner] }), reason, "before this job");
    assert.deepEqual(viaNested(reason, { pid: 4100, startedAt: started, rows: [{ ...inner, exit: 0 }] }), reason, "it passed");
    assert.deepEqual(viaNested({}, { pid: 4100, startedAt: started, rows: [inner] }), {});
    assert.deepEqual(viaNested(reason, { pid: 4100, startedAt: started, journalFile: "/nonexistent/journal.jsonl" }), reason);
});
