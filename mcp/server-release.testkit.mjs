// What the queue_release tests share: a sandbox repository whose deploy writes the commit to a temp folder "live",
// and a release job started through the server.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { cleanEnv, fakeGitleaks, makeRepo, tempDir, track, until } from "../queue/testkit.mjs";
import { jobsFolder, NODE, WIDE_OPEN } from "./server.testkit.mjs";

const { queueArgs } = await import("./tools.mjs");
const { createJob, jobFiles } = await import("./jobs.mjs");

// ---- queue_release ----

// A fake target for `dotime-queue release`: nothing real is deployed. The deploy writes the commit it was handed to
// live/current.txt, and verify passes once that file is there. gitleaks is a fake that finds nothing.
export const RELEASE_DEPLOY = `require("node:fs").writeFileSync(require("node:path").join(__dirname, "current.txt"), `
    + "process.env.DOTIME_RELEASE_COMMIT);\n";
export const RELEASE_VERIFY = `process.exit(require("node:fs").existsSync(require("node:path").join(__dirname, "current.txt")) ? 0 : 1);\n`;

/** A state folder, a fake target, a repository "shop" with dotime.release.json committed, and a fake gitleaks first
 *  on PATH. */
export function releaseSandbox(config = {}) {
    const home = tempDir("mcp-release-home");
    writeFileSync(join(home, "config.json"), JSON.stringify({ pollMs: 60, ...config, health: WIDE_OPEN, limits: { killGraceMs: 250 } }));
    const live = tempDir("mcp-release-live");
    writeFileSync(join(live, "deploy.cjs"), RELEASE_DEPLOY);
    writeFileSync(join(live, "verify.cjs"), RELEASE_VERIFY);
    const release = { deploy: [NODE, join(live, "deploy.cjs")], verify: { command: [NODE, join(live, "verify.cjs")], tries: 1, everySec: 1 } };
    const repo = makeRepo(join(tempDir("mcp-release-repo"), "shop"), { "notes.txt": "first\n", "dotime.release.json": JSON.stringify(release) });
    const bin = tempDir("mcp-release-bin");
    fakeGitleaks(bin);
    const PATH = [bin, dirname(NODE), "/usr/bin", "/bin"].join(":");
    return { home, repo, live, env: cleanEnv(home, { PATH }) };
}

/** Starts queue_release, registers its runner's process group for cleanup, and gives its id. */
export async function releaseJob(server, box, args, meta) {
    const started = await server.call("queue_release", { cwd: box.repo, ...args }, meta);
    assert.equal(started.isError ?? false, false, JSON.stringify(started));
    const id = started.structuredContent?.jobId ?? started.taskId;
    const pidFile = jobFiles(jobsFolder(box), id).pid;
    await until(() => existsSync(pidFile));
    track(JSON.parse(readFileSync(pidFile, "utf8")).runnerPid, { group: true });
    return { id, started };
}

/** A release job of this server whose runner and queue process are gone, as after a restart. more: fields of the
 *  request, and exit: the exit file to write, for one that ended without a release exit code. */
export function goneReleaseJob(box, id, { exit = null, ...more } = {}) {
    const gone = Number(spawnSync(NODE, ["-e", "console.log(process.pid)"], { encoding: "utf8" }).stdout);
    const at = Date.now() - 60_000;
    const words = ["release"];
    const files = createJob(jobsFolder(box), id, {
        v: 1, id, label: "shop: release", command: ["dotime-queue", ...words], cwd: box.repo, queueArgs: words, kind: "release", createdAt: at, ...more,
    });
    writeFileSync(files.pid, JSON.stringify({ runnerPid: gone, runnerStartedAt: at, queuePid: gone, startedAt: at }));
    if (exit) writeFileSync(files.exit, JSON.stringify({ ...exit, endedAt: Date.now() }));
    return files;
}
