// How a run waits: in line until it holds a slot, or, nested, until a place under its parent job is free; and the
// hint for a wait held by low memory or disk. Its own module because the wait is the one loop that polls and sleeps.
// runInLine and runNested, the two ways a job gets its turn, wait here and then hand the job to runJob.
import { rmSync } from "node:fs";
import { minutesSince } from "./clock.mjs";
import { blockReason, blockText, decide, extraInQuestion, gateBlocks, shouldGiveUp, slotRoom, startCrowded } from "./gate.mjs";
import { healthVerdict } from "./health.mjs";
import { addWait } from "./journal.mjs";
import { markerOf, placeKey, slotMarkerOf, stillRunning } from "./nested.mjs";
import { capacityOf } from "./settings.mjs";
import { addNested, enqueue, releaseSlot, slotNumber, snapshot, takePlace, takeSlot, updateSlot } from "./slots.mjs";
import { MINUTE } from "./units.mjs";
import { endOfWait, EXIT } from "./run-end.mjs";
import { runJob } from "./run-job.mjs";

const REPEAT_WAIT_LINE_MS = MINUTE;

/** The advice for a wait held by low memory or disk, as "hint: …": free some, or lower the limit in config.json.
 *  Empty for other reasons to wait. */
export function roomHint(blocks, configFile) {
    const keys = { memory: "health.minFreeMemPct", disk: "health.minFreeDiskGB" };
    const low = blocks.filter((b) => keys[b.gate]);
    if (!low.length) return "";
    const what = low.map((b) => b.gate).join(" or ");
    return `hint: the job starts once there is more free ${what}; to start with less, lower `
        + `${low.map((b) => keys[b.gate]).join(" and ")} in ${configFile}`;
}

/** roomHint() as the end of a line that waits: "; hint: …", or empty. */
export function lowRoomHint(blocks, configFile) {
    const hint = roomHint(blocks, configFile);
    return hint ? `; ${hint}` : "";
}

/** Waits in line until this job holds a slot. job: { pid, label, maxWait, slotMeta, settings, capacity, files,
 *  waitFrom, tally }; capacity is the plan of capacityPlan(), capacityOf(settings) when not given. waitFrom and
 *  tally, when given, carry on an earlier wait, so the wait limit counts from its start and the time is booked with
 *  it. Priority plays no part in here: it is in the job's ticket, which orders the line, and in
 *  slotMeta. Once the base slots are taken, the first in line may take an extra slot as slotRoom() allows, judged on
 *  the live CPU reading of the same health reading; the health gate applies to it as to any slot. Only then is the
 *  health reading asked for the live CPU reading, which can take a second; a job that finds a base slot free never
 *  waits for it. A slot taken as an extra one is given back when startCrowded() finds that another job started
 *  first inside the settle time. The slot counts as extra when its number is beyond the base slots, so a job that
 *  took a base slot freed a moment earlier is not marked extra.
 *  deps: { now, sleep, readHealth, say, leaving, watchFolders }; leaving() names a signal that asked the job to leave,
 *  or null. watchFolders(dirs), when given, watches the slots and the line (see watchChanges in wake.mjs), so a change
 *  there ends the wait before its poll; the poll stays, and every watcher is closed on every way out of the wait.
 *  Returns { slot, tally, waitFrom, extra }, { gaveUp: true, tally } or { left: signal, tally }; tally is the waiting
 *  time per gate in ms, and extra is true when the slot is an extra one. */
