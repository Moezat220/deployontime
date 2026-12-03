// The `run` command, in four steps: planJob decides the limit and whether the job is refused, skipFor whether a check
// that already passed on this code is skipped, waitForSlot waits in line until a slot is taken (for a nested run,
// waitForPlace waits until a place under its parent job is), and runJob runs the job in its own process group under
// the limit. runCommand chains them and returns the exit code; it never ends the process itself. These come in
// through deps, so tests can drive each step: the clock, sleeping and timers, the watching of the folders a waiting job
// depends on, the health reading, the commit read when the job is queued and again when it starts, the current folder,
// starting the job, signals sent to it and signals received, messages, notifications and stored notices, and the
// environment in which a nested run finds the marker of its parent job. The rest is done directly: the slot, line,
// nested, place and journal files in the folders named by files, the git calls for the project name and the code
// fingerprint, the process table read by snapshot and killTree, and this process's own pid and node binary.
//
// What is decided from the journal is in run-plan.mjs, the wait and the two ways a job gets its turn in run-wait.mjs,
// runJob in run-job.mjs, the end of a run and its journal line in run-end.mjs, and what comes from the process in
// run-deps.mjs; this module keeps runCommand, which chains them.
import { fileURLToPath } from "node:url";
import { parseRunArgs, USAGE } from "./args.mjs";
import { cancelAsked, dropCancel } from "./cancel.mjs";
import { fingerprint } from "./fingerprint.mjs";
import { rerunOfEnv } from "./lost.mjs";
import { cmdString } from "./commands.mjs";
import { JOB_MARKER, NO_SKIP_MARKER, PARENT_MARKER, parentJob } from "./nested.mjs";
import { folderProject, jobProject } from "./project.mjs";
import { commandHash, hasSecret, redactedCommand } from "./redact.mjs";
import { OWNER, snapshot } from "./slots.mjs";
import { MINUTE } from "./units.mjs";
import { finishIsolate, journalFacts, makeWorktree, prepareIsolate } from "./worktree.mjs";
import { jobFolder, scheduledBy, watchLeave } from "./run-deps.mjs";
import { EXIT, failedRunNote, journalWriter, sendDone } from "./run-end.mjs";
import { canSkip, judgeFromJournal } from "./run-plan.mjs";
import { runInLine, runNested } from "./run-wait.mjs";

export { jobFolder, realDeps, scheduledBy } from "./run-deps.mjs";
export { EXIT, journalWriter, leftText, noNoteText, reasonOf, viaNested } from "./run-end.mjs";
export { canSkip, judgeFromJournal, planJob, skipFor } from "./run-plan.mjs";
export { runJob } from "./run-job.mjs";
export { lowRoomHint, roomHint, waitForPlace, waitForSlot } from "./run-wait.mjs";

// The queue's own jobs of the kinds whose failures never stop the next run: the scan of `dotime-queue security` and
// the job of `dotime-queue release`, as security.mjs and release.mjs start them.
const OWN_JOBS = Object.freeze({
    security: fileURLToPath(new URL("./security-scan.mjs", import.meta.url)),
    release: fileURLToPath(new URL("./release-job.mjs", import.meta.url)),
});

/** Is the command the queue's own job of that kind: this node running the queue's scanner or release job? */
export const ownJobOf = (kind, cmd) => Object.hasOwn(OWN_JOBS, kind) && cmd[0] === process.execPath && cmd[1] === OWN_JOBS[kind];

/** Runs `dotime-queue run <args>` and resolves with its exit code. ctx: { settings, files, tz, cwd, runIn, capacity,
 *  jobEnv, endFields, ownKind }, where jobEnv and endFields are handed to runJob as extraEnv and endFields, and ownKind
 *  is the kind of one of the queue's own jobs that --kind does not take, such as review;
 *  capacity is the plan of capacityPlan(), capacityOf(settings) when not given; without
 *  cwd the current folder is read, and only after the arguments were found valid, so a usage error is reported the
 *  same way in a folder that was removed; a cwd that is given is also the folder the command starts in, whatever the
 *  current folder is, unless runIn names another one. A signal while the job waits takes it out of the line and resolves with 130
 *  instead of ending the process. A run whose deps.env holds a genuine marker of the job it runs in, in
 *  PARENT_MARKER or JOB_MARKER, is nested: once past the refusal check it runs with no slot, no place in line and no
 *  health gate, as soon as a place under that job is free. A test or lint check that already passed on the same clean
 *  commit is not run at all, nested or not, unless --no-skip is given: see skipFor. It takes no slot or place, is
 *  journalled as skipped with the stamp it relied on, and resolves with 0. A failed run of a flaky check (see
 *  flaky.mjs), and a repeated-failure refusal of one, also print the flaky note; it changes no exit code. A job that
 *  ran at least settings.notifyDoneMin minutes sends a done notice after its journal line is written. With --isolate
 *  (see worktree.mjs) the folder must be a clean git checkout, else exit 2 before anything is journalled; the job is
 *  never skipped, its worktree is made once it holds its slot, so a job that is refused, gives up or leaves the line
 *  leaves none, and the command runs there. The check stays the one of the folder the run was started in, so the
 *  repeated-failure stop and the flaky flag see isolated runs as runs of that folder. A run that the schedule tick started
 *  (see tick.mjs) finds its job id in deps.env and keeps it as `scheduled` in its journal line; nothing else about it
 *  differs. With ctx.redact, as a release gives its steps, the command is journalled with its secret values hidden
 *  (see redact.mjs), and a command that has one is never skipped. */
