// Capacity: how many jobs a computer may run at once, and whether one more may start beyond the base slots. It is
// pure: every input is a number or a plain object handed in, and nothing here reads a file, the clock or this
// process, so the same answers hold for any computer whose numbers are known.
//
// A plan has the base slots, which are always there, and a maximum. Slots beyond the base, up to the maximum, are
// extra slots: one is given only while the live CPU reading shows room and no job has just started. Where the
// maximum comes from, in this order:
//   - maxSlots set by the user: that number; a maxSlots the settings ignored, or one below the base, gives no extra
//     slots;
//   - slots set by the user and maxSlots not: exactly slots, so no extra slots;
//   - neither: half the cores, at least 2, and never below slots. With 5 cores or fewer that is 2, so no extra slots.
// The CPU budget is the smaller of the cores and the CPU limit of the control group, when one is known. While it is
// under 2 CPUs and the user did not set slots, the base is 1 instead of slots, and nothing but a maxSlots the user set
// raises the maximum above it. baseSlots() is the one place that decides the base: the plan takes it from there, and
// so do the settings when they judge whether a maxSlots is below it.

/** The fewest slots the automatic maximum gives, the default of slots. */
export const AUTO_FLOOR = 2;

/** The automatic maximum for a core count: half the cores, at least AUTO_FLOOR. A count that is not a whole number
 *  of 1 or more gives AUTO_FLOOR. */
export const autoMax = (cores) => (Number.isInteger(cores) && cores >= 1 ? Math.max(AUTO_FLOOR, Math.floor(cores / 2)) : AUTO_FLOOR);

const coresText = (cores) => `${cores} core${cores === 1 ? "" : "s"}`;

/** Under this many CPUs of budget, the default is 1 slot. */
export const SMALL_BUDGET_CPUS = 2;

/** The CPU budget: the smaller of the cores and cpuLimit, each counted only when it is a number above 0; null when
 *  neither is. */
export function cpuBudget(cores, cpuLimit = null) {
    const known = [cores, cpuLimit].filter((n) => typeof n === "number" && Number.isFinite(n) && n > 0);
    return known.length ? Math.min(...known) : null;
}

/** True when the budget lowers the default: the user did not set slots, and the budget is known and under 2 CPUs. */
const lowered = (slotsSet, budget) => !slotsSet && budget !== null && budget < SMALL_BUDGET_CPUS;

/** The base slots: 1 while the user did not set slots (slotsSet) and the CPU budget of cores and cpuLimit is known and
 *  under SMALL_BUDGET_CPUS, else slots. */
export function baseSlots({ slots, slotsSet = false, cores, cpuLimit = null }) {
    return lowered(slotsSet, cpuBudget(cores, cpuLimit)) ? 1 : slots;
}

const budgetText = (cpus) => {
    const n = Number(cpus.toFixed(2));
    return `the CPU budget is ${n} CPU${n === 1 ? "" : "s"}, under ${SMALL_BUDGET_CPUS}; set slots in config.json for more`;
};

/** The capacity plan. settings: { slots, maxSlots, extraSlotCpuPct, extraSlotSettleSec }, as loadSettings() gives
 *  them; maxSlots counts only when userSet.maxSlots is true. userSet: { slots, maxSlots, maxSlotsIgnored }, true for
 *  each one the user's settings file sets, and maxSlotsIgnored true when its maxSlots did not fit, as loadSettings()
 *  tells. cores: the core count of the computer the plan is for. cpuLimit: the CPU limit of its control group in
 *  CPUs, or null when none is known. Returns { base, max, source, reason, cores, cpuPct, settleSec }: base the base
 *  slots, max the most slots with extra ones, source "maxSlots", "slots" or "cores" for where max comes from, reason
 *  a few words on it for `status`, and cpuPct and settleSec the extra-slot rules, for extraSlotVerdict(). */
