#!/usr/bin/env node
// The dotime-queue command. `run` waits for a slot and runs one job under a run limit; `status` shows slots, line
// and gate; `passed` looks up a pass stamp; `history` sums up the journal; `flaky` lists the checks that passed and
// failed on one commit; `reasons` counts the failures by why they failed; `security` runs the secret and dependency
// scanners as one job; `review` runs the project's own review command as one job and reads its verdict; `release`
// ships one commit after its checks pass, and `releases` lists the releases of a repository; `setup` puts the queue
// instruction into a project's agent files; `integrate`, `discard` and `worktrees` handle the worktrees of isolated runs; `schedule`
// adds, lists and changes scheduled jobs, starts the ones that are due on each tick, and installs that tick; `cancel`
// takes a waiting or running job out of the queue by its pid. queue/README.md describes each in full.
//
// The status view is in cli-status.mjs, the report commands in cli-reports.mjs, setup in cli-setup.mjs, and the two
// print functions they share in cli-print.mjs; this file reads the command line and hands each command its deps.
import { capacityOf, isMainModule, loadSettings, paths, timeZone } from "./settings.mjs";
import { privateState } from "./statedir.mjs";
import { commandHash } from "./redact.mjs";
import { cachedHealth, readHealth } from "./health.mjs";
import { gitState, repoTop } from "./git.mjs";
import { cmdString } from "./commands.mjs";
import { SKIPPABLE_KINDS } from "./journal.mjs";
import { notify } from "./notify.mjs";
import { folderProject } from "./project.mjs";
import { flagError, USAGE } from "./args.mjs";
import { EXIT, jobFolder, realDeps, runCommand, skipFor } from "./run.mjs";
import { cmdDiscard, cmdIntegrate, cmdWorktrees } from "./integrate.mjs";
import { cmdReview } from "./review.mjs";
import { cmdSecurity } from "./security.mjs";
import { cmdRelease, cmdReleases } from "./release.mjs";
import { fingerprint } from "./fingerprint.mjs";
import { kindOf } from "./kinds.mjs";
import { afterMinutes } from "./timer.mjs";
import { spawn as spawnProcess } from "node:child_process";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { localWall, localZone } from "./cron.mjs";
import { cmdSchedule, newId } from "./schedule.mjs";
import { cmdCancel } from "./cancel.mjs";
import { OWNER, processGone } from "./slots.mjs";
import { makeLog, runProgram, stableNode, tickEnv, tickInstalled } from "./tick-install.mjs";
import { out, say } from "./cli-print.mjs";
import { cmdStatus } from "./cli-status.mjs";
import { cmdFlaky, cmdHistory, cmdPassed, cmdReasons } from "./cli-reports.mjs";
import { cmdSetup, setupGateLines } from "./cli-setup.mjs";

export { cmdStatus, statusLines, statusView, stoppingLine } from "./cli-status.mjs";
export { cmdFlaky, cmdReasons, historyLines, historyRow } from "./cli-reports.mjs";
export { cmdSetup, setupGateLines } from "./cli-setup.mjs";

const CLI_FILE = fileURLToPath(import.meta.url);

/** Runs one subcommand and resolves with its exit code. Nothing in here or below ends the process: the one call of
 *  process.exit() is at the end of this file. */