export async function runCommand(args, ctx, deps) {
    const { settings, files, tz } = ctx;
    const { say, signals } = deps;
    const parsed = parseRunArgs(args, settings);
    if (parsed.error) {
        if (parsed.error === USAGE) deps.usage(USAGE);
        else say(parsed.error);
        return EXIT.usage;
    }
    if (parsed.kind === "release" && !ownJobOf("release", parsed.cmd)) {
        say("--kind release is kept for the queue's own release job; start a release with dotime-queue release");
        return EXIT.usage;
    }
    const folderRead = jobFolder(ctx, deps);
    if (folderRead.error) {
        say(folderRead.error);
        return EXIT.usage;
    }
    const { cwd } = folderRead;
    const isolated = parsed.isolate ? prepareIsolate(cwd) : null;
    if (isolated?.error) {
        say(isolated.error);
        return EXIT.usage;
    }
    const { label, cmd, priority, maxWait, maxRun, afterFix } = parsed;
    // A kind the queue gives its own job (ctx.ownKind, review for `dotime-queue review`) counts as given with --kind;
    // --kind itself cannot name it.
    const givenKind = parsed.kind ?? ctx.ownKind;
    const queuedAt = deps.now();
    const folder = folderProject(cwd);
    // Every command is journalled and kept in the slot file with its secret values hidden (journalWriter); a step of a
    // release is also planned and checked in that form. cmdKey, the keyed hash of the raw words, tells apart two
    // commands that differ only in a hidden value.
    const command = ctx.redact ? redactedCommand(cmd) : cmdString(cmd);
    const cmdKey = commandHash(files.home, cmdString(cmd));
    const project = jobProject({ label, project: folder, cwd });
    const before = deps.gitState(cwd);
    const print = fingerprint(cwd, cmd, settings.outputDirs);
    const request = { label, command, cmdKey, kind: givenKind, maxRun, priority, afterFix, project, cwd, queuedAt, tz };
    const pid = process.pid;
    const markers = deps.env?.[PARENT_MARKER] || deps.env?.[JOB_MARKER];
    const outer = markers ? parentJob({ env: deps.env, pid, ...snapshot({ dirs: files }) }) : null;
    // The check as the repeated-failure stop and the flaky flag know it.
    const check = { label, cmd: command, cmdKey, project, cwd };
    const flakyOptions = { now: queuedAt, windowDays: settings.flakyWindowDays };
    // --no-skip on the outer job reaches every run nested in it.
    // A command with a hidden value is never skipped: the journal does not keep the value a stamp would be compared on.
    const noSkip = parsed.noSkip || (!!outer && deps.env?.[NO_SKIP_MARKER] === "1") || (!!ctx.redact && hasSecret(cmd));
    const where = { cwd, fingerprint: print, folderProject: folder, commit: before };
    // An isolated run changes files, so a pass before it says nothing about it.
    const skipAsk = isolated ? null : { ...where, kindGiven: givenKind !== undefined, label, command, cmdKey, noSkip, at: queuedAt, tz };
    // The raw line goes only to the repeated-failure stop, to compare with journal lines written before redaction.
    const planAsk = { ...request, rawCommand: cmdString(cmd), head: before.head, fingerprint: print, ownJob: ownJobOf(givenKind, cmd) };
    const judged = judgeFromJournal(planAsk, skipAsk, { check, flakyOptions }, ctx, say);
    const { plan, stamp } = judged;
    // A run that `schedule tick` started names its job; a run started any other way gets no such field.
    const scheduled = scheduledBy(deps.env);
    // The re-run of a lost MCP job names that job; see lost.mjs.
    const rerunOf = rerunOfEnv(deps.env);
    const ownDetails = { ...plan.details, ...(scheduled ? { scheduled } : {}), ...(rerunOf ? { rerunOf } : {}) };
    // A nested run names the queue process of its job, so a failure is counted once, on the run nested in it.
    const details = outer ? { ...ownDetails, nested: true, parentPid: outer.pid } : ownDetails;
    const journal = journalWriter({
        label, folder, cwd, priority, queuedAt, command, details, file: files.journal, now: deps.now, pid,
    });
    if (plan.refusal) {
        journal.note({ commit: before });
        journal.finish("refused", EXIT.refused);
        const note = judged.refusalNote;
        say(`refused: exit ${EXIT.refused}; ${plan.refusal.reason}${note ? `; ${note}` : ""}`);
        return EXIT.refused;
    }
    const skipCheck = { kind: plan.kind, kindGiven: givenKind !== undefined, label, command, cmdKey };
    if (stamp) {
        const ago = Math.max(0, Math.round((deps.now() - Date.parse(stamp.endedAt)) / MINUTE));
        journal.note({ commit: before });
        // The stamp is kept with the line, so history can tell how much run time the skip saved.
        journal.finish("skipped", 0, { stamp: { head: stamp.head, endedAt: stamp.endedAt, runMin: stamp.runMin } });
        say(`skipped: "${label}" already passed on commit ${String(stamp.head).slice(0, 8)} (${ago} min ago); `
            + "--no-skip runs it anyway");
        return 0;
    }
    if (plan.afterFixUsed) {
        say(`--after-fix accepted: note "${afterFix}", the check had failed twice on unchanged code`);
    }
    const { limit, kind } = plan;
    // INT and TERM wake the wait, which then returns, so the one exit path in main() ends the process. The leave
    // handlers stay until runJob has added its own: with no listener at all, a signal would end the process at once,
    // with no journal line and the slot, place or note left behind. A signal that arrives while the job is being
    // started reaches the handlers of the job and is passed on to it.
    const watch = watchLeave(signals, deps.sleep);
    const job = {
        pid, label, project, cwd, cmd, priority, kind, limit, settings, files, tz, journal, maxWait, handOver: watch.drop,
        // A request of dotime-queue cancel is for this process only when it names its pid and start.
        cancelAsked: () => cancelAsked({ ...OWNER, pid }, files),
        // Nothing nested in a job that could not be skipped itself, such as a build, is ever skipped: the job may
        // need what its steps make.
        noSkip: noSkip || !canSkip(skipCheck),
        // A folder handed to run is the one the command starts in: the current folder may be in another repository.
        ...(ctx.runIn ?? ctx.cwd ? { runIn: ctx.runIn ?? ctx.cwd } : {}),
        ...(ctx.capacity ? { capacity: ctx.capacity } : {}),
        ...(ctx.jobEnv ? { extraEnv: ctx.jobEnv } : {}),
        ...(ctx.endFields ? { endFields: ctx.endFields } : {}),
    };
    let made = null;
    if (isolated) {
        job.isolate = {
            start() {
                const worktree = makeWorktree({
                    label, checkout: isolated.checkout, home: files.home, links: settings.isolateLinks, pid, command,
                    now: deps.now(),
                });
                if (worktree.state) {
                    made = worktree.state;
                    journal.note({ extra: { isolate: journalFacts(made) } });
                }
                return worktree;
            },
        };
    }
    // A TERM of a cancel that comes after the job has ended finds this listener, so it cannot end `run` before its
    // last steps: the flaky note, the worktree, the done notice and the removal of its own request.
    const lateTerm = () => {};
    signals.on("SIGTERM", lateTerm);
    const waitDeps = { ...deps, sleep: watch.sleep, leaving: watch.leaving };
    const runIt = async () => {
        if (!outer) return runInLine(job, waitDeps, deps);
        const nested = await runNested({ ...job, outer }, waitDeps, deps);
        if (!nested.parentGone) return nested.exit;
        say(`parent gone: "${outer.label}", pid ${outer.pid}, ended while this run waited for a nested place; `
            + "joins the line as a normal run");
        journal.note({ details: ownDetails });
        return runInLine({ ...job, waitFrom: nested.waitFrom, tally: nested.tally }, waitDeps, deps);
    };
    try {
        const exit = await runIt();
        const note = failedRunNote(journal.written(), check, files.journal, { ...flakyOptions, now: deps.now() });
        if (note) say(note);
        if (made) {
            const done = { home: files.home, now: new Date(deps.now()).toISOString() };
            for (const line of finishIsolate(made, journal.written(), exit, done)) say(line);
        }
        sendDone(journal.written(), settings.notifyDoneMin, deps.notify);
        return exit;
    } finally {
        watch.drop();
        dropCancel({ ...OWNER, pid }, files);
        signals.off("SIGTERM", lateTerm);
    }
}
