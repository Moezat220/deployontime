// The journal: one JSON line per job in $DOTIME_HOME/journal.jsonl, holding its label and project, waiting time per
// gate, run time, outcome, command and the commit it ran on. Run limits, the repeated-failure stop, pass stamps and
// `history` all read it. A failed write is reported by a return value and never interrupts a job. This module only
// reads and writes the journal file; the git facts in a line come from git.mjs.
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { dateTime, dayOf, dayStart, shiftDay } from "./clock.mjs";
import { REVIEW_KIND, UNSTAMPED_KINDS } from "./kinds.mjs";
import { jobProject } from "./project.mjs";
import { pctl } from "./stats.mjs";
import { appendLine } from "./files.mjs";
import { commandKey, hidesPart, sameRunCommand } from "./redact.mjs";
import { MINUTE, oneDecimal } from "./units.mjs";

const minutes = (ms) => oneDecimal(ms / MINUTE);

/** True for a journal row: an object that is not null and not a list. */
export const isRow = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** Journal lines as objects; text that is not JSON, and JSON that is not an object (null, a number, a list), is
 *  skipped. */
export function parseLines(lines) {
    const rows = [];
    for (const line of lines) {
        if (typeof line !== "string") { if (isRow(line)) rows.push(line); continue; }
        try {
            const row = JSON.parse(line);
            if (isRow(row)) rows.push(row);
        } catch { /* skipped */ }
    }
    return rows;
}

/** Books waiting time to each gate named by the blocks ([{ gate }]). */
export function addWait(tally, blocks, ms) {
    for (const { gate } of blocks) tally[gate] = (tally[gate] ?? 0) + ms;
    return tally;
}

/** Joins arguments with spaces, JSON-quoting any that a shell would not read as one plain word. */
export function cmdString(args) {
    return (args ?? []).map((arg) => (arg === "" || /[^\w@%+=:,./-]/.test(arg) ? JSON.stringify(arg) : arg)).join(" ");
}

// Signals that mean someone stopped the job, and the exit codes (128 + number) that shells report for them.
const STOP_SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };
const STOP_EXITS = Object.fromEntries(Object.entries(STOP_SIGNALS).map(([name, number]) => [128 + number, name]));
/** A signal that reached the queue process during the run (received) settles it as stopped, whatever the exit code.
 *  Otherwise the job's own stop signal, or the exit code a shell gives for one, does. Everything else just ran. */
export function jobEnd({ code = null, signal = null, received = null }) {
    const stopper = received ?? (signal in STOP_SIGNALS ? signal : STOP_EXITS[code] ?? null);
    return stopper ? { outcome: "stopped", signal: stopper } : { outcome: "ran" };
}
export const isStopped = (row) => row.outcome === "stopped" || (row.outcome === "ran" && row.exit in STOP_EXITS);
export const isFailedRun = (row) => row.outcome === "ran" && row.exit !== 0 && !isStopped(row);
/** A job that `run` did not start because the same check had already passed on the same commit. */
export const isSkipped = (row) => row.outcome === "skipped";

const isoOrNull = (ms) => (ms ? new Date(ms).toISOString() : null);
/** Builds a journal line. outcome: ran, stopped, timed-out, refused, skipped, gave-up, left, could-not-start or
 *  cancelled (by `dotime-queue cancel`, see cancel.mjs; never a failure), lost for a run cut off by a restart or a
 *  dead queue process (see lost.mjs), and for lines the schedule tick writes, missed and busy. */
