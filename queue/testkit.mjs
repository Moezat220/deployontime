// Helpers shared by the test files: temp folders and started processes that are cleaned up when the test file
// ends (also after a failed assertion or a signal), a state folder of their own, and git commands cut off from the
// configuration and hooks of whoever runs the tests. Every test file imports this module before the modules under
// test. Importing it already points DOTIME_HOME at a fresh temp folder and sends notices to the log file only, so a
// test that forgets isolateProcess() still never touches the real state folder.
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { after } from "node:test";

const created = [];
const started = new Map();
const KILL_WAIT_MS = 300;

/** The start time `ps` reports for a pid, or "" when the pid is gone. A pid whose start time has changed belongs
 *  to another process now. */
function startedAt(pid) {
    const ps = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" });
    return ps.status === 0 ? ps.stdout.trim() : "";
}

/** True when a tracked pid may now name a process this file did not start. A group whose leader has exited keeps
 *  its id until its last member ends (the system does not hand out a pid that is still a group id), so an empty
 *  answer is only a sign of reuse for a single process. */
function reused(pid, since, group) {
    const now = startedAt(pid);
    return group ? now !== "" && now !== since : now !== since;
}

/** Registers a process this test file started: a child object or a pid. group: the pid leads its own process
 *  group, and the whole group is to be stopped. Returns what it was given. */
export function track(childOrPid, { group = false } = {}) {
    const pid = typeof childOrPid === "number" ? childOrPid : childOrPid?.pid;
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return childOrPid;
    started.set(pid, { group, since: typeof childOrPid === "number" ? startedAt(pid) : null });
    // An exited child is forgotten at once, so its pid is never signalled after the system may have reused it.
    if (typeof childOrPid === "object") childOrPid.once("exit", () => started.delete(pid));
    return childOrPid;
}
function signalStarted(signal) {
    let reached = 0;
    for (const [pid, { group, since }] of started) {
        if (since !== null && reused(pid, since, group)) { started.delete(pid); continue; }
        try { process.kill(group ? -pid : pid, signal); reached++; } catch { started.delete(pid); }
    }
    return reached;
}
/** Stops every tracked process that is still there: TERM, a short wait, then KILL. */
export async function stopTracked() {
    if (!signalStarted("SIGTERM")) return;
    await pause(KILL_WAIT_MS);
    signalStarted("SIGKILL");
    started.clear();
}

after(stopTracked);
process.on("exit", () => {
    // Nothing can be awaited here, so the wait between TERM and KILL blocks.
    if (signalStarted("SIGTERM")) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, KILL_WAIT_MS); signalStarted("SIGKILL"); }
    for (const dir of created) rmSync(dir, { recursive: true, force: true });
});
// A signal ends the test file through the exit handler above instead of skipping it.
for (const [signal, code] of [["SIGHUP", 129], ["SIGINT", 130], ["SIGTERM", 143]]) process.once(signal, () => process.exit(code));

export function tempDir(name) {
    const dir = mkdtempSync(join(tmpdir(), `dotime-${name}-`));
    created.push(dir);
    return dir;
}

process.env.DOTIME_HOME = tempDir("home");
process.env.DOTIME_NOTIFY = "log";

// Test git runs see none of the developer's git setup: no global or system config, no global ignore or attributes
// file. GIT_CEILING_DIRECTORIES: a test folder that is not a repository never finds one above the temp folder (TMPDIR
// may sit inside a checkout). GIT_OPTIONAL_LOCKS=0 keeps a status check read-only, so a test that only looks at a
// repository never leaves a changed index file behind.
export const GIT_ENV = Object.freeze({
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "core.excludesFile", GIT_CONFIG_VALUE_0: "/dev/null",
    GIT_CONFIG_KEY_1: "core.attributesFile", GIT_CONFIG_VALUE_1: "/dev/null",
    GIT_CEILING_DIRECTORIES: realpathSync(tmpdir()), GIT_OPTIONAL_LOCKS: "0",
    GIT_AUTHOR_NAME: "tester", GIT_AUTHOR_EMAIL: "tester", GIT_COMMITTER_NAME: "tester", GIT_COMMITTER_EMAIL: "tester",
});
const QUEUE_ENV = { DOTIME_TZ: "UTC", DOTIME_NOTIFY: "log" };

