#!/usr/bin/env node
// The dotime-queue command. `run` waits for a slot and runs one job under a run limit; `status` shows slots, line
// and gate; `passed` looks up a pass stamp; `history` sums up the journal; `flaky` lists the checks that passed and
// failed on one commit; `reasons` counts the failures by why they failed; `security` runs the secret and dependency
// scanners as one job; `review` runs the project's own review command as one job and reads its verdict; `release`
// ships one commit after its checks pass, and `releases` lists the releases of a repository; `setup` puts the queue
// instruction into a project's agent files; `integrate`, `discard` and `worktrees` handle the worktrees of isolated runs; `schedule`
// adds, lists and changes scheduled jobs, starts the ones that are due on each tick, and installs that tick; `cancel`
// takes a waiting or running job out of the queue by its pid. queue/README.md describes each in full.
import { capacityOf, isMainModule, loadSettings, paths, timeZone } from "./settings.mjs";
import { privateState } from "./statedir.mjs";
import { commandHash, oneLine, printable } from "./redact.mjs";
import { clockTime, minutesSince } from "./clock.mjs";
import { blockText as gateText, extraInQuestion, gateReason, inExtraSlot, slotRoom, takenText } from "./gate.mjs";
import { cachedHealth, healthVerdict, readHealth, savedCpuTimes } from "./health.mjs";
import { gitState, isRepository, repoTop } from "./git.mjs";
import { cmdString } from "./commands.mjs";
import { findStamp, historyWindow, SKIPPABLE_KINDS, summarize } from "./journal.mjs";
import { reportRows, stampFromWindow } from "./journal-window.mjs";
import { flakyChecks, flakyCounts, flakyLines } from "./flaky.mjs";
import { REASONS_DAYS, reasonsLines, reasonsReport } from "./reasons.mjs";
import { notify } from "./notify.mjs";
import { markerOf } from "./nested.mjs";
import { folderProject } from "./project.mjs";
import { flagError, opt, USAGE } from "./args.mjs";
import { applyPlan, blockText, mcpLines, planFolder } from "./setup.mjs";
import { EXIT, jobFolder, realDeps, roomHint, runCommand, skipFor } from "./run.mjs";
import { cmdDiscard, cmdIntegrate, cmdWorktrees } from "./integrate.mjs";
import { cmdReview } from "./review.mjs";
import { cmdSecurity } from "./security.mjs";
import { cmdRelease, cmdReleases } from "./release.mjs";
import { fingerprint } from "./fingerprint.mjs";
import { kindOf } from "./kinds.mjs";
import { afterMinutes } from "./timer.mjs";
import { DAY, MINUTE } from "./units.mjs";
import { spawn as spawnProcess } from "node:child_process";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { localWall, localZone } from "./cron.mjs";
import { cmdSchedule, newId } from "./schedule.mjs";
import { cmdCancel } from "./cancel.mjs";
import { OWNER, processGone, snapshot } from "./slots.mjs";
import { makeLog, runProgram, stableNode, tickEnv, tickInstalled } from "./tick-install.mjs";

const CLI_FILE = fileURLToPath(import.meta.url);

// A nested run belongs to a job only when it names that job's slot or note, pid and start time: a later job in the
// same slot is another job.
const insideOf = (entry, h) => !!h.file && entry.outer === markerOf(h.file) && entry.outerPid === h.pid
    && entry.outerBorn === h.born;

/** The lines `status` prints. gate: the reason the gate is shut, or "". max: the base slot count. capacity, when
 *  given, is the plan of capacityPlan(): the slots line then ends with its reason. room, when given,
 *  is the slotRoom() answer: an open gate then also says why an extra slot is free. A job in an extra slot, one whose
 *  slot file is numbered max or higher, says so, and the count names the base and extra slots apart while any job
 *  holds one. nested: the nested runs, each
 *  shown under the job whose slot or note, pid and start time it names in outer, outerPid and outerBorn, so a nested
 *  run inside a nested run is shown one step further in; they hold no slot and are not counted. One that waits for a
 *  place under its parent says so; its minutes count from when it began to wait, and once it runs, from when it
 *  started. */