export function record(job) {
    const { label, project, cwd, priority, queuedAt, startedAt, endedAt, outcome, exit, tally } = job;
    const { cmd, head, clean, extra } = job;
    return {
        v: 1, label, project, projectKey: jobProject({ label, project, cwd }), cwd, priority: !!priority,
        queuedAt: isoOrNull(queuedAt), startedAt: isoOrNull(startedAt), endedAt: isoOrNull(endedAt),
        waitMin: minutes((startedAt ?? endedAt) - queuedAt), runMin: startedAt ? minutes(endedAt - startedAt) : 0,
        outcome, exit: exit ?? null,
        waitBy: Object.fromEntries(Object.entries(tally ?? {}).map(([gate, ms]) => [gate, minutes(ms)])),
        // Stored with its secret values hidden (redact.mjs); the command that ran is never changed.
        cmd: commandKey(cmd) ?? null, head: head ?? null, clean: clean ?? null, ...(extra ?? {}),
    };
}
export const lineProject = (row) => row.projectKey ?? jobProject(row);

export function append(row, file) {
    return appendLine(file, `${JSON.stringify(row)}\n`);
}
/** The lines of a journal file; none when it is missing, unreadable, a link, a FIFO or anything else that is no regular
 *  file (it is opened without following a link and without waiting). */
export function readLines(file) {
    let fd;
    try { fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW); } catch { return []; }
    try {
        if (!fstatSync(fd).isFile()) return [];
        return readFileSync(fd, "utf8").split("\n").filter(Boolean);
    } catch { return []; } finally { closeSync(fd); }
}

const shortId = (commit) => String(commit).slice(0, 8);
/** Looks for a passing run on the commit a folder is at. folder = { project, head, clean, repository }, where
 *  repository says whether a folder without a head is a git repository that has no commits yet; match narrows the
 *  runs to those with the text in their label or command. Returns { stamp: the run or null, text: one line to print }. */
export function findStamp(lines, folder, match, { tz, at = Date.now() }) {
    const none = (why) => ({ stamp: null, text: `no stamp: ${why}` });
    const wanted = String(match).toLowerCase();
    if (!folder.head && folder.repository) return none("the current branch has no commits yet");
    if (!folder.head) return none("this folder is not a git checkout");
    if (folder.clean == null) return none("git status could not be read");
    if (!folder.clean) return none("the working tree has uncommitted changes");
    const runs = parseLines(lines)
        .filter((row) => row.project === folder.project && row.head && row.outcome === "ran" && !isStopped(row))
        // An isolated run ran in a worktree of its own and changed files there: it vouches for nothing here. A
        // security scan that was clean today may find something on the same commit tomorrow, and a release depends on
        // the live target.
        .filter((row) => !row.isolate && !UNSTAMPED_KINDS.includes(row.kind))
        // A review whose command has a hidden value never stamps: the line does not keep the value it ran with. Only
        // its pass is left out; a failure of it still shows as the newest run, so no older pass stands in front of it.
        .filter((row) => !(row.kind === REVIEW_KIND && row.exit === 0 && hidesPart(row.cmd)))
        .filter((row) => !wanted || `${row.label ?? ""}\n${commandKey(row.cmd) ?? ""}`.toLowerCase().includes(wanted))
        .sort((a, b) => Date.parse(b.endedAt) - Date.parse(a.endedAt));
    const scope = `project ${folder.project}${wanted ? `, filter "${match}"` : ""}`;
    const ended = (row) => dateTime(Date.parse(row.endedAt), tz);
    if (!runs.length) return none(`no finished run on record, ${scope}`);
    const onCommit = runs.filter((row) => row.head === folder.head);
    if (!onCommit.length) {
        const newest = `newest run at ${shortId(runs[0].head)} (ended ${ended(runs[0])})`;
        return none(`commit differs, folder at ${shortId(folder.head)}, ${newest}, ${scope}`);
    }
    const run = onCommit.find((row) => row.clean === true);
    if (!run) return none(`every run at ${shortId(folder.head)} began with uncommitted changes, ${scope}`);
    if (run.exit !== 0) {
        const facts = `exit ${run.exit}, commit ${shortId(run.head)}, ended ${ended(run)}`;
        return none(`newest clean run failed, "${run.label}", ${facts}`);
    }
    const ago = Math.max(0, Math.round((at - Date.parse(run.endedAt)) / MINUTE));
    const text = `stamp: commit ${shortId(run.head)}, passed ${ago} min ago by "${run.label}", `
        + `command ${commandKey(run.cmd) ?? "not recorded"}, run time ${run.runMin} min, tree clean at start, `
        + `finished ${ended(run)}`;
    return { stamp: run, text };
}