export function capacityPlan({ settings, userSet = {}, cores, cpuLimit = null }) {
    const budget = cpuBudget(cores, cpuLimit);
    const small = lowered(userSet.slots, budget);
    const base = baseSlots({ slots: settings.slots, slotsSet: userSet.slots, cores, cpuLimit });
    const rules = { cores, cpuPct: settings.extraSlotCpuPct, settleSec: settings.extraSlotSettleSec };
    const plan = (max, source, reason) => ({ base, max, source, reason, ...rules });
    const extra = (max, why) => `up to ${max} while the CPU has room (${why})`;
    const kept = () => (small ? `${base}, ${budgetText(budget)}` : `${base}, set in settings`);
    if (userSet.maxSlots && userSet.maxSlotsIgnored) return plan(base, "maxSlots", kept());
    if (userSet.maxSlots && Number.isInteger(settings.maxSlots) && settings.maxSlots >= base) {
        const max = settings.maxSlots;
        return plan(max, "maxSlots", max > base ? extra(max, "maxSlots set in settings") : `${max}, set in settings`);
    }
    if (userSet.slots) return plan(base, "slots", `${base}, set in settings`);
    // A maxSlots the user set that is below the base, as one read for a smaller computer is: never the automatic number.
    if (userSet.maxSlots) return plan(base, "maxSlots", kept());
    if (small) return plan(base, "cores", `${base}, ${budgetText(budget)}`);
    const known = Number.isInteger(cores) && cores >= 1;
    const max = Math.max(base, autoMax(cores));
    if (max > base) return plan(max, "cores", extra(max, `half of ${coresText(cores)}`));
    return plan(base, "cores", known ? `${base}, this computer has ${coresText(cores)}` : `${base}, the core count is unknown`);
}

/** True when the base slots are all taken and an extra slot is left, so the live CPU reading decides whether the
 *  next job may start. taken: the jobs in slots. baseTaken: those in base slots, taken when not given. */
export const extraInQuestion = ({ plan, taken, baseTaken = taken }) => baseTaken >= plan.base && taken < plan.max;

/** Whether the next job may take an extra slot. plan: from capacityPlan(). taken: the jobs in slots. cpuBusyPct: the
 *  live CPU reading in percent, or null when it is unknown. lastStartMs: the newest start of a job in ms, or null
 *  when none is known. now: the time in ms. Returns { allowed, reason }, and waitMs while only the settle time holds
 *  the slot back: the time until it has passed. reason is null while no extra slot is in question: a base slot is
 *  free or the plan has no extra slots. */
export function extraSlotVerdict({ plan, taken, cpuBusyPct = null, lastStartMs = null, now }) {
    const { base, max, cpuPct, settleSec } = plan;
    if (max <= base || taken < base) return { allowed: false, reason: null };
    const refuse = (why, more = {}) => ({ allowed: false, reason: `no extra slot: ${why}`, ...more });
    if (taken >= max) return refuse(`all ${max} slots taken, extra ones included`);
    if (!Number.isFinite(cpuBusyPct)) return refuse("the live CPU reading is unknown");
    const cpu = `CPU ${Math.round(cpuBusyPct)}% busy now`;
    if (cpuBusyPct >= cpuPct) return refuse(`${cpu}, extra slots only below ${cpuPct}%`);
    const since = Number.isFinite(lastStartMs) ? (now - lastStartMs) / 1000 : Infinity;
    if (since < settleSec) {
        const why = `a job started ${Math.max(0, Math.floor(since))} s ago, extra slots wait ${settleSec} s after a start`;
        return refuse(why, { waitMs: Math.ceil((settleSec - since) * 1000) });
    }
    return { allowed: true, reason: `extra slot free while the CPU has room: ${cpu}, below ${cpuPct}%` };
}

/** True when two starts are inside the settle time of the plan: one at lastStartMs, the other at now. */
export const tooSoonAfter = ({ plan, lastStartMs, now }) => Number.isFinite(lastStartMs) && (now - lastStartMs) / 1000 < plan.settleSec;

/** The fields `queue_status` carries: { base, max, source }. */
export const planFields = ({ base, max, source }) => ({ base, max, source });