export function statusLines({ holders, queue, nested = [], gate, max, room = null, capacity = null, now = Date.now(), tz = "UTC" }) {
    const why = capacity ? `; ${capacity.reason}` : "";
    const lines = [`slots: ${takenText(holders, max)}, ${queue.length} waiting${why}`];
    for (const h of holders) {
        if (h.stopping) {
            lines.push(stoppingLine(h, tz));
            continue;
        }
        const began = h.startedAt ?? h.at;
        const ranMin = (now - began) / MINUTE;
        const facts = [`pid ${h.pid}`];
        if (inExtraSlot(h, max)) facts.push("extra slot");
        if (h.kind) facts.push(`kind ${h.kind}`);
        facts.push(`${minutesSince(began, now)} min so far`);
        if (h.limitMin == null) facts.push("limit unknown");
        else {
            facts.push(`limit ${h.limitMin} min`);
            if (h.priority) facts.push(`priority (warning at ${h.limitMin} min, stop at ${h.killMin} min)`);
            facts.push(`${Math.max(0, Math.round((h.killMin ?? h.limitMin) - ranMin))} min left`);
            if (h.longRunMin && ranMin > h.longRunMin) facts.push(`past the ${h.longRunMin} min long-run mark`);
        }
        lines.push(`running "${h.label}": ${facts.join(", ")}`);
        nestedLines(h, nested, now, 1, lines);
    }
    queue.forEach((q, i) => {
        const priority = q.priority ? ", priority" : "";
        lines.push(`waiting ${i + 1} "${q.label}": pid ${q.pid}, ${minutesSince(q.at, now)} min so far${priority}`);
    });
    lines.push(gate ? `gate: shut; ${gate}` : room?.why ? `gate: open; ${room.why}` : "gate: open");
    return lines;
}

/** The line of a slot held while what its gone holder left in its process group is stopped (see snapshot()). */
export function stoppingLine(h, tz = "UTC") {
    const at = (ms, unknown) => (Number.isFinite(ms) ? clockTime(ms, tz) : unknown);
    const stop = h.stop ?? {};
    const kill = Number.isFinite(stop.killAt) ? `KILL at ${at(stop.killAt)}` : `KILL due ${at(stop.killDue, "after the grace")}`;
    return `stopping what "${h.label}" left in group ${h.pgid}: TERM at ${at(stop.termAt, "a moment ago")}, ${kill}`;
}

// The nested runs inside parent, each followed by its own, depth steps in. A run is shown once at most.
function nestedLines(parent, nested, now, depth, lines, shown = new Set()) {
    for (const n of nested.filter((entry) => insideOf(entry, parent) && !shown.has(entry))) {
        shown.add(n);
        const ran = `${minutesSince(n.startedAt ?? n.at, now)} min so far`;
        const state = n.waiting ? `waiting for a nested place under "${parent.label}"` : "no slot of its own";
        lines.push(`${"  ".repeat(depth)}nested "${n.label}": pid ${n.pid}, ${ran}, ${state}`);
        nestedLines(n, nested, now, depth + 1, lines, shown);
    }
}

/** One line of `history` for a project's totals; lost counts the runs cut off by a restart or a dead queue process.
 *  Cancelled jobs (dotime-queue cancel) are named only when there are any.
 *  Skipped jobs are named only when there are any, with the run time of the passing runs they relied on as the time
 *  saved. flaky: the number of flaky checks in the range. scheduled:
 *  the jobs the schedule tick started; the tick's missed and busy lines are named only when there are any. */
export function historyRow(name, t, flaky = 0) {
    const gates = Object.entries(t.waitBy).map(([gate, min]) => `${gate} ${min} min`).join(", ") || "nothing";
    const cancelled = t.cancelled ? `, cancelled ${t.cancelled}` : "";
    const skipped = t.skipped ? `, skipped ${t.skipped} (saved ${t.savedMin} min)` : "";
    const tick = `${t.missed ? `, missed ${t.missed}` : ""}${t.busy ? `, busy ${t.busy}` : ""}`;
    return `${name}: jobs ${t.jobs}, failed ${t.failed}, stopped ${t.stopped}, timed out ${t.timedOut}, `
        + `refused ${t.refused}, gave up ${t.gaveUp}, lost ${t.lost ?? 0}${cancelled}${skipped}, flaky ${flaky}, scheduled ${t.scheduled ?? 0}${tick}; `
        + `waited: jobs ${t.waited}, sum ${t.waitMinTotal} min, clock ${t.waitWallMin} min, `
        + `clock with no job running ${t.blockedOnlyMin} min, `
        + `median ${t.waitMedian} min, p90 ${t.waitP90} min; held by: ${gates}`;
}

/** The lines of `history` for journal lines over a range from historyWindow(): the title, then, when there were
 *  jobs, the all-projects row and one row per project. The flaky count of a row is the checks that passed and failed
 *  on one commit with runs ended in the range. */