// GIT_DIR, GIT_INDEX_FILE and friends are set when the tests run inside a git hook; inherited, they would point
// the test repositories at the developer's own repository. Every GIT_ variable is dropped before GIT_ENV is added.
const outside = (name) => !name.startsWith("DOTIME_") && !name.startsWith("GIT_");
const gitFree = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));

/** A copy of the environment without DOTIME_ and GIT_ variables, pointed at the given state folder. */
export function cleanEnv(home, extra = {}) {
    const inherited = Object.entries(process.env).filter(([name]) => outside(name));
    return { ...Object.fromEntries(inherited), ...GIT_ENV, ...QUEUE_ENV, DOTIME_HOME: home, ...extra };
}

/** Does the same to this process. Returns the new state folder. Call it before the modules under test are imported. */
export function isolateProcess(name) {
    for (const key of Object.keys(process.env)) if (!outside(key)) delete process.env[key];
    const home = tempDir(name);
    Object.assign(process.env, GIT_ENV, QUEUE_ENV, { DOTIME_HOME: home });
    return home;
}

// An older git ignores some of the variables above without a word and would read the developer's own settings, so
// the first git command of a test file refuses to run unless git reports no settings file at all under GIT_ENV.
let gitChecked = false;
function checkGitIsolation() {
    if (gitChecked) return;
    // from a fresh folder of its own: the ceiling stops git below the temp folder, not at it
    const probe = mkdtempSync(join(realpathSync(tmpdir()), "dotime-gitcheck-"));
    const env = { ...gitFree(), ...GIT_ENV };
    const seen = spawnSync("git", ["config", "--list", "--show-origin"], { cwd: probe, env, encoding: "utf8" });
    rmSync(probe, { recursive: true, force: true });
    if (seen.error || /^file:/m.test(seen.stdout ?? "")) {
        throw new Error("git still reads a settings file under the test settings; use a newer git to run the tests");
    }
    gitChecked = true;
}

export function git(cwd, ...args) {
    checkGitIsolation();
    const ran = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-C", cwd, ...args], {
        env: { ...gitFree(), ...GIT_ENV },
        encoding: "utf8",
    });
    if (ran.status !== 0) throw new Error(`git ${args[0]} did not succeed`);
    return ran.stdout;
}

/** Creates a repository with one commit holding the given files. */
export function makeRepo(dir, files = { "notes.txt": "first\n" }) {
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q");
    for (const [name, text] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, name)), { recursive: true });
        writeFileSync(join(dir, name), text);
    }
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "start");
    return dir;
}

/** One made-up environment variable per setting, named after its key path (health.minFreeDiskGB gives
 *  DOTIME_HEALTH_MINFREEDISKGB), all holding the same value. */
export function settingEnv(defaults, value, prefix = "DOTIME") {
    const env = {};
    for (const [key, fallback] of Object.entries(defaults)) {
        const name = `${prefix}_${key.toUpperCase()}`;
        if (fallback && typeof fallback === "object" && !Array.isArray(fallback)) Object.assign(env, settingEnv(fallback, value, name));
        else env[name] = String(value);
    }
    return env;
}

/** Node options that make a started script see another process.platform, so a test can start the macOS or the
 *  Linux branch of a script on any machine. */
export function asPlatform(platform) {
    const preload = `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });`;
    return ["--import", `data:text/javascript,${encodeURIComponent(preload)}`];
}

/** Node options that make a started script see this many cores from os.availableParallelism(), so a test can start
 *  a script as on a computer of another size. With asPlatform("darwin") the script reads no control group either, so
 *  its CPU budget is exactly these cores on any machine. */
