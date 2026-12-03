// A group left behind: what a job that kills its wrapper leaves is stopped before the slot is freed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pidIn, until } from "./testkit.mjs";
import { journal, makeDeps, NODE, sandbox, settle, slots } from "./run.testkit.mjs";

const { runCommand } = await import("./run.mjs");
const { alive } = await import("./proctree.mjs");

// ---- a group left behind ----

/** A job that saves its pid, kills its wrapper and goes on as `sleep 47`; with ignoreTerm it ignores TERM as well. */
const killsWrapper = (pidFile, { ignoreTerm = false } = {}) =>
    ["sh", "-c", `echo $$ > ${JSON.stringify(pidFile)}; kill -9 $PPID; ${ignoreTerm ? "trap '' TERM; " : ""}exec sleep 47`];

test("run: a job that kills its wrapper leaves no live process in its group once run returns, and a waiting run starts after", async () => {
    const box = sandbox({ slots: 1 }), pidFile = join(box.work, "job.pid"), seen = join(box.work, "seen");
    const d = makeDeps(box);
    const first = settle(runCommand(["run", "--label", "shop-api: e2e", "--max-run", "0.2", "--", ...killsWrapper(pidFile)], box.ctx, d.deps));
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "");
    const job = pidIn(pidFile);
    // The second run notes, as it starts, whether the first one's command still lives.
    const check = `const alive = (p) => { try { process.kill(p, 0); return true; } catch { return false; } }; `
        + `require("node:fs").writeFileSync(${JSON.stringify(seen)}, alive(${job}) ? "alive" : "gone")`;
    const second = settle(runCommand(["run", "--label", "docs-site: lint", "--", NODE, "-e", check], box.ctx, makeDeps(box).deps));
    assert.equal(await first.result, 1);
    await until(() => !alive(job), 1500);
    assert.equal(await second.result, 0);
    assert.equal(readFileSync(seen, "utf8"), "gone", "the second run started only once the first one's command was stopped");
    const [line] = journal(box);
    assert.deepEqual([line.outcome, line.signal, line.leftInGroup], ["stopped", "SIGKILL", { stoppedBy: "SIGTERM" }]);
    const leftLine = 'left behind: processes of "shop-api: e2e" were still in its group after it ended; stopped with TERM';
    assert.equal(d.said.includes(leftLine), true, d.said.join("\n"));
});

test("run: what a killed wrapper leaves that ignores TERM gets KILL after the grace, before the slot is freed", async () => {
    const box = sandbox({ slots: 1 }), pidFile = join(box.work, "job.pid");
    const d = makeDeps(box);
    const run = settle(runCommand(["run", "--label", "shop-api: e2e", "--", ...killsWrapper(pidFile, { ignoreTerm: true })], box.ctx, d.deps));
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "");
    const job = pidIn(pidFile);
    await until(() => run.done, 5000);
    await until(() => !alive(job), 1500);
    assert.deepEqual([journal(box)[0].leftInGroup, slots(box)], [{ stoppedBy: "SIGKILL" }, []]);
    const leftLine = 'left behind: processes of "shop-api: e2e" were still in its group after it ended; stopped with KILL, 0.25 s after TERM';
    assert.equal(d.said.includes(leftLine), true, d.said.join("\n"));
});