export function historyLines(lines, range) {
    const { all, byProject } = summarize(lines, range.from, range.to);
    const flaky = flakyCounts(flakyChecks(lines, { from: range.from, now: range.to }));
    const out = [`history: ${range.title}, jobs ${all.jobs}`];
    if (!all.jobs && !all.missed && !all.busy) return { all, byProject, lines: out };
    out.push(historyRow("all projects", all, flaky.all));
    for (const [name, t] of Object.entries(byProject)) out.push(historyRow(name, t, flaky.byProject[name] ?? 0));
    return { all, byProject, lines: out };
}

// Everything the commands print goes through printable(): a label, a command or a job's line may hold another
// program's words, and their control characters must not reach the terminal of the agent that reads them. A report
// line built from stored rows (status, passed, history, flaky, reasons) also goes through oneLine(), so a label with a
// line break in an old journal row or slot file stays on the one line it belongs to.
const say = (text) => process.stderr.write(`dotime-queue: ${printable(text)}\n`);
const out = (text = "") => console.log(printable(text));
const DAYS_ERROR = "--days: needs a whole number of days, 1 or more";

/** What `status` and `queue_status` show: { holders, queue, nested, gate, capacity, lines }. ctx: { settings, files,
 *  capacity }; capacity is the plan of capacityPlan(), capacityOf(settings) when not given. read is the health
 *  reading; it is handed { limits }, as for `run`, and the CPU times saved with the shared reading as cpuSince, which
 *  status reads but never saves. The one thing status writes is the lost line of a run that was cut off, and it frees
 *  that run's slot (see lost.mjs). Only while a job waits in line, the base slots are taken and an extra slot is left
 *  is it also handed liveCpu, so the live CPU reading, which can take a second, is taken only when it decides whether
 *  the next job may start. While nobody waits, no extra slot is in question, and the gate line says it is judged
 *  once a job waits. */
export function statusView({ settings, files, tz, capacity = capacityOf(settings) }, read = readHealth, now = Date.now) {
    const { holders, queue, nested } = snapshot({ dirs: files, graceMs: settings.limits.killGraceMs });
    const cpuSince = savedCpuTimes(files.healthCache);
    const extra = queue.length > 0 && extraInQuestion(holders, capacity);
    const reading = read({ limits: settings.health, cpuSince, ...(extra ? { liveCpu: true } : {}) });
    const health = healthVerdict(reading, settings.health);
    const busyCpuPct = extra ? reading.busyCpuPct : null;
    const room = slotRoom({ holders, nested, busyCpuPct, cpuAsked: extra, now: now() }, capacity);
    const gate = gateReason({ holders, health, room, base: capacity.base }, room.max);
    const lines = statusLines({ holders, queue, nested, gate, max: capacity.base, room, capacity, now: now(), tz });
    return { holders, queue, nested, gate, capacity, lines };
}

/** Prints `status` and returns 0. deps: { readHealth, print }; see statusView(). */
export function cmdStatus(ctx, { readHealth: read = readHealth, print = out } = {}) {
    for (const line of statusView(ctx, read).lines) print(oneLine(line));
    return 0;
}

/** Prints the pass stamp of the folder in --cwd, else of the current folder, and returns 0, or 1 when there is none.
 *  A current folder that was removed is a usage error, with a line that points to --cwd. */
function cmdPassed(args, { settings, files, tz }) {
    const read = jobFolder({ cwd: opt(args, "--cwd") || undefined }, { cwd: () => process.cwd() });
    if (read.error) {
        say("the current folder was removed; run passed from a folder that exists, or name one with --cwd <dir>");
        return EXIT.usage;
    }
    const { cwd } = read;
    const commit = gitState(cwd);
    const folder = { project: folderProject(cwd), ...commit, repository: commit.head !== null || isRepository(cwd) };
    const found = stampFromWindow(files.journal, settings, (rows) => findStamp(rows, folder, opt(args, "--match") || "", { tz }), { tz });
    if (found.warning) say(found.warning);
    out(oneLine(found.text));
    return found.stamp ? 0 : 1;
}

function cmdHistory(args, { files, tz }) {
    const day = opt(args, "--day");
    const daysText = opt(args, "--days");
    if (day !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
        say("--day: needs a date as YYYY-MM-DD");
        return EXIT.usage;
    }
    if (daysText !== undefined && !/^[1-9]\d*$/.test(daysText)) {
        say(DAYS_ERROR);
        return EXIT.usage;
    }
    const range = historyWindow({ day, days: daysText === undefined ? 7 : Number(daysText), tz });
    const { rows } = reportRows(files.journal, range.from, { tz, warn: say });
    for (const line of historyLines(rows, range).lines) out(oneLine(line));
    return 0;
}

/** `flaky`: one line per check that passed and failed on one clean commit in the last --days days (by default the
 *  flakyWindowDays setting), newest first, or one line that there is none. Exits 0, or 2 for a bad --days. */
