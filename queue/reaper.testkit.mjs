// What the reaper tests share: a state folder of their own, fixed thresholds and clock, a made-up dev server group,
// and pass(), which runs reap() once on made-up process tables and collects its stops and notices.
import { join } from "node:path";
import { isolateProcess } from "./testkit.mjs";

export const HOME = isolateProcess("reaper");
const { reap } = await import("./reaper.mjs");
const { addNotice } = await import("./notices.mjs");
const { DEFAULTS } = await import("./settings.mjs");

export const MINUTE = 60_000, HOUR = 60 * MINUTE, MB = 1024, NOW = Date.UTC(2031, 10, 8, 18, 0);
// The thresholds these tests work with, set here so that the shipped defaults can change freely.
export const SETTINGS = {
    ...DEFAULTS,
    idle: { serverIdleMin: 25, serverCpuS: 6, slotIdleMin: 10, slotCpuS: 5 },
    reaper: { ...DEFAULTS.reaper, overloadPerCore: 3, overloadSwapPct: 75, overloadMemPct: 8, overloadDiskGB: 4, lowDiskGB: 25 },
};
export async function pass(rows, state = {}, options = {}) {
    const stops = [], notices = [];
    const result = await reap({
        rows,
        state: structuredClone(state),
        now: NOW,
        settings: SETTINGS,
        tz: "UTC",
        record: (key, entry) => addNotice(key, entry, join(HOME, "notices")),
        notify: (title, text) => notices.push([title, text]),
        stop: async (pgid, procs) => stops.push([pgid, procs.length]),
        ...options,
    });
    return { ...result, stops, notices };
}