/** The kinds of job that `run` may skip on a pass stamp: checks, and `dotime-queue review`, whose words hold its base
 *  and fail-on level, so only the same review on the same code is skipped. A build, a deploy or any other job may
 *  leave output that is needed, so those always run. */
export const SKIPPABLE_KINDS = Object.freeze(["test", "lint", "review"]);

/** The pass stamp that lets `run` skip a job, or null. job = { label, cmd, cmdKey, cwd, fp, kind }: the stamp must come
 *  from a run with the same label and the same command (see sameRunCommand in redact.mjs: by the keyed hash of the raw
 *  command), in the same folder, and for a review from a run of kind review, which only `dotime-queue review` gives,
 *  so a `run` of the same words never stamps one; found by findStamp under its own conditions (a
 *  clean folder at a commit, and a newest clean run of that check on the commit that passed). Its code fingerprint
 *  must equal the job's, so a changed file that the command names outside git is not skipped; a missing fingerprint
 *  on either side is no match. On top of that, no run of the same check on that commit may have failed, hit its run
 *  limit or failed to start after the stamp, even one that began with uncommitted changes. Lines of skipped jobs never count:
 *  findStamp only takes runs that ran. */
export function skipStamp(lines, folder, job, { tz, at = Date.now() }) {
    const sameCheck = parseLines(lines)
        .filter((row) => row.label === job.label && sameRunCommand(row, job) && row.cwd === job.cwd)
        .filter((row) => job.kind !== REVIEW_KIND || row.kind === REVIEW_KIND);
    const { stamp } = findStamp(sameCheck, folder, "", { tz, at });
    const stampPrint = stamp?.fp ?? stamp?.fingerprint;
    if (!stamp || !job.fp || !stampPrint || stampPrint !== job.fp) return null;
    const passedAt = Date.parse(stamp.endedAt);
    const failedLater = sameCheck.some((row) => row.project === folder.project && row.head === folder.head
        && Date.parse(row.endedAt) > passedAt
        && (isFailedRun(row) || row.outcome === "timed-out" || row.outcome === "could-not-start"));
    return failedLater ? null : stamp;
}

/** The time range `history` covers. Returns { from, to, title }. day picks one calendar day; otherwise the range is the
 *  last `days` calendar days up to now, both counted in the zone. */
export function historyWindow({ day = null, days = 7, now = Date.now(), tz }) {
    if (day) {
        const nextDay = dayStart(shiftDay(day, 1), tz);
        return { from: dayStart(day, tz), to: Math.min(now, nextDay), title: `${day}, zone ${tz}` };
    }
    const count = Math.max(1, Math.ceil(days));
    const today = dayOf(now, tz);
    const first = shiftDay(today, 1 - count);
    const title = count === 1 ? `${today} so far, zone ${tz}` : `${first} through ${today} (${count} days), zone ${tz}`;
    return { from: dayStart(first, tz), to: now, title };
}

const interval = (from, to, cap) => (Number.isFinite(from) && Number.isFinite(to) ? [from, Math.min(to, cap)] : null);
function waitInterval(row, cap) {
    const from = Date.parse(row.queuedAt);
    const to = Date.parse(row.startedAt ?? row.endedAt);
    return interval(from, Number.isFinite(to) ? to : from + (row.waitMin ?? 0) * MINUTE, cap);
}
function runInterval(row, cap) {
    const from = Date.parse(row.startedAt);
    const to = Date.parse(row.endedAt);
    return interval(from, Number.isFinite(to) ? to : from + (row.runMin ?? 0) * MINUTE, cap);
}
/** A sweep over wait and run intervals. waitWallMin: time with one or more jobs waiting, overlaps merged.
 *  blockedOnlyMin: the share of that time in which nothing was running. */
