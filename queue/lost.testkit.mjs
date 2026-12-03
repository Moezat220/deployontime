// What the lost-run tests share: a state folder of their own, a fixed clock, slot files written by hand, a fresh
// state folder per test, and a reader of the journal's rows.
import { isolateProcess, tempDir } from "./testkit.mjs";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

isolateProcess("lost");
const { paths } = await import("./settings.mjs");

export const NODE = process.execPath;
export const T0 = Date.UTC(2031, 4, 6, 10, 0);
export const iso = (ms) => new Date(ms).toISOString();
export const rowsOf = (file) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

/** A slot file as `run` leaves it once its command has started; started: false leaves out the start. */
export function putSlot(files, n, pid, { started = true, more = {} } = {}) {
    mkdirSync(files.slots, { recursive: true });
    const run = {
        label: "shop-api: unit tests", project: "shop-api", cwd: "/srv/shop-api", priority: false, queuedAt: T0, startedAt: T0 + 2000,
        cmd: "npm test", head: "ab12cd34ef", clean: true, tally: { slots: 2000 }, extra: { pid, kind: "test", ...more },
    };
    const entry = {
        pid, label: run.label, at: T0 + 1000, born: T0 - 5000, kind: "test", project: "shop-api", cwd: run.cwd,
        ...(started ? { pgid: pid + 1, startedAt: T0 + 2000, run } : {}),
    };
    const file = join(files.slots, `slot-${n}.json`);
    writeFileSync(file, JSON.stringify(entry));
    return { file, entry };
}
export const home = () => paths({ DOTIME_HOME: tempDir("lost-home") });