export async function waitForSlot(job, deps) {
    const { pid, label, maxWait, settings, files } = job;
    const plan = job.capacity ?? capacityOf(settings);
    const base = plan.base;
    const tally = { ...job.tally };
    const waitFrom = job.waitFrom ?? deps.now();
    let shownPosition = 0;
    let shownAt = 0;
    let hinted = false;
    // The slots and the line decide the turn; the health reading is written elsewhere, so it wakes no one.
    const changes = deps.watchFolders?.([files.slots, files.waitingLine]) ?? null;
    try {
        for (;;) {
            const signal = deps.leaving?.() ?? null;
            if (signal) return { left: signal, tally };
            // Counted before the look, so a change during it ends the next wait at once.
            const seen = changes?.mark();
            // What the look frees or writes itself wakes no one (own in wake.mjs).
            const snap = snapshot({ dirs: files, prune: true, graceMs: settings.limits.killGraceMs, freed: (file) => changes?.own(file) });
            // One reading per poll, taken only when something needs it; the extra-slot rule and the message reuse it.
            let reading = null;
            let verdict = null;
            const extraNext = extraInQuestion(snap.holders, plan);
            const liveCpu = extraNext && decide(snap, pid, Infinity).go ? { liveCpu: true } : {};
            const read = () => (reading ??= deps.readHealth(liveCpu));
            const health = () => (verdict ??= healthVerdict(read(), settings.health));
            const busyCpuPct = extraNext ? read().busyCpuPct : null;
            const room = slotRoom({ holders: snap.holders, nested: snap.nested, busyCpuPct, now: deps.now() }, plan);
            const max = room.max;
            const turn = decide(snap, pid, max);
            const ahead = turn.position - 1;
            // Only full slots make the health reading irrelevant to a waiter.
            const slotFree = snap.holders.length < max;
            const gateHealth = turn.go || slotFree ? health() : null;
            if (turn.go && gateHealth.ok) {
                const meta = (n) => (n >= base ? { ...job.slotMeta, extra: true } : job.slotMeta);
                const slot = takeSlot(pid, label, room.limit ?? max, meta, files);
                const crowded = slot && room.extra
                    && startCrowded({ ...snapshot({ dirs: files }), mine: slot, now: deps.now() }, plan);
                if (crowded) {
                    releaseSlot(slot, pid);
                    changes?.own(slot);
                }
                else if (slot) return { slot, tally, waitFrom, ...(slotNumber(slot) >= base ? { extra: true } : {}) };
            }
            const heldBy = blockReason({ holders: snap.holders, health: gateHealth, ahead, room, base }, max);
            const now = deps.now();
            const giveUp = shouldGiveUp({ startedAt: waitFrom, now, maxWaitMin: maxWait });
            if (giveUp || turn.position !== shownPosition || now - shownAt > REPEAT_WAIT_LINE_MS) {
                const all = gateBlocks({ holders: snap.holders, health: health(), ahead, room, base }, max);
                const why = blockText(all) || "slot lost: another job took it a moment ago";
                const waited = `${minutesSince(waitFrom, now)} min waited`;
                if (giveUp) {
                    deps.say(`gave up: exit ${EXIT.gaveUp}, position ${turn.position}, ${waited}; ${why}; `
                        + "hint: --max-wait 0 waits without limit");
                    return { gaveUp: true, tally };
                }
                const limitText = maxWait ? `wait limit ${maxWait} min` : "no wait limit";
                // Low memory or disk does not pass by itself as a busy CPU does, so the first time it holds the job,
                // the line says what to do about it.
                const hint = hinted ? "" : lowRoomHint(all, files.config);
                if (hint) hinted = true;
                deps.say(`in line: position ${turn.position}, ${waited}, ${limitText}; ${why}${hint}`);
                shownPosition = turn.position;
                shownAt = now;
            }
            const sleptFrom = deps.now();
            // The first in line, held back from an extra slot only by the settle time, looks again as soon as it has passed.
            const nap = turn.position === 1 && room.waitMs > 0 ? Math.min(settings.pollMs, room.waitMs) : settings.pollMs;
            await (changes ? changes.sleep(nap, seen, deps.sleep) : deps.sleep(nap));
            // A poll that ends with a signal pending is not booked: the job leaves at the top of the loop.
            if (deps.leaving?.()) continue;
            addWait(tally, heldBy, deps.now() - sleptFrom);
        }
    } finally { changes?.close(); }
}