export function cmdFlaky(args, { settings, files, tz }, { print = out, warn = say, now = Date.now() } = {}) {
    const daysText = opt(args, "--days");
    if (daysText !== undefined && !/^[1-9]\d*$/.test(daysText)) {
        warn(DAYS_ERROR);
        return EXIT.usage;
    }
    const windowDays = daysText === undefined ? settings.flakyWindowDays : Number(daysText);
    const { rows } = reportRows(files.journal, now - windowDays * DAY, { tz, warn });
    for (const line of flakyLines(rows, { now, windowDays })) print(oneLine(line));
    return 0;
}

/** `reasons`: the failures that ended in the last --days days (7 by default) by class, most first, with how many
 *  passed on a plain re-run of the same clean commit; with --json the report as one JSON object. Exits 0, or 2 for a
 *  bad --days. */
export function cmdReasons(args, { files, tz, journalRead }, { print = out, warn = say, now = Date.now() } = {}) {
    const daysText = opt(args, "--days");
    if (daysText !== undefined && !/^[1-9]\d*$/.test(daysText)) {
        warn(DAYS_ERROR);
        return EXIT.usage;
    }
    const days = daysText === undefined ? REASONS_DAYS : Number(daysText);
    const { rows } = reportRows(files.journal, now - days * DAY, { tz, warn, options: journalRead });
    const report = reasonsReport(rows, { now, days });
    if (args.includes("--json")) print(JSON.stringify(report));
    else for (const line of reasonsLines(report)) print(oneLine(line));
    return 0;
}

/** The lines `setup` prints about the health gate: none while it is open, else why it is shut, that jobs wait until it
 *  opens, and the hint a waiting run prints for low memory or disk. settings: the settings in force; configFile: the
 *  file that sets them. read is the health reading; it is handed { limits, cpuSince: null }, as for `status`, and
 *  saves nothing. A reading or settings that fail give no lines. */
export function setupGateLines(settings, configFile, read = readHealth) {
    try {
        const health = healthVerdict(read({ limits: settings.health, cpuSince: null }), settings.health);
        if (health.ok) return [];
        const hint = roomHint(health.blocks, configFile);
        return [`health gate: shut now: ${gateText(health.blocks)}; jobs wait until it opens`, ...(hint ? [hint] : [])];
    } catch { return []; }
}

/** `setup`: shows, or with --write makes, the changes to the project's agent files, then with --mcp prints the MCP
 *  settings, and without it the lines of gate() about the health gate (see setupGateLines; none when gate is not
 *  given, and none when it throws). Without --cwd the project folder is the top folder of the git repository the
 *  current folder is in, or the current folder outside git. Exits 0 when done, 1 when a file cannot be read or
 *  written (nothing is written then, unless a write itself fails part way, which it names), 2 when the folder in
 *  --cwd does not exist. deps: { cwd, top, print, warn, writeFile, gate }. */
export function cmdSetup(args, {
    cwd = () => process.cwd(), top = repoTop, print = out, warn = say, writeFile, gate = () => [],
} = {}) {
    const write = args.includes("--write");
    const named = opt(args, "--cwd");
    let dir = named, where = "";
    if (dir === undefined) {
        try {
            dir = cwd();
        } catch {
            warn("the current folder was removed; run setup from a folder that exists, or name one with --cwd <dir>");
            return EXIT.usage;
        }
        const repo = top(dir);
        where = repo ? " (the top folder of the git repository)" : " (the current folder, which is not in git)";
        dir = repo ?? dir;
    }
    const plan = planFolder(dir);
    if (plan.error) {
        warn(`setup: ${plan.error}`);
        return plan.folder ? EXIT.usage : 1;
    }
    print(`setup: project folder ${plan.root}${where}`);
    const done = applyPlan(plan, { write, ...(writeFile ? { writeFile } : {}) });
    for (const line of done.lines) print(line);
    for (const line of plan.notes ?? []) print(line);
    if (done.error) {
        print(`changed: ${done.changed.join(", ") || "nothing"}`);
        warn(`setup: ${done.error}`);
        return 1;
    }
    if (write) print(`changed: ${done.changed.join(", ") || "nothing"}`);
    else {
        print("dry run: nothing was changed; add --write to make these changes. The block:");
        for (const line of blockText().split("\n")) print(line);
    }
    if (args.includes("--mcp")) for (const line of ["", ...mcpLines()]) print(line);
    else {
        let lines = [];
        try { lines = gate(); } catch { /* a gate that cannot be read says nothing */ }
        for (const line of lines) print(line);
    }
    return 0;
}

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
        return cmdReview(args, ctx, { say, cwd: () => process.cwd(), run });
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
