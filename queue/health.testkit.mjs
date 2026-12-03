// What the health tests share: the limits they judge by, and the gates a verdict shuts under them.
import { healthVerdict } from "./health.mjs";

export const LIMITS = { loadPerCore: 2, busyCpuPct: 90, minFreeMemPct: 25, minFreeDiskGB: 12, minBatteryPct: 30 };
export const gates = (sample, limits = LIMITS) => healthVerdict(sample, limits).blocks.map((b) => b.gate);
