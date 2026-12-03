// The `status` command and the view `queue_status` shares: slots, nested runs, the waiting line and the gate, as
// lines. Its own module because it only reads the state, apart from the commands that change it.
import { capacityOf } from "./settings.mjs";
import { oneLine } from "./redact.mjs";
import { clockTime, minutesSince } from "./clock.mjs";
import { extraInQuestion, gateReason, inExtraSlot, slotRoom, takenText } from "./gate.mjs";
import { healthVerdict, readHealth, savedCpuTimes } from "./health.mjs";
import { markerOf } from "./nested.mjs";
import { snapshot } from "./slots.mjs";
import { MINUTE } from "./units.mjs";
import { out } from "./cli-print.mjs";

// A nested run belongs to a job only when it names that job's slot or note, pid and start time: a later job in the
// same slot is another job.
const insideOf = (entry, h) => !!h.file && entry.outer === markerOf(h.file) && entry.outerPid === h.pid
    && entry.outerBorn === h.born;

/** The lines `status` prints. gate: the reason the gate is shut, or "". max: the base slot count. capacity, when
 *  given, is the plan of capacityPlan(): the slots line then ends with its reason. room, when given,
 *  is the slotRoom() answer: an open gate then also says why an extra slot is free. A job in an extra slot, one whose
 *  slot file is numbered max or higher, says so, and the count names the base and extra slots apart while any job
 *  holds one. nested: the nested runs, each
 *  shown under the job whose slot or note, pid and start time it names in outer, outerPid and outerBorn, so a nested
 *  run inside a nested run is shown one step further in; they hold no slot and are not counted. One that waits for a
 *  place under its parent says so; its minutes count from when it began to wait, and once it runs, from when it
 *  started. */
export function statusLines({ holders, queue, nested = [], gate, max, room = null, capacity = null, now = Date.now(), tz = "UTC" }) {
    const why = capacity ? `; ${capacity.reason}` : "";
    const lines = [`slots: ${takenText(holders, max)}, ${queue.length} waiting${why}`];
    for (const h of holders) {
        if (h.stopping) {
            lines.push(stoppingLine(h, tz));
            continue;
        }
        const began = h.startedAt ?? h.at;
        const ranMin = (now - began) / MINUTE;
        const facts = [`pid ${h.pid}`];
        if (inExtraSlot(h, max)) facts.push("extra slot");
        if (h.kind) facts.push(`kind ${h.kind}`);
        facts.push(`${minutesSince(began, now)} min so far`);
        if (h.limitMin == null) facts.push("limit unknown");
        else {
            facts.push(`limit ${h.limitMin} min`);
            if (h.priority) facts.push(`priority (warning at ${h.limitMin} min, stop at ${h.killMin} min)`);
            facts.push(`${Math.max(0, Math.round((h.killMin ?? h.limitMin) - ranMin))} min left`);
            if (h.longRunMin && ranMin > h.longRunMin) facts.push(`past the ${h.longRunMin} min long-run mark`);
        }
        lines.push(`running "${h.label}": ${facts.join(", ")}`);
        nestedLines(h, nested, now, 1, lines);
    }
    queue.forEach((q, i) => {
        const priority = q.priority ? ", priority" : "";
        lines.push(`waiting ${i + 1} "${q.label}": pid ${q.pid}, ${minutesSince(q.at, now)} min so far${priority}`);
    });
    lines.push(gate ? `gate: shut; ${gate}` : room?.why ? `gate: open; ${room.why}` : "gate: open");
    return lines;
}

/** The line of a slot held while what its gone holder left in its process group is stopped (see snapshot()). */
export function stoppingLine(h, tz = "UTC") {
    const at = (ms, unknown) => (Number.isFinite(ms) ? clockTime(ms, tz) : unknown);
    const stop = h.stop ?? {};
    const kill = Number.isFinite(stop.killAt) ? `KILL at ${at(stop.killAt)}` : `KILL due ${at(stop.killDue, "after the grace")}`;
    return `stopping what "${h.label}" left in group ${h.pgid}: TERM at ${at(stop.termAt, "a moment ago")}, ${kill}`;
}

// The nested runs inside parent, each followed by its own, depth steps in. A run is shown once at most.
function nestedLines(parent, nested, now, depth, lines, shown = new Set()) {
    for (const n of nested.filter((entry) => insideOf(entry, parent) && !shown.has(entry))) {
        shown.add(n);
        const ran = `${minutesSince(n.startedAt ?? n.at, now)} min so far`;
        const state = n.waiting ? `waiting for a nested place under "${parent.label}"` : "no slot of its own";
        lines.push(`${"  ".repeat(depth)}nested "${n.label}": pid ${n.pid}, ${ran}, ${state}`);
        nestedLines(n, nested, now, depth + 1, lines, shown);
    }
}

/** What `status` and `queue_status` show: { holders, queue, nested, gate, capacity, lines }. ctx: { settings, files,
 *  capacity }; capacity is the plan of capacityPlan(), capacityOf(settings) when not given. read is the health
 *  reading; it is handed { limits }, as for `run`, and the CPU times saved with the shared reading as cpuSince, which
 *  status reads but never saves. The one thing status writes is the lost line of a run that was cut off, and it frees
 *  that run's slot (see lost.mjs). Only while a job waits in line, the base slots are taken and an extra slot is left
 *  is it also handed liveCpu, so the live CPU reading, which can take a second, is taken only when it decides whether
 *  the next job may start. While nobody waits, no extra slot is in question, and the gate line says it is judged
 *  once a job waits. */
export function statusView({ settings, files, tz, capacity = capacityOf(settings) }, read = readHealth, now = Date.now) {
    const { holders, queue, nested } = snapshot({ dirs: files, graceMs: settings.limits.killGraceMs });
    const cpuSince = savedCpuTimes(files.healthCache);
    const extra = queue.length > 0 && extraInQuestion(holders, capacity);
    const reading = read({ limits: settings.health, cpuSince, ...(extra ? { liveCpu: true } : {}) });
    const health = healthVerdict(reading, settings.health);
    const busyCpuPct = extra ? reading.busyCpuPct : null;
    const room = slotRoom({ holders, nested, busyCpuPct, cpuAsked: extra, now: now() }, capacity);
    const gate = gateReason({ holders, health, room, base: capacity.base }, room.max);
    const lines = statusLines({ holders, queue, nested, gate, max: capacity.base, room, capacity, now: now(), tz });
    return { holders, queue, nested, gate, capacity, lines };
}

/** Prints `status` and returns 0. deps: { readHealth, print }; see statusView(). */
export function cmdStatus(ctx, { readHealth: read = readHealth, print = out } = {}) {
    for (const line of statusView(ctx, read).lines) print(oneLine(line));
    return 0;
}
