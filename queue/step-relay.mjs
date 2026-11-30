// The go-between of each step the release job runs directly (deploy, verify, rollback). It starts the step with pipes for its
// stdout and stderr and copies both to its own, which are the release job's. A deploy left running after its
// `release` process died would otherwise write into a pipe nobody reads any more and could die of SIGPIPE halfway.
// So once the `release` process is gone (checked every orphanCheckMs, with the start marks of its claim entry, so a
// reused pid does not count; a zombie counts as gone), or as soon as a write to the job's stdout or stderr fails, that
// stream goes to the file it already writes to when it is a regular file (a file never breaks), and to /dev/null
// otherwise. The step never sees a broken pipe. A stream moved off a pipe also lets go of the pipe itself: the relay
// writes to descriptors 1 and 2 directly, never through process.stdout, so it can close the descriptor and open
// /dev/null in its place, and the reader of the release command's output (a shell or an agent waiting for it to end) is
// not kept waiting for a step left to finish. The relay leads the step's process group: it outlives the job that
// started it, a stop signal that reaches the group is left to the step, and it ends the way the step ended, with the
// same code or signal, as exitPlan() of job-wrapper.mjs gives it; a signal Node does not die by (SIGPIPE, SIGUSR1) ends
// it at once with the code a shell gives. A step that cannot start is told on descriptor 3, when the job still reads
// it, and the relay exits 127.
import { spawn } from "node:child_process";
import { closeSync, createWriteStream, openSync, write as fsWrite, writeSync } from "node:fs";
import { Writable } from "node:stream";
import { exitPlan } from "./job-wrapper.mjs";
import { outputSinks } from "./outputfile.mjs";
import { zombie } from "./proctree.mjs";
import { isMainModule } from "./settings.mjs";
import { processGone } from "./slots.mjs";

/** The exit code of a step that could not be started. */
export const RELAY_NO_START = 127;
const HELD_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
// Node ignores SIGPIPE, so raising it again would not end the relay.
const NOT_RAISED = new Set(["SIGPIPE"]);
const RETRY_MS = 20;
const DRAIN_MS = 2000;

/** The words that run argv through the relay: holder is the claim entry of the `release` process, or null when none
 *  is known, and checkMs how often it is looked for. */
export function relayWords(argv, { holder, checkMs }) {
    return [process.execPath, new URL(import.meta.url).pathname, JSON.stringify(holder ?? null), String(checkMs), "--", ...argv];
}

/** Whether the `release` process of the claim entry holder is gone: processGone() finds it gone, or it is a zombie, a
 *  process that has died and that its parent has not reaped yet, which processGone() still finds. */
export function holderGone(holder, deps = {}) {
    const { processGone: gone = processGone, zombie: dead = zombie } = deps;
    return gone(holder) || dead(holder.pid);
}

/** How the relay ends once the step has ended with code or signal: { exit } with a code, or { reraise, orExit } to die
 *  by the same signal, from exitPlan(); a signal that Node ignores is never raised again and ends with its code. */
export function relayExit({ code = null, signal = null }) {
    const plan = exitPlan({ code, signal });
    return plan.reraise && NOT_RAISED.has(plan.reraise) ? { exit: plan.orExit } : plan;
}

/** A stream that writes to the descriptor fd with fs.write, so no handle of Node's watches it and it can be closed
 *  at any time. A write that would block (EAGAIN, on a descriptor another process made non-blocking) is tried again. */
export function fdWriter(fd, { write = fsWrite } = {}) {
    const all = (chunk, done) => write(fd, chunk, 0, chunk.length, null, (e, n) => {
        if (e?.code === "EAGAIN") return void setTimeout(() => all(chunk, done), RETRY_MS);
        if (e) return done(e);
        return n < chunk.length ? all(chunk.subarray(n), done) : done();
    });
    return new Writable({ write: (chunk, _encoding, done) => all(chunk, done) });
}

/** Puts /dev/null on the descriptor fd in place of what it was, so the pipe it held is let go of. Never throws. */
export function freeDescriptor(fd, { close = closeSync, open = openSync } = {}) {
    try { close(fd); } catch { return; }
    try {
        const got = open("/dev/null", "w");
        if (got !== fd) close(got);
    } catch { /* the descriptor stays closed, which lets go of the pipe all the same */ }
}

/** Copies from to the first target and moves it to the second once a write fails or moveAway() is called:
 *  { moveAway(), moved(), drained() }. keep tells whether the first target can stay (a regular file); free() is called
 *  as the stream moves, before the second target is opened, to let go of what the first one wrote to. */
export function relayStream(from, first, { keep = false, open = () => createWriteStream("/dev/null"), free = () => {} } = {}) {
    let target = first, moved = false;
    const move = () => {
        if (moved) return;
        moved = true;
        from.unpipe(first);
        free();
        target = open();
        target.on("error", () => { from.unpipe(target); from.resume(); });
        from.pipe(target, { end: false });
    };
    first.on("error", move);
    from.pipe(first, { end: false });
    return {
        moveAway: () => { if (!keep) move(); },
        moved: () => moved,
        drained: () => !target.writableLength,
    };
}

function main() {
    const [holderText, checkText, dashes, program, ...args] = process.argv.slice(2);
    if (dashes !== "--" || !program) {
        process.stderr.write("dotime-queue: step relay: started with words it does not understand\n");
        process.exit(2);
    }
    const holder = JSON.parse(holderText);
    // The step answers a stop itself; the relay ends when it does.
    for (const signal of HELD_SIGNALS) process.on(signal, () => {});
    const [outSink, errSink] = outputSinks();
    const child = spawn(program, args, { stdio: ["ignore", "pipe", "pipe"] });
    const streams = [
        relayStream(child.stdout, fdWriter(1), { keep: outSink.kind === "file", free: () => freeDescriptor(1) }),
        relayStream(child.stderr, fdWriter(2), { keep: errSink.kind === "file", free: () => freeDescriptor(2) }),
    ];
    // What the step wrote last is read from its pipes before the relay ends.
    let open = 2, exited = null;
    const closed = () => { if (--open === 0 && exited) exited(); };
    child.stdout.on("close", closed);
    child.stderr.on("close", closed);
    const watch = holder ? setInterval(() => {
        if (!holderGone(holder)) return;
        clearInterval(watch);
        for (const s of streams) s.moveAway();
    }, Math.max(50, Number(checkText) || 2000)) : null;
    child.on("error", (e) => {
        try { writeSync(3, `${e.message}\n`); } catch { /* the job no longer reads it */ }
        process.exit(RELAY_NO_START);
    });
    child.on("exit", (code, signal) => {
        if (watch) clearInterval(watch);
        const started = Date.now();
        const end = () => {
            if (!streams.every((s) => s.drained()) && Date.now() - started < DRAIN_MS) return void setTimeout(end, 20);
            const plan = relayExit({ code: code ?? (signal ? null : 1), signal });
            if (!plan.reraise) process.exit(plan.exit);
            process.removeAllListeners(plan.reraise);
            try { process.kill(process.pid, plan.reraise); } catch { /* exit below */ }
            setTimeout(() => process.exit(plan.orExit), 1000);
        };
        exited = end;
        // A process the step left behind may hold its pipes open: the relay does not wait for it.
        if (open === 0) end();
        else setTimeout(() => { if (open > 0) { open = 0; end(); } }, DRAIN_MS);
    });
}

if (isMainModule(import.meta.url)) main();