export function asCores(cores) {
    const preload = "import os from \"node:os\"; import { syncBuiltinESMExports } from \"node:module\"; "
        + `os.availableParallelism = () => ${Number(cores)}; syncBuiltinESMExports();`;
    return ["--import", `data:text/javascript,${encodeURIComponent(preload)}`];
}

/** Node options that make performance.now() in a started script run `times` as fast, so a wait it measures on that
 *  clock ends in a moment. Timers keep their real pace. */
export function fastClock(times = 1000) {
    const preload = "const real = performance.now.bind(performance), from = real(); "
        + `performance.now = () => from + (real() - from) * ${Number(times)};`;
    return ["--import", `data:text/javascript,${encodeURIComponent(preload)}`];
}

/** Node options that make a started script create `file` the first time it reads performance.now(), so a test can
 *  see that a wait measured on that clock has begun. Given after fastClock() when both are used, as that one reads
 *  the clock when it loads. */
export function clockSeen(file) {
    const preload = "import { writeFileSync } from \"node:fs\"; const real = performance.now.bind(performance); let seen = false; "
        + `performance.now = () => { if (!seen) { seen = true; writeFileSync(${JSON.stringify(file)}, ""); } return real(); };`;
    return ["--import", `data:text/javascript,${encodeURIComponent(preload)}`];
}

/** Keeps a made-up shared health reading with the given live CPU reading in the state folder home, fresh enough that
 *  every waiting job takes it instead of reading this computer. Written under a temporary name and moved into place,
 *  as the queue writes it. Returns a function that stops it. */
export function feedCpuReading(home, busyCpuPct) {
    const file = join(home, "health.json"), temp = join(home, "health.json.feed");
    const reading = { load: 0, cores: 8, busyCpuPct, freePct: 90, diskGB: 500, battery: null };
    const write = () => { writeFileSync(temp, JSON.stringify({ at: Date.now(), reading })); renameSync(temp, file); };
    write();
    const timer = setInterval(write, 40);
    return () => clearInterval(timer);
}

/** Writes a fake gitleaks into the folder bin, made to run, and gives its path: `gitleaks version` answers 8.30.1 and
 *  a scan writes an empty report to its --report-path, a scan that finds nothing. Put bin first on PATH to use it. */
export function fakeGitleaks(bin) {
    const file = join(bin, "gitleaks");
    writeFileSync(file, `#!${process.execPath}
const fs = require("node:fs"), args = process.argv.slice(2);
if (args[0] === "version") { console.log("8.30.1"); process.exit(0); }
fs.writeFileSync(args.find((a) => a.startsWith("--report-path=")).slice(14), "[]");
`);
    chmodSync(file, 0o755);
    return file;
}

export const pause = (ms) => new Promise((done) => setTimeout(done, ms));

/** A stand-in for fs.watch(dir, options, listener): each watcher is an emitter with close(), and emit(dir, name)
 *  calls the listener of every open watcher of that folder. A folder in missing throws ENOENT, as fs.watch does for a
 *  folder that is not there; the set may be changed later. */
export function fakeWatch(missing = new Set()) {
    const made = [];
    const watch = (dir, options, listener) => {
        if (missing.has(dir)) throw Object.assign(new Error(`no such folder: ${dir}`), { code: "ENOENT" });
        const watcher = Object.assign(new EventEmitter(), { dir, options, listener, closed: false });
        watcher.close = () => { watcher.closed = true; };
        made.push(watcher);
        return watcher;
    };
    const live = () => made.filter((w) => !w.closed);
    const emit = (dir, name, event = "rename") => { for (const w of live()) if (w.dir === dir) w.listener(event, name); };
    return { watch, made, live, emit };
}

/** Timers as later(ms, fn) takes them, returning a function that cancels the timer; they fire only when fire() is
 *  called. pending lists the times of the timers not yet fired or cancelled, made counts every timer set. */
