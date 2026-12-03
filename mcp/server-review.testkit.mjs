// What the queue_review tests share: a review command written here whose plan comes from a JSON file, a sandbox
// repository whose committed dotime.release.json names it, and readers of its calls and of the review job's result.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { cleanEnv, makeRepo, tempDir } from "../queue/testkit.mjs";
import { jobsFolder, jobUntil, NODE, trackRunner, WIDE_OPEN } from "./server.testkit.mjs";

const { queueArgs } = await import("./tools.mjs");
const { createJob } = await import("./jobs.mjs");

// ---- queue_review ----

// The review command of the sandbox: the queue brings no reviewer. It is committed as scripts/review.cjs and reads
// what to do from a plan file outside the repository, named in FAKE_REVIEW_PLAN, so another plan never changes the
// commit or the tree. plan.write: an object merged into a pass verdict for the commit it was handed, or false for no
// verdict file at all; plan.hang: it writes its pid beside the plan and waits until it is stopped; plan.waitFor: it
// writes its pid and ends only once that file is there. Each call is logged beside the plan.
export const REVIEW_COMMAND = `const fs = require("node:fs");
const planFile = process.env.FAKE_REVIEW_PLAN;
const plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
fs.appendFileSync(planFile + ".calls", JSON.stringify({ argv: process.argv.slice(2), base: process.env.DOTIME_REVIEW_BASE }) + "\\n");
const verdict = { commit: process.env.DOTIME_REVIEW_COMMIT, verdict: "pass", findings: [], ...plan.write };
if (plan.write) fs.writeFileSync(process.env.DOTIME_REVIEW_VERDICT, JSON.stringify(verdict));
if (plan.hang || plan.waitFor) fs.writeFileSync(planFile + ".pid", String(process.pid));
if (plan.hang) setInterval(() => {}, 1000);
if (plan.waitFor) { const timer = setInterval(() => { if (fs.existsSync(plan.waitFor)) clearInterval(timer); }, 20); }
`;

/** A state folder and a repository "shop" that holds the review command and, as its commit, dotime.release.json with
 *  review.command. plan: the first plan; words: more words of review.command; release: the whole committed file in
 *  place of that one, or null for none. */
export function reviewSandbox({ plan = { write: {} }, config = {}, words = [], release } = {}) {
    const home = tempDir("mcp-review-home");
    writeFileSync(join(home, "config.json"), JSON.stringify({ pollMs: 60, ...config, health: WIDE_OPEN, limits: { killGraceMs: 250 } }));
    const planFile = join(tempDir("mcp-review-plan"), "plan.json");
    writeFileSync(planFile, JSON.stringify(plan));
    const committed = release === undefined ? { deploy: ["true"], review: { command: [NODE, "scripts/review.cjs", ...words] } } : release;
    const repo = makeRepo(join(tempDir("mcp-review-repo"), "shop"), {
        "notes.txt": "first\n", "scripts/review.cjs": REVIEW_COMMAND, ...(committed ? { "dotime.release.json": JSON.stringify(committed) } : {}),
    });
    return { home, repo, planFile, env: cleanEnv(home, { FAKE_REVIEW_PLAN: planFile }) };
}
export const reviewCalls = (box) => {
    try { return readFileSync(`${box.planFile}.calls`, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
};

/** A finished review job of this server whose queue process is gone: writes its files and gives the journal line of
 *  that process, for the test to write. head: the commit of the line; request: more fields of the stored request;
 *  fields: more fields of the line; exit: the exit code of the job and of the line; at: when it was made. */
export function finishedReview(box, id, { head, request = {}, fields = {}, exit = 0, at = Date.now() - 60_000 }) {
    const iso = (ms) => new Date(ms).toISOString();
    const gone = Number(spawnSync(NODE, ["-e", "console.log(process.pid)"], { encoding: "utf8" }).stdout);
    const files = createJob(jobsFolder(box), id, {
        v: 1, id, label: "shop: review", command: ["dotime-queue", "review"], cwd: box.repo, queueArgs: ["review"], kind: "review", createdAt: at,
        ...request,
    });
    writeFileSync(files.pid, JSON.stringify({ runnerPid: gone, runnerStartedAt: at, queuePid: gone, startedAt: at }));
    writeFileSync(files.exit, JSON.stringify({ exit, signal: null, endedAt: at + 2000 }));
    return {
        v: 1, label: "shop: review", project: "shop", queuedAt: iso(at + 500), endedAt: iso(at + 1500), exit, head, clean: true, pid: gone,
        kind: "review", cmd: "node review-run.mjs --fail-on=high -- node scripts/review.cjs", runMin: 0, ...fields,
    };
}

/** Starts queue_review, registers its runner's process group for cleanup, and gives its id. */
export async function reviewJob(server, box, args, meta) {
    const started = await server.call("queue_review", { cwd: box.repo, ...args }, meta);
    assert.equal(started.isError ?? false, false, JSON.stringify(started));
    const id = started.structuredContent?.jobId ?? started.taskId;
    await trackRunner(box, id);
    return { id, started };
}
/** Starts queue_review and waits for its end: { id, done, info } with the queue_job result and its fields. */
export async function reviewDone(server, box, args) {
    const { id } = await reviewJob(server, box, args);
    const done = await jobUntil(server, id);
    return { id, done, info: done.structuredContent };
}