/** Waits until a nested run holds one of the settings.nestedPerJob places under its parent job. Only the parent's
 *  places count: no slot, no line and no health gate, so a nested run can never wait for its own outer job. Nested
 *  runs that wait under the same parent take the places in the order their notes were written. job: { pid, label,
 *  parent, maxWait, settings, files }, where parent is the job from outerJob(). deps: { now, sleep, say, leaving,
 *  watchFolders }, as for waitForSlot; the places, the nested notes and the slots are watched. Returns { place, tally,
 *  waitFrom, atOnce }, where atOnce is true when the first look found a place, { gaveUp: true, tally },
 *  { left: signal, tally }, or { parentGone: true, tally, waitFrom } once the parent has ended: the run is then no
 *  longer inside a job, and must not start without a slot. The parent is checked on every poll, and once more after a
 *  place was taken. */
export async function waitForPlace(job, deps) {
    const { pid, label, parent, maxWait, settings, files } = job;
    const max = settings.nestedPerJob;
    const key = placeKey(parent);
    const marker = markerOf(parent.file);
    const under = (n) => n.outer === marker && n.outerPid === parent.pid && n.outerBorn === parent.born;
    const tally = {};
    const waitFrom = deps.now();
    let shownPosition = 0;
    let shownAt = 0;
    // The places taken, the order of the nested notes, and the parent's own slot or note decide the turn.
    const changes = deps.watchFolders?.([files.places, files.nested, files.slots]) ?? null;
    try {
        for (;;) {
            const signal = deps.leaving?.() ?? null;
            if (signal) return { left: signal, tally };
            const seen = changes?.mark();
            // What the look frees or writes itself wakes no one (own in wake.mjs).
            const snap = snapshot({ dirs: files, prune: true, graceMs: settings.limits.killGraceMs, freed: (file) => changes?.own(file) });
            if (!stillRunning(parent, snap)) return { parentGone: true, tally, waitFrom };
            const taken = snap.places.filter((p) => p.parent === key).length;
            const waiters = snap.nested.filter((n) => n.waiting && under(n)).sort((a, b) => a.at - b.at || a.pid - b.pid);
            const index = waiters.findIndex((n) => n.pid === pid);
            const position = index < 0 ? waiters.length + 1 : index + 1;
            if (position <= max - taken) {
                const place = takePlace(pid, label, key, max, files);
                if (place && !stillRunning(parent, snapshot({ dirs: files }))) {
                    releaseSlot(place, pid);
                    return { parentGone: true, tally, waitFrom };
                }
                if (place) return { place, tally, waitFrom, atOnce: shownPosition === 0 && !Object.keys(tally).length };
            }
            const ahead = position - 1;
            const why = taken >= max
                ? `no free nested place: ${taken} of ${max} taken under "${parent.label}", pid ${parent.pid}`
                : ahead > 0 ? `not first in line under "${parent.label}": ${ahead} ahead`
                    : "place lost: another nested run took it a moment ago";
            const now = deps.now();
            const giveUp = shouldGiveUp({ startedAt: waitFrom, now, maxWaitMin: maxWait });
            if (giveUp || position !== shownPosition || now - shownAt > REPEAT_WAIT_LINE_MS) {
                const waited = `${minutesSince(waitFrom, now)} min waited`;
                if (giveUp) {
                    deps.say(`gave up: exit ${EXIT.gaveUp}, nested position ${position}, ${waited}; ${why}; `
                        + "hint: --max-wait 0 waits without limit, and nestedPerJob in config.json sets the places");
                    return { gaveUp: true, tally };
                }
                const limitText = maxWait ? `wait limit ${maxWait} min` : "no wait limit";
                deps.say(`in line for a nested place: position ${position}, ${waited}, ${limitText}; ${why}`);
                shownPosition = position;
                shownAt = now;
            }
            const sleptFrom = deps.now();
            await (changes ? changes.sleep(settings.pollMs, seen, deps.sleep) : deps.sleep(settings.pollMs));
            if (deps.leaving?.()) continue;
            addWait(tally, [{ gate: "nested" }], deps.now() - sleptFrom);
        }
    } finally { changes?.close(); }
}