export function fakeTimers() {
    const waiting = new Set();
    let made = 0;
    return {
        later: (ms, fn) => {
            const timer = { ms, fn };
            waiting.add(timer);
            made++;
            return () => waiting.delete(timer);
        },
        fire() { for (const timer of [...waiting]) { waiting.delete(timer); timer.fn(); } },
        get pending() { return [...waiting].map((t) => t.ms); },
        get made() { return made; },
    };
}

// Job scripts, run with `node -e`. The two that write a pid write it under a temporary name and then move it into
// place, so a test that waits for the file to exist never reads it half written: an empty file reads as pid 0, and
// signal 0 to pid 0 reaches this whole process group, so such a process would look alive for ever.
export const FOREVER = "setInterval(() => {}, 1000)";
const writePid = (file, pid) => `require("node:fs").writeFileSync(${JSON.stringify(`${file}.part`)}, String(${pid})); `
    + `require("node:fs").renameSync(${JSON.stringify(`${file}.part`)}, ${JSON.stringify(file)}); `;
/** A job script that writes its own pid to file and then runs until it is stopped. */
export const savePid = (file) => `${writePid(file, "process.pid")}${FOREVER}`;
/** A job script that starts a child of its own, writes the child's pid to file, and runs until it is stopped. */
export const withChild = (file) => `const c = require("node:child_process").spawn(`
    + `process.execPath, ["-e", ${JSON.stringify(FOREVER)}], { stdio: "ignore" }); ${writePid(file, "c.pid")}${FOREVER}`;
const checkedPid = (pid, from) => {
    if (!Number.isInteger(pid) || pid <= 1) throw new Error(`not a pid of a started process: ${JSON.stringify(pid)}${from}`);
    return pid;
};
/** The pid that savePid() or withChild() wrote to file. Throws unless it is a whole number above 1. */
export const pidIn = (file) => checkedPid(Number(readFileSync(file, "utf8")), `, read from ${file}`);
/** True once the process is gone: no longer there, or a zombie that has ended and waits only to be reaped, which
 *  signal 0 still reaches. A process whose parent died is reaped by the system's first process, at its own pace.
 *  Throws for anything but a pid above 1, for which `ps` prints nothing and the answer would always be true. */
export function ended(pid) {
    checkedPid(pid, "");
    try {
        process.kill(pid, 0);
    } catch (e) {
        if (e.code !== "EPERM") return true;
    }
    const state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
    return state === "" || state.startsWith("Z");
}
/** Waits until check() is truthy; throws after the time limit. check may be async: its promise is awaited, since a
 *  promise itself is always truthy. */
export async function until(check, limitMs = 10_000) {
    for (const end = Date.now() + limitMs; Date.now() < end;) {
        if (await check()) return;
        await pause(25);
    }
    throw new Error("the expected state was not reached in time");
}

/** Every notice stored in a notices folder, as { key: entry }. A file that cannot be read, is not JSON, or has a name
 *  that is not an encoded key is passed to warn(text) and left out. */
export function readNotices(dir, warn = () => {}) {
    let names = [];
    try { names = readdirSync(dir); } catch { /* no notices yet */ }
    const all = {};
    for (const name of names.filter((n) => n.endsWith(".json")).sort()) {
        const file = join(dir, name);
        let key;
        try {
            key = decodeURIComponent(name.slice(0, -".json".length));
        } catch {
            warn(`notice ignored: ${file} is not named after a notice key`);
            continue;
        }
        let text;
        try {
            text = readFileSync(file, "utf8");
        } catch (e) {
            warn(`notice ignored: ${file} could not be read (${e.code ?? e.message})`);
            continue;
        }
        try {
            all[key] = JSON.parse(text);
        } catch {
            warn(`notice ignored: ${file} is not valid JSON`);
        }
    }
    return all;
}
