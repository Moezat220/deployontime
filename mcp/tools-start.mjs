// How an MCP queue tool starts a job: the words of `dotime-queue run` for a request, the stored request, and the runner
// started detached, so the job outlives the server. Its own module because every tool that starts a job shares it.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { hasSecret, redactArgs } from "../queue/redact.mjs";
import { activeJobs, createJob, jobsDir, newJobId, pruneJobs } from "./jobs.mjs";
import { refuse } from "./tools-call.mjs";

const RUNNER = fileURLToPath(new URL("./runner.mjs", import.meta.url));

/** The words of `dotime-queue run` for a request. Every value is joined to its flag with "=", so a value that starts
 *  with "--" is never read as the next flag, and the command follows "--". */
export function queueArgs({ label, command, kind, maxRunMin, noSkip, afterFix, isolate }) {
    return [
        "run", `--label=${label}`,
        ...(kind ? [`--kind=${kind}`] : []),
        ...(maxRunMin !== undefined ? [`--max-run=${maxRunMin}`] : []),
        ...(noSkip ? ["--no-skip"] : []),
        ...(afterFix !== undefined ? [`--after-fix=${afterFix}`] : []),
        ...(isolate ? ["--isolate"] : []),
        "--", ...command,
    ];
}

/** Stores a new job's request and starts its runner; returns the job id. A refusal when mcpMaxJobs jobs started here
 *  are still waiting or running. A command with a secret value in its words (see redact.mjs) is stored redacted, with
 *  redacted: true, and its real words go to the runner on its command line only, where the queue process shows them
 *  as well while it runs; such a job is never started again when it is lost. Only the job's command is looked at, not
 *  the queue's own words such as the label: a label like "oauth: unit tests" is no secret. ownWords: the command is
 *  the queue's own (queue_security, queue_review, queue_release), with no command of the caller in it. */
export function startJob(fields, ctx, { ownWords = false } = {}) {
    const dir = jobsDir(ctx.files.home);
    pruneJobs(dir, { check: ctx.sameProcess });
    const max = ctx.settings.mcpMaxJobs;
    const active = activeJobs(dir, { check: ctx.sameProcess }).length;
    if (active >= max) {
        refuse(`refused: ${active} jobs started here are still waiting or running, and mcpMaxJobs in config.json allows `
            + `${max}; wait until one has finished (see queue_job and queue_status), then start this one again`);
    }
    const id = newJobId();
    const { label, command, cwd, queueArgs: words, ...rest } = fields;
    const secret = !ownWords && hasSecret(command);
    const stored = secret ? { command: redactArgs(command), queueArgs: redactArgs(words), redacted: true } : { command, queueArgs: words };
    createJob(dir, id, { v: 1, id, label, cwd, createdAt: Date.now(), ...rest, ...stored });
    ctx.startRunner(dir, id, cwd, ctx.files.home, secret ? words : null);
    return id;
}

/** Starts the runner of a job detached: in a session and process group of its own, with no tie to this process's
 *  standard streams, so it keeps going when the server exits or is stopped. home is the state folder as an absolute
 *  path: the runner and the queue run in the job's folder, where a relative DOTIME_HOME would name another folder.
 *  words: the words of `dotime-queue run` to hand the runner after "--", when the request keeps them redacted. */
export function startRunner(dir, id, cwd, home, env = process.env, words = null) {
    const runnerArgs = [RUNNER, dir, id, ...(words ? ["--", ...words] : [])];
    const child = spawn(process.execPath, runnerArgs, { cwd, detached: true, stdio: "ignore", env: { ...env, DOTIME_HOME: home } });
    child.on("error", () => { /* the job shows as lost once START_GRACE_MS has passed */ });
    child.unref();
    return child.pid;
}
