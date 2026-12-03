// What the schedule tick tests share: a state folder of their own, a fixed clock, a made-up job, and bench(), which
// drives the tick in this process with a clock that moves only when the test moves it and a stand-in for starting a run.
import { isolateProcess, tempDir } from "./testkit.mjs";
import { existsSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";

isolateProcess("tick");
const { runTick } = await import("./tick.mjs");
// A run may be writing its journal line while a test reads, so a line that does not parse yet is left out, as the
// journal reader does.
export const parse = (line) => { try { return [JSON.parse(line)]; } catch { return []; } };
const { zoneWall } = await import("./cron.mjs");
const { readSchedule, writeSchedule } = await import("./timetable.mjs");
const { paths } = await import("./settings.mjs");
const { BORN } = await import("./slots.mjs");

export const MINUTE = 60_000, NODE = process.execPath;
export const UTC = zoneWall("UTC");
export const T0 = Date.UTC(2031, 4, 6, 10, 0);
export const iso = (ms) => new Date(ms).toISOString();

export const job = (more = {}) => ({
    id: "0a1b2c3d", label: "shop-api: lint", cwd: tempDir("tick-work"), command: ["npm", "run", "lint"], every: "1m",
    enabled: true, createdAt: iso(T0), ...more,
});

/** A state folder with the given jobs, a clock, a stand-in spawn and every message, notice and start kept. */
export function bench(jobs, { live = new Set() } = {}) {
    const files = paths({ DOTIME_HOME: tempDir("tick-home") });
    writeSchedule(files.schedule, jobs);
    const seen = { starts: [], printed: [], said: [], notices: [] };
    let nextPid = 5001;
    const clock = { now: T0 };
    const deps = {
        now: () => clock.now, wall: UTC, zone: "UTC", uid: process.getuid(), owner: { pid: process.pid, born: BORN },
        isGone: (owner) => owner.pid !== process.pid && !live.has(owner.pid),
        spawn: (program, words, options) => {
            const pid = nextPid++;
            seen.starts.push({ program, words, options, pid });
            return { pid, on() {}, unref() {} };
        },
        env: { PATH: "/usr/bin:/bin", DOTIME_HOME: files.home, DOTIME_JOB: "slot-0", DOTIME_PARENT: "slot-0", DOTIME_NO_SKIP: "1" },
        node: "/opt/node/bin/node", cli: "/opt/deployontime/queue/cli.mjs", startTicks: () => null,
        notify: (title, message) => seen.notices.push([title, message]),
        print: (line) => seen.printed.push(line), say: (line) => seen.said.push(line),
    };
    const journal = () => (existsSync(files.journal) ? readFileSync(files.journal, "utf8").trim().split("\n").flatMap(parse) : []);
    const tick = (at) => { clock.now = at; return runTick(files, deps); };
    return { files, seen, deps, clock, journal, tick, stored: () => readSchedule(files.schedule).jobs, live };
}
