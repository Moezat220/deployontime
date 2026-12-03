// The report commands `passed`, `history`, `flaky` and `reasons`: each reads the journal and prints lines. Their own
// module because they read and write nothing else, apart from the status view and the commands that run jobs.
import { gitState, isRepository } from "./git.mjs";
import { findStamp, historyWindow, summarize } from "./journal.mjs";
import { reportRows, stampFromWindow } from "./journal-window.mjs";
import { flakyChecks, flakyCounts, flakyLines } from "./flaky.mjs";
import { REASONS_DAYS, reasonsLines, reasonsReport } from "./reasons.mjs";
import { folderProject } from "./project.mjs";
import { opt } from "./args.mjs";
import { EXIT, jobFolder } from "./run.mjs";
import { oneLine } from "./redact.mjs";
import { DAY } from "./units.mjs";
import { out, say } from "./cli-print.mjs";

const DAYS_ERROR = "--days: needs a whole number of days, 1 or more";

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

/** Prints the pass stamp of the folder in --cwd, else of the current folder, and returns 0, or 1 when there is none.
 *  A current folder that was removed is a usage error, with a line that points to --cwd. */
export function cmdPassed(args, { settings, files, tz }) {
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

export function cmdHistory(args, { files, tz }) {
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