/** Runs a job that waits in line for a slot. job is the one runJob takes, with maxWait, and with waitFrom and tally
 *  only when it carries on an earlier wait. waitDeps are deps with the wakeable sleep and leaving() of runCommand. */
export async function runInLine(job, waitDeps, deps) {
    const { pid, label, priority, kind, limit, project, cwd, settings, files, journal, maxWait } = job;
    const { signals } = deps;
    const queuedFrom = deps.now();
    const ticket = enqueue(pid, label, priority, files);
    let slot = null;
    const leaveLine = () => {
        rmSync(ticket, { force: true });
        releaseSlot(slot, pid);
    };
    signals.on("exit", leaveLine);
    const slotMeta = {
        kind, limitMin: limit.limitMin, killMin: limit.killMin, longRunMin: limit.longRunMin, project, cwd,
        ...(priority ? { priority: true } : {}),
    };
    try {
        const { waitFrom, tally } = job;
        const { capacity } = job;
        const waited = await waitForSlot({ pid, label, maxWait, slotMeta, settings, capacity, files, waitFrom, tally }, waitDeps);
        slot = waited.slot ?? null;
        const ended = endOfWait(waited, journal, waitDeps.leaving(), {
            job, say: deps.say, now: deps.now, where: "the line", waitFrom: waitFrom ?? queuedFrom,
        });
        if (ended !== null) return ended;
        rmSync(ticket, { force: true });
        if (waited.extra) {
            journal.addDetails({ extraSlot: true });
            const { base } = capacity ?? capacityOf(settings);
            deps.say(`extra slot: starts beyond the ${base} base slot${base === 1 ? "" : "s"} while the CPU has room`);
        }
        return await runJob({ ...job, waitFrom: waited.waitFrom }, slot, deps);
    } finally {
        leaveLine();
        signals.off("exit", leaveLine);
    }
}

/** Runs a nested job: in no slot, but in one of the places under its parent job, the one in outer, waiting for one
 *  when all are taken. It is noted in the nested folder from the start, so `status` can show it under its parent, and
 *  the note is the marker its own job is handed. job is the one runJob takes, without waitFrom, and with outer and
 *  maxWait; waitDeps are as for runInLine. While it waits, INT and TERM take it out as they take a job out of the
 *  line; from the handlers runJob adds onwards everything is the same as for a job in a slot. Resolves with { exit },
 *  or with { parentGone: true, tally, waitFrom } when the parent ended while the run waited; its note is removed
 *  then, and the caller sends it to the line. */
export async function runNested(job, waitDeps, deps) {
    const { pid, label, outer, files, journal, maxWait, settings } = job;
    const { signals, say } = deps;
    const intro = `nested: inside "${outer.label}", pid ${outer.pid}`;
    const parent = { marker: markerOf(outer.file), pid: outer.pid, born: outer.born, slot: slotMarkerOf(outer) };
    const noteFrom = deps.now();
    const note = addNested(pid, label, parent, files, { waiting: true });
    let place = null;
    const leave = () => {
        rmSync(note, { force: true });
        releaseSlot(place, pid);
    };
    signals.on("exit", leave);
    try {
        const waited = await waitForPlace({ pid, label, parent: outer, maxWait, settings, files }, waitDeps);
        place = waited.place ?? null;
        if (waited.parentGone && !waitDeps.leaving()) return waited;
        const ended = endOfWait(waited, journal, waitDeps.leaving(), {
            job, say, now: deps.now, where: "the wait for a nested place", waitFrom: noteFrom,
        });
        if (ended !== null) return { exit: ended };
        say(waited.atOnce ? `${intro}; starts at once: no slot, no place in line, no health gate`
            : `${intro}; starts now that a nested place is free: no slot, no place in line, no health gate`);
        // The start is noted with the end of the wait, so the settle time of extra slots counts this run at once.
        updateSlot(note, pid, { waiting: undefined, startedAt: deps.now() });
        return { exit: await runJob({ ...job, waitFrom: waited.waitFrom, slotMarker: parent.slot }, note, deps) };
    } finally {
        leave();
        signals.off("exit", leave);
    }
}