export function clockMinutes(waits, runs = []) {
    const edges = [];
    for (const w of waits) if (w && w[1] > w[0]) edges.push([w[0], 1, 0], [w[1], -1, 0]);
    for (const r of runs) if (r && r[1] > r[0]) edges.push([r[0], 0, 1], [r[1], 0, -1]);
    edges.sort((a, b) => a[0] - b[0]);
    let waiting = 0;
    let running = 0;
    let previous = 0;
    let wall = 0;
    let blocked = 0;
    for (const [t, waitStep, runStep] of edges) {
        if (waiting > 0) { wall += t - previous; if (running === 0) blocked += t - previous; }
        waiting += waitStep; running += runStep; previous = t;
    }
    return { waitWallMin: minutes(wall), blockedOnlyMin: minutes(blocked) };
}

/** A line the schedule tick wrote for a time it did not start a run: missed while the tick did not run, or busy
 *  because the last run still went. It is no job. */
export const isTickNote = (row) => row.outcome === "missed" || row.outcome === "busy";

function totals(all, until) {
    const rows = all.filter((row) => !isTickNote(row));
    // A skipped job never waited, nor did a job the schedule tick could not start (byTick), so both are left out of
    // the wait percentiles.
    const waits = rows.filter((row) => !isSkipped(row) && !row.byTick).map((row) => row.waitMin);
    const waitBy = {};
    for (const row of rows) {
        for (const [gate, min] of Object.entries(row.waitBy ?? {})) {
            waitBy[gate] = oneDecimal((waitBy[gate] ?? 0) + min);
        }
    }
    const count = (test) => rows.filter(test).length;
    return {
        jobs: rows.length,
        waited: count((row) => row.waitMin >= 1),
        waitMinTotal: oneDecimal(waits.reduce((a, b) => a + b, 0)),
        ...clockMinutes(rows.map((row) => waitInterval(row, until)), rows.map((row) => runInterval(row, until))),
        waitMedian: pctl(waits, 0.5) ?? 0,
        waitP90: pctl(waits, 0.9) ?? 0,
        runMinTotal: oneDecimal(rows.reduce((sum, row) => sum + (row.runMin ?? 0), 0)),
        gaveUp: count((row) => row.outcome === "gave-up"), failed: count(isFailedRun), stopped: count(isStopped),
        timedOut: count((row) => row.outcome === "timed-out"),
        refused: count((row) => row.outcome === "refused"),
        lost: count((row) => row.outcome === "lost"),
        cancelled: count((row) => row.outcome === "cancelled"),
        skipped: count(isSkipped),
        // The run time of the passing run each skipped job relied on: about the time the skip saved.
        savedMin: oneDecimal(rows.filter(isSkipped).reduce((sum, row) => sum + (row.stamp?.runMin ?? 0), 0)),
        // Jobs the schedule tick started, and its lines for gaps and for runs it did not start.
        scheduled: count((row) => typeof row.scheduled === "string"),
        missed: all.filter((row) => row.outcome === "missed").length,
        busy: all.filter((row) => row.outcome === "busy").length,
        waitBy,
    };
}
/** Returns { all, byProject } for jobs whose queue time lies in [since, until); the project that waited longest
 *  comes first. The lines of isTickNote() are counted as missed and busy, and in nothing else. */
export function summarize(lines, since = 0, until = Infinity) {
    const inRange = (row) => Date.parse(row.queuedAt) >= since && Date.parse(row.queuedAt) < until;
    const rows = parseLines(lines).filter(inRange);
    const groups = new Map();
    for (const row of rows) {
        const name = lineProject(row);
        (groups.get(name) ?? groups.set(name, []).get(name)).push(row);
    }
    const perProject = [...groups].map(([name, group]) => [name, totals(group, until)])
        .sort((a, b) => b[1].waitWallMin - a[1].waitWallMin || b[1].waitMinTotal - a[1].waitMinTotal);
    return { all: totals(rows, until), byProject: Object.fromEntries(perProject) };
}
