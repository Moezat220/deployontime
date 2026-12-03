// What the journal tests share: a state folder of their own, a fixed start time and made-up journal lines of a
// clean passing run, a pass stamp and a skipped job.
import { isolateProcess } from "./testkit.mjs";

isolateProcess("journal");
const { findStamp } = await import("./journal.mjs");

export const MINUTE = 60_000, START = Date.UTC(2031, 2, 14, 16, 30);
export const iso = (minutesLater) => new Date(START + minutesLater * MINUTE).toISOString();
export const run = (fields = {}) => JSON.stringify({
    project: "mobile-app", label: "mobile-app: integration suite", cmd: "npm run test:integration", outcome: "ran", exit: 0,
    head: "1a2b3c4d5e6f", clean: true, endedAt: iso(0), runMin: 6.5, ...fields,
});

export const folder = { project: "mobile-app", head: "1a2b3c4d5e6f", clean: true };
export const when = { tz: "UTC", at: START + 25 * MINUTE };
export const stamp = (lines, here = folder, match = "") => findStamp(lines, here, match, when);

export const skippedLine = (fields = {}) => run({
    outcome: "skipped", startedAt: null, runMin: 0, waitMin: 0, stamp: { head: "1a2b3c4d5e6f", endedAt: iso(0), runMin: 6.5 }, ...fields,
});