export async function main(args = process.argv.slice(2)) {
    if (args[0] === "help" || args[0] === "--help") {
        out(USAGE);
        return 0;
    }
    const command = args.length ? args[0] : "status";
    // integrate and discard take a job id first, and read their own flags.
    // schedule reads the flags of its own sub-commands, and cancel takes a pid and no flags.
    const ownFlags = ["run", "integrate", "discard", "schedule", "cancel"].includes(command);
    const badFlag = ownFlags ? null : flagError([command, ...args.slice(1)]);
    if (badFlag) {
        say(badFlag);
        return EXIT.usage;
    }
    // setup reads the settings only for the health gate, and never writes the state folder.
    if (command === "setup") {
        const gate = () => setupGateLines(loadSettings(), paths().config);
        return cmdSetup(args, { gate });
    }
    // The settings, the state folder and the zone are read once here and handed to the command. The current folder
    // is read only by the commands that use it, so status and history still work in a folder that was removed, and
    // `run` reads it only after its arguments were found valid.
    // Every command below may write state, so the state folder is made private first (see statedir.mjs).
    if (privateState(paths().home).foreign) return 1;
    const settings = loadSettings();
    const ctx = { settings, files: paths(), tz: timeZone(), capacity: capacityOf(settings) };
    if (command === "status") return cmdStatus(ctx);
    if (command === "passed") return cmdPassed(args, ctx);
    if (command === "history") return cmdHistory(args, ctx);
    if (command === "flaky") return cmdFlaky(args, ctx);
    if (command === "reasons") return cmdReasons(args, ctx);
    if (command === "worktrees") return cmdWorktrees(ctx, { print: out });
    if (command === "schedule") return cmdSchedule(args.slice(1), ctx.files, scheduleDeps(ctx, localZone()));
    if (command === "discard") return cmdDiscard(args, ctx, { say });
    if (command === "cancel") return cmdCancel(args, ctx, { say, print: out });
    if (command === "security") {
        const run = (runArgs, more) => runCommand(runArgs, more, runDeps(ctx));
        return cmdSecurity(args, ctx, { say, cwd: () => process.cwd(), run });
    }
    if (command === "review") {
        const run = (runArgs, more) => runCommand(runArgs, more, runDeps(ctx));
        return cmdReview(args, ctx, { say, out, cwd: () => process.cwd(), run });
    }
    if (command === "release") {
        const run = (runArgs, more) => runCommand(runArgs, more, runDeps(ctx));
        return cmdRelease(args, ctx, {
            say, print: out, cwd: () => process.cwd(), gitState, repoTop, now: Date.now, run,
            notify: (title, message) => notify(title, message, { env: process.env, logFile: ctx.files.notifyLog }),
            wouldSkip: (check, where) => wouldSkip(check, where, ctx),
        });
    }
    if (command === "releases") return cmdReleases(args, ctx, { say, print: out, cwd: () => process.cwd(), repoTop });
    if (command === "integrate") {
        const read = jobFolder({}, { cwd: () => process.cwd() });
        if (read.error) {
            say("integrate: the current folder was removed; run integrate in a folder of the repository");
            return EXIT.usage;
        }
        const run = (runArgs, more) => runCommand(runArgs, { ...ctx, ...more }, runDeps(ctx));
        return cmdIntegrate(args, { ...ctx, cwd: read.cwd }, { say, run });
    }
    return runCommand(args, ctx, runDeps(ctx));
}

/** For `release --dry-run`: whether `run` would skip a check of the release now, as { skip, why }, by skipFor() with
 *  the same words a release gives it, and the same keyed hash of them (cmdKey) that `run` compares stamps on.
 *  check: { label, command, kind }, kind given only for one of the queue's own jobs (review); where: { top, commit,
 *  rows }. */
export function wouldSkip({ label, command, kind }, { top, commit, rows }, { settings, files, tz }) {
    const line = cmdString(command);
    const job = {
        kind: kindOf(label, line, kind), kindGiven: kind !== undefined, label, command: line, cmdKey: commandHash(files.home, line), cwd: top,
        fingerprint: fingerprint(top, command, settings.outputDirs),
        folderProject: folderProject(top), commit, noSkip: false, at: Date.now(), tz,
    };
    const stamp = skipFor(job, rows);
    if (stamp) return { skip: true, why: `passed on commit ${String(stamp.head).slice(0, 8)}` };
    return { skip: false, why: SKIPPABLE_KINDS.includes(job.kind) ? "" : `kind ${job.kind} is never skipped` };
}

/** The deps of `schedule`: the real clock, the wall clock and zone of this computer, this process as the owner of
 *  the lock, the started runs as `node cli.mjs run`, and for install the user's home folder, launchctl and systemctl.
 *  env: the environment the runs and the tick get. */
export function scheduleDeps({ files }, zone, env = process.env) {
    const node = process.execPath;
    const install = {
        platform: process.platform, userHome: homedir(), uid: process.getuid?.(), run: runProgram, makeLog,
        where: { node: stableNode(node, env.PATH), cli: CLI_FILE, env: tickEnv(env, files.home), log: files.tickLog },
    };
    return {
        now: Date.now, wall: localWall, zone, uid: process.getuid?.(), owner: OWNER,
        isGone: (entry) => processGone(entry),
        pause: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms), newId,
        cwd: () => process.cwd(), print: out, say, spawn: spawnProcess, env, node, cli: CLI_FILE,
        notify: (title, message) => notify(title, message, { env, logFile: files.notifyLog }),
        installed: () => tickInstalled(install.where, install), install,
    };
}

/** The deps `run` uses. Its health reading is shared between jobs that wait at the same time, one per poll, and is
 *  taken with the gate limits, as for `status`. readHealth({ liveCpu }) asks for the live CPU reading as well, as a
 *  waiter does that may take an extra slot. read: the reading behind the shared one. */
export function runDeps({ settings, files }, read = readHealth) {
    const readGateHealth = (options) => read({ ...options, limits: settings.health });
    return realDeps({
        readHealth: (asked = {}) => cachedHealth(files.healthCache, settings.pollMs, readGateHealth, Date.now, asked),
        notify: (title, message) => notify(title, message, { env: process.env, logFile: files.notifyLog }),
        after: afterMinutes,
    });
}

if (isMainModule(import.meta.url)) process.exit(await main());
